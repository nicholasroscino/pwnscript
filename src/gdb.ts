import os from 'os';
import net from 'net';
import { execPath, cwd } from 'process';
import { spawn } from 'child_process';
import { log } from './log';
import { ProcessTube, type ProcessOptions } from './tubes/process';

/**
 * gdb integration, pwntools-style.
 *
 * Terminal launching must be configured explicitly (there is no portable way
 * to open a visible terminal on Linux — pwntools makes you set context.terminal,
 * we do the same with gdb.terminal):
 *
 *   gdb.terminal = ['alacritty', '-e'];        // executes gdb directly
 *   gdb.terminal = ['tmux', 'new-session', '-d', '-s', 'name'];  // tmux joins args into a shell command
 *   gdb.terminal = ['gnome-terminal', '--'];
 *
 * How local debug works (mirrors pwntools): the target is NOT spawned directly
 * by us. Instead we spawn `gdbserver --multi <target>` with our own pipes as
 * its stdio and have gdb connect over a localhost socket, in the terminal the
 * user configured. debug() resolves only once gdb has actually connected to
 * gbdserver (detected on gdbserver's stderr, which is captured internally and
 * never mixed into the tube's data). Two consequences:
 *
 *  1. No ptrace/Yama headaches: gdbserver (not gdb) creates the target, so
 *     `ptrace_scope=1` "operation not permitted" never appears.
 *  2. Perfect pause-until-attached: gdbserver creates the process and leaves
 *     it stopped at its first instruction until gdb connects and the script's
 *     `continue` runs it — you cannot miss early execution.
 *
 * The returned tube is connected through gdbserver's stdio to the target, and
 * gdb just sits in its own terminal alongside it.
 */
export const gdb = {
  /** Terminal template: [command, ...args], with the gdb command appended. */
  terminal: null as string[] | null,
  /**
   * Which gdb binary to launch. Plain gdb loads ~/.gdbinit as usual, so a
   * pwndbg/gef configured there works without touching anything. You can also
   * point this at a full drop-in like the pwndbg portable launcher
   * (`gdb.executable = 'pwndbg'`, or an absolute path), which is a self
   * contained gdb with pwndbg preloaded.
   */
  executable: 'gdb',
};

export interface GdbOptions extends ProcessOptions {}

/**
 * Spawn `target` under gdbserver, attach gdb in a visible terminal, run the
 * given gdbscript (auto-continued), and return a tube connected to the
 * target's stdio.
 */
export function debug(
  target: string,
  gdbscript?: string,
  options?: GdbOptions & { async?: false },
): Promise<ProcessTube>;
export function debug(
  target: string,
  gdbscript: string | undefined,
  options: GdbOptions & { async: true },
): Promise<ProcessTube<true>>;
export async function debug(
  target: string,
  gdbscript?: string,
  options: GdbOptions = {},
): Promise<ProcessTube<boolean>> {
  const port = await findFreePort();
  const absolute = target.startsWith('/') ? target : `${cwd()}/${target}`;
  const gdbLines = buildGdbScriptLines(absolute, port, gdbscript);

  // Wiring mirrors pwntools: --multi keeps gdbserver alive for the whole
  // session (and any restarts made from the gdb prompt), and we capture
  // gdbserver's stderr (never mixed into the tube's data) to know exactly when
  // gdb has connected. Sending to the target before that handshake completes
  // can race the startup — after it, transport behaves exactly like a plain
  // process tube.
  let resolveGdbConnected!: () => void;
  const gdbConnected = new Promise<void>((res) => {
    resolveGdbConnected = res;
  });
  let seenStderr = '';
  const io = new ProcessTube('gdbserver', {
    ...options,
    args: [
      // --multi: listen-mode server (pwntools-style); survives inferiors so
      // `run`/restart from the gdb prompt keeps working. io.close() kills it.
      '--multi',
      '--no-startup-with-shell',
      `localhost:${port}`,
      absolute,
      ...(options.args ?? []),
    ],
    onStderrData: (chunk) => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        if (line.trim().length > 0) log.debug(`gdbserver: ${line.trim()}`);
      }
      seenStderr = (seenStderr + text).slice(-4096);
      if (seenStderr.includes('Remote debugging from host')) resolveGdbConnected();
    },
  });
  log.info(`launched ${absolute} under gdbserver (gdbserver pid ${io.pid}, port ${port})`);

  const gdbArgs = [gdb.executable, '-q', ...gdbLines.flatMap((line) => ['-ex', line])];
  launchTerminal(gdbArgs);
  log.info(`gdb connects to gdbserver on localhost:${port} in your configured terminal`);

  // debug() must not return before gdb is attached: the target sits stopped at
  // its first instruction until the gdbscript's `continue`, so there is
  // nothing to interact with before this anyway. If the signal never arrives
  // (e.g. a gdbserver version printing it elsewhere), warn and return
  // regardless — launchTerminal errors are also logged.
  const connected = await Promise.race([
    gdbConnected,
    new Promise<'timeout'>((res) => setTimeout(() => res('timeout'), 30_000)),
  ]);
  if (connected === 'timeout') {
    log.warn('gdb did not connect within 30s — is gdb.terminal set correctly? returning the tube anyway');
  }
  log.debug('gdb attached; target continues from the gdbscript; send/recv now reliable');
  return io;
}

