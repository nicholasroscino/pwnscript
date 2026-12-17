import { spawn, type ChildProcess, type StdioOptions } from 'child_process';
import { Tube } from './tube';
import { sleepSync, tryReadSync, tryWriteSync } from './sync';

export interface ProcessOptions {
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** stderr handling: discard into a black hole (default) or merge into the recv stream. */
  stderr?: 'discard' | 'merge';
  /**
   * Event-loop-friendly mode: recv-family methods resolve Promises instead of
   * blocking the thread (default: synchronous, pwntools-style). Note that
   * `await` works on both, so existing scripts keep running either way.
   */
  async?: boolean;
  /**
   * Observe raw stderr bytes directly, without mixing them into the recv
   * stream. Causes stderr to be captured as a pipe (instead of discarded).
   * Used internally by gdb.debug() to detect when gdb has connected.
   */
  onStderrData?: (chunk: Buffer) => void;
}

/**
 * Tube backed by a spawned child process (child_process.spawn).
 * stdout feeds the tube; `send()` writes to the child's stdin.
 */
export class ProcessTube<Async extends boolean = false> extends Tube<Async> {
  readonly pid: number;
  private readonly child: ChildProcess;
  private readonly mergeStderr: boolean;
  private exited = false;
  private stdoutEof = false;
  private stderrEof = false;

  constructor(path: string, options: ProcessOptions = {}) {
    super({ async: options.async });
    this.mergeStderr = options.stderr === 'merge';
    const stdio: StdioOptions = [
      'pipe',
      'pipe',
      this.mergeStderr || options.onStderrData ? 'pipe' : 'ignore',
    ];
    this.child = spawn(path, options.args ?? [], {
      cwd: options.cwd,
      env: options.env,
      stdio,
    });
    this.pid = this.child.pid ?? -1;

    this.child.on('error', (err) => {
      this._feedError(new Error(`process failed: ${err.message}`));
    });

    this.child.on('close', () => {
      this.exited = true;
      this.feedEOF();
    });

    const stdout = this.child.stdout;
    if (stdout) {
      stdout.on('data', (chunk: Buffer) => {
        this.feedData(chunk);
      });
      stdout.on('error', (err) => {
        this._feedError(new Error(`stdout error: ${err.message}`));
      });
    }

    const stderrStream = this.child.stderr;
    if (stderrStream) {
      const merge = this.mergeStderr;
      const hook = options.onStderrData;
      if (merge || hook) {
        stderrStream.on('data', (chunk: Buffer) => {
          if (merge) this.feedData(chunk);
          if (hook) hook(chunk);
        });
        stderrStream.on('error', () => {
          // let 'close' handle teardown
        });
      }
    }

    const stdin = this.child.stdin;
    if (stdin) {
      // EPIPE when the child exits while we still hold data — surface as EOF.
      stdin.on('error', () => {});
    }
  }

  send(data: Buffer | string): void {
    const b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    if (this.exited) {
      throw new Error('process tube: stdin is closed (target may have exited)');
    }
    if (this.asyncMode) {
      if (!this.child.stdin || this.child.stdin.destroyed) {
        throw new Error('process tube: stdin is closed (target may have exited)');
      }
      this.child.stdin.write(b);
      return;
    }
    // Sync mode: write straight to the stdin fd. Node's writable layer queues
    // writes for the event loop, which a blocking sync recv starves — large
    // payloads would never leave and the target would never answer. The fd
    // path is pwntools-like (blocking os.write), with stdout interleaved
    // while the pipe is full so echo-style targets cannot deadlock us.
    const inFd = this._stdinFd();
    const rbuf = Buffer.allocUnsafe(0x10000);
    let off = 0;
    while (off < b.length) {
      let w: number;
      try {
        w = tryWriteSync(inFd, b, off, b.length - off);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EPIPE') {
          throw new Error('process tube: stdin is closed (target may have exited)');
        }
        throw e;
      }
      if (w > 0) {
        off += w;
        continue;
      }
      // stdin pipe full: drain child output while we wait
      const status = this._pollSync(rbuf);
      if (status === 'eof') {
        throw new Error('process tube: stdin is closed (target may have exited)');
      }
      if (status === 'empty') {
        sleepSync(1);
      }
    }
  }

  protected override _pollSync(buf: Buffer): 'data' | 'eof' | 'empty' {
    if (!this.mergeStderr) {
      return super._pollSync(buf);
    }
    let gotData = false;
    if (!this.stdoutEof) {
      const got = tryReadSync(this._syncFd(), buf);
      if (got === 0) this.stdoutEof = true;
      else if (got > 0) {
        this.feedData(buf.subarray(0, got));
        gotData = true;
      }
    }
    if (!this.stderrEof) {
      const errFd = this._stderrFd();
      if (errFd === null) {
        this.stderrEof = true;
      } else {
        const got = tryReadSync(errFd, buf);
        if (got === 0) this.stderrEof = true;
        else if (got > 0) {
          this.feedData(buf.subarray(0, got));
          gotData = true;
        }
      }
    }
    if (gotData) return 'data';
    if (this.stdoutEof && this.stderrEof) return 'eof';
    return 'empty';
  }

  /** Raw stdout fd for Tube's synchronous recv poll loop. */
  protected _syncFd(): number {
    const fd = (this.child.stdout as unknown as { _handle?: { fd?: number } } | null)
      ?._handle?.fd;
    if (typeof fd !== 'number' || fd < 0) {
      throw new Error('process tube: no readable fd on child stdout');
    }
    return fd;
  }

  /** Raw stderr fd when stderr is merged into the sync recv loop. */
  private _stderrFd(): number | null {
    const fd = (this.child.stderr as unknown as { _handle?: { fd?: number } } | null)
      ?._handle?.fd;
    return typeof fd === 'number' && fd >= 0 ? fd : null;
  }

  /** Raw stdin fd for the synchronous send path. */
  protected _stdinFd(): number {
    const fd = (this.child.stdin as unknown as { _handle?: { fd?: number } } | null)
      ?._handle?.fd;
    if (typeof fd !== 'number' || fd < 0) {
      throw new Error('process tube: no writable fd on child stdin');
    }
    return fd;
  }

  protected _closeTransport(): void {
    // pwntools-style: closing the tube kills the target (best effort).
    try {
      this.child.kill('SIGKILL');
    } catch {
      // already dead
    }
  }

  /** Kill the target with the given signal (default SIGKILL). */
  kill(signal: NodeJS.Signals = 'SIGKILL'): void {
    try {
      this.child.kill(signal);
    } catch {
      // already dead
    }
  }

  /** Wait for the process to exit; resolves with the exit code, or null if signaled. */
  wait(): Promise<number | null> {
    if (this.exited) {
      return Promise.resolve(this.child.exitCode);
    }
    return new Promise((resolve) => {
      this.child.once('close', () => resolve(this.child.exitCode));
    });
  }
}

/**
 * `process` tube factory, pwntools-style:
 *
 *   io = process('./vuln', ['arg']);
 */
export function process(
  path: string,
  args?: string[],
  options?: Omit<ProcessOptions, 'args'> & { async?: false },
): ProcessTube;
export function process(
  path: string,
  args: string[] | undefined,
  options: Omit<ProcessOptions, 'args'> & { async: true },
): ProcessTube<true>;
export function process(
  path: string,
  args: string[] = [],
  options: Omit<ProcessOptions, 'args'> = {},
): ProcessTube<boolean> {
  return new ProcessTube(path, { ...options, args });
}
