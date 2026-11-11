import { spawn, type ChildProcess, type StdioOptions } from 'child_process';
import { Tube } from './tube';

export interface ProcessOptions {
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** stderr handling: discard into a black hole (default) or merge into the recv stream. */
  stderr?: 'discard' | 'merge';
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
export class ProcessTube extends Tube {
  readonly pid: number;
  private readonly child: ChildProcess;
  private exited = false;

  constructor(path: string, options: ProcessOptions = {}) {
    super();
    const stdio: StdioOptions = [
      'pipe',
      'pipe',
      options.stderr === 'merge' || options.onStderrData ? 'pipe' : 'ignore',
    ];
    this.child = spawn(path, options.args ?? [], {
      cwd: options.cwd,
      env: options.env,
      stdio,
    });
    this.pid = this.child.pid as number;

    this.child.on('error', (err) => {
      this._feedError(new Error(`process failed: ${err.message}`));
    });

    this.child.on('close', (code, signal) => {
      void code;
      void signal;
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
      const merge = options.stderr === 'merge';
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
    if (this.exited || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('process tube: stdin is closed (target may have exited)');
    }
    this.child.stdin.write(data);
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
  args: string[] = [],
  options: Omit<ProcessOptions, 'args'> = {},
): ProcessTube {
  return new ProcessTube(path, { ...options, args });
}