/**
 * Attach gdb to an already-running `pid` in a new terminal (requires
 * gdb.terminal to be configured).
 *
 * Note: with Yama (ptrace_scope >= 1 on many distros) attaching to a process
 * that is NOT gdb's child fails with "Operation not permitted". If you need
 * this path, set kernel.yama.ptrace_scope=0 or use debug() (gdbserver-based).
 */
export function attach(targetpid: number, gdbscript?: string): void {
  const lines: string[] = [`attach ${targetpid}`];
  if (gdbscript) lines.push(...gdbscript.split(/\r?\n/));
  if (!lastNonEmptyIsContinue(gdbscript)) lines.push('continue');
  const gdbArgs = [gdb.executable, '-q', '-p', String(targetpid), ...lines.flatMap((l) => ['-ex', l])];
  launchTerminal(gdbArgs);
}

/* ------------------------------- internals ------------------------------- */

function buildGdbScriptLines(absoluteTarget: string, port: number, gdbscript?: string): string[] {
  const lines: string[] = [
    'set confirm off',
    'set pagination off',
    // gdbserver is always on this host, so resolve symbols from the local
    // filesystem instead of streaming library files over the RSP connection
    // (very slow with old-glibc binaries).
    'set sysroot /',
    `file ${absoluteTarget}`,
    `target remote localhost:${port}`,
    // pwndbg sets follow-fork-mode=child at startup, which makes gdb follow
    // each fork and detach its parent: a shell spawned by the target gets
    // detached on its first external command and dies once that command
    // exits. Parent + detach-on-fork keeps the target and any shell it
    // execs running untraced after fork; override from gdbscript if you
    // need to debug child processes instead.
    'set follow-fork-mode parent',
    'set detach-on-fork on',
  ];
  if (gdbscript) lines.push(...gdbscript.split(/\r?\n/));
  if (!lastNonEmptyIsContinue(gdbscript)) lines.push('continue');
  return lines;
}

function lastNonEmptyIsContinue(gdbscript?: string): boolean {
  const last = (gdbscript ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .pop();
  return !!last && /^(continue|c)$/i.test(last);
}

/**
 * Launch gdb in the configured terminal.
 *
 * Terminal templates come in two flavors:
 * - direct-exec (alacritty -e, xterm -e, gnome-terminal --, konsole -e):
 *   the gdb argv is appended as-is.
 * - tmux: `tmux` joins the remaining args and runs them via `sh -c`, so
 *   args containing spaces must be shell-quoted. We quote any gdb arg with
 *   whitespace before handing it to tmux.
 */
function launchTerminal(gdbArgs: string[]): void {
  if (!gdb.terminal || gdb.terminal.length === 0) {
    throw new Error(
      'gdb.terminal is not configured. Set it explicitly, pwntools-style, e.g.\n' +
        "  gdb.terminal = ['alacritty', '-e']\n" +
        "  gdb.terminal = ['tmux', 'new-session', '-d', '-s', 'name']\n" +
        "  gdb.terminal = ['tmux', 'splitw', '-h']\n" +
        "  gdb.terminal = ['gnome-terminal', '--']",
    );
  }
  const terminal = gdb.terminal;
  const isTmux = terminal[0] === 'tmux' || terminal[0].endsWith('/tmux');
  const tail = isTmux
    ? [shellQuoteJoin(gdbArgs)]
    : gdbArgs;
  const fullCommand = [...terminal, ...tail];
  log.debug(`launching terminal: ${fullCommand.join(' ')}`);
  const [termCmd] = fullCommand;
  try {
    const child = spawn(termCmd, fullCommand.slice(1), {
      detached: true,
      stdio: 'ignore',
    });
    // Do not wait for the terminal client to exit; the session outlives us.
    // No temp files to clean up — the gdb script is embedded as -ex flags.
    child.unref();
    child.once('error', (err) => {
      log.error(`failed to launch gdb terminal (${err.message})`);
    });
  } catch (err) {
    log.error(`failed to spawn gdb terminal`, String(err));
  }
}

/** POSIX-style single-quote join (for tmux's sh -c command construction). */
function shellQuoteJoin(args: string[]): string {
  return args
    .map((a) => (/\s/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a))
    .join(' ');
}

/** Find a free TCP port (letting the OS pick, then releasing it). */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close();
        reject(new Error('failed to allocate a free port'));
      }
    });
  });
}

/** Referenced so the compiler keeps @types/node's os module wired (tmpdir used above). */
void execPath;
