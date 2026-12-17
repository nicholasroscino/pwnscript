import { ByteAccumulator } from './buffer';
import { EOFError, TimeoutError } from './errors';
import { sleepSync, tryReadSync } from './sync';

export { ByteAccumulator } from './buffer';
export { EOFError, TimeoutError } from './errors';
export { sleepSync } from './sync';

type Waiter = { kind: 'bytes'; cap: number } | { kind: 'delim'; delim: Buffer };

interface WaiterEntry {
  waiter: Waiter;
  resolve: (b: Buffer) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}

/** Result of a recv-family call: Promise in async mode, plain value in sync mode. */
export type TubeResult<Async extends boolean, T = Buffer> = Async extends true
  ? Promise<T>
  : T;

/**
 * Abstract tube base class. Implements all byte-accumulation / waiting /
 * timeout logic against a subclass-supplied transport:
 * - subclass implements `send()`
 * - subclass feeds incoming bytes via `feedData` / `feedEOF`
 * - subclass shuts the transport down in `_closeTransport`
 *
 * recv-family methods are synchronous by default (pwntools-style blocking
 * reads, `asyncMode === false`): they block the thread on the transport's fd
 * via a readSync poll loop, so exploit scripts read like Python with no
 * `await` noise. Pass `{ async: true }` to a tube's constructor (or its
 * factory) for the event-loop-friendly Promise-based behavior instead —
 * existing `await tube.recvuntil(...)` calls keep working either way, since
 * awaiting a plain value is a no-op.
 */
export abstract class Tube<Async extends boolean = false> {
  private acc = new ByteAccumulator();
  private waiters: WaiterEntry[] = [];
  private eof = false;
  private closed = false;
  private failure?: Error;
  private interactiveActive = false;
  /** Runtime flag backing the generic `Async` marker (compile-time only). */
  protected readonly asyncMode: boolean;

  constructor(options: { async?: boolean } = {}) {
    this.asyncMode = options.async === true;
  }

  /** Send raw bytes through the transport. */
  abstract send(data: Buffer | string): void;

  /** Tear down the transport (pipes, socket, ...). Called at most once. */
  protected abstract _closeTransport(): void;

  /**
   * File descriptor the sync poll loop can readSync() on. Transports backed
   * by a real fd override this; the base implementation makes sync waiting
   * fail loudly on exotic transports.
   */
  protected _syncFd(): number {
    throw new Error(
      'this transport does not support synchronous recv; construct it with { async: true }',
    );
  }

  /**
   * Perform one non-blocking sync poll step on the underlying transport.
   * Subclasses with multiple readable fds (e.g. merged stderr) can override this.
   */
  protected _pollSync(buf: Buffer): 'data' | 'eof' | 'empty' {
    const fd = this._syncFd();
    const got = tryReadSync(fd, buf);
    if (got === 0) return 'eof';
    if (got > 0) {
      this.feedData(buf.subarray(0, got));
      return 'data';
    }
    return 'empty';
  }

  /** Subclass hook: bytes arrived on the transport. */
  protected feedData(chunk: Buffer): void {
    if (this.closed) return;
    this.acc.append(chunk);
    this.pump();
  }

  /** Subclass hook: transport read side ended (optionally due to an error). */
  protected feedEOF(err?: Error): void {
    if (err && !this.failure) this.failure = err;
    this.eof = true;
    this.pump();
  }

  /** Subclass hook: transport hit a hard error (read side failed). */
  protected _feedError(err: Error): void {
    this.feedEOF(err);
  }

  /**
   * Receive up to `n` bytes. Returns as soon as at least 1 byte is
   * available, or on EOF/timeout — returning whatever is buffered (possibly
   * an empty Buffer). Timeout is in seconds; omit to wait indefinitely.
   *
   * Sync mode (default): blocks the thread, returns a Buffer. Async mode
   * (`{ async: true }`): resolves a Promise with identical semantics.
   */
  recv(n = 0x1000, timeout?: number): TubeResult<Async> {
    return (
      this.asyncMode ? this._recvAsync(n, timeout) : this._recvSync(n, timeout)
    ) as TubeResult<Async>;
  }

  /**
   * Receive until `delim` (inclusive). Throws/rejects with TimeoutError if the
   * timeout elapses first, or EOFError if the stream closes before the
   * delimiter is seen. Nothing is consumed until a match is found.
   */
  recvuntil(delim: Buffer | string, timeout?: number): TubeResult<Async> {
    const d = typeof delim === 'string' ? Buffer.from(delim, 'latin1') : delim;
    return (
      this.asyncMode
        ? this._recvuntilAsync(d, timeout)
        : this._recvuntilSync(d, timeout)
    ) as TubeResult<Async>;
  }

  /** Convenience: recvuntil('\n'). The trailing newline is kept. */
  recvline(timeout?: number): TubeResult<Async> {
    return this.recvuntil('\n', timeout);
  }

  /**
   * Drop into an interactive session: tube output streams to stdout, terminal
   * input is forwarded to the tube.
   *
   * Default (pwntools-style): the terminal stays in cooked mode, so your tty
   * echoes and line-edits what you type and the complete line (+ '\n') is
   * forwarded on Enter. Ctrl-C returns control to the script (tube stays
   * open); Ctrl-D / stdin EOF also ends the session.
   *
   * `raw: true` forwards every keystroke immediately instead (Ctrl-C is sent
   * to the target as a '\x03' byte, Ctrl-D ends the session) — useful when
   * you need byte-exact interactivity before a newline, e.g. sending
   * partial input.
   */
  interactive(options: { raw?: boolean } = {}): Promise<void> {
    if (this.interactiveActive) {
      return Promise.reject(new Error('interactive() already in progress'));
    }
    this.interactiveActive = true;

    return new Promise<void>((resolve) => {
      const stdin = process.stdin;
      const wasTTY = stdin.isTTY === true;
      const raw = options.raw === true && wasTTY;
      let done = false;
      let cancelPumpWait: (() => void) | null = null;

      const finish = (): void => {
        if (done) return;
        done = true;
        stdin.off('data', onData);
        stdin.off('end', onStdinEnd);
        process.off('SIGINT', onSigInt);
        if (raw) stdin.setRawMode(false);
        stdin.pause();
        if (cancelPumpWait) {
          cancelPumpWait();
          cancelPumpWait = null;
        }
        this.interactiveActive = false;
        resolve();
      };

      const onData = (chunk: Buffer | string): void => {
        if (done) return;
        const b =
          typeof chunk === 'string' ? Buffer.from(chunk, 'latin1') : chunk;
        if (raw) {
          const idx = b.indexOf(0x04); // Ctrl-D
          if (idx >= 0) {
            if (idx > 0) this.send(b.subarray(0, idx));
            finish();
          } else {
            this.send(b);
          }
        } else {
          // Cooked mode: the tty line discipline hands us complete lines
          // (newline included). Forward as-is; the target does the parsing.
          this.send(b);
        }
      };
      const onStdinEnd = (): void => {
        finish();
      };
      // Cooked-mode Ctrl-C: pwntools-style, exit the interactive loop and let
      // the script keep going (removing our listener also restores the
      // process-killing default for signals that hit outside interactive()).
      const onSigInt = (): void => {
        finish();
      };

      if (raw) stdin.setRawMode(true);
      stdin.on('data', onData);
      stdin.once('end', onStdinEnd);
      if (!raw) process.on('SIGINT', onSigInt);
      stdin.resume();
      void this.pumpOutput(finish, () => done, (cancel) => {
        cancelPumpWait = cancel;
      });
    });
  }

  /** Forward tube output to process.stdout until interactive() ends. */
  private async pumpOutput(
    finish: () => void,
    isDone: () => boolean,
    setCancel: (cancel: (() => void) | null) => void,
  ): Promise<void> {
    // Always the async path: interactive() needs the event loop alive, so it
    // works on sync tubes too (it never goes through the sync recv dispatch).
    while (!isDone()) {
      try {
        const b = await this._recvAsyncCancellable(0x1000, 0.1, setCancel);
        setCancel(null);
        if (b.length > 0 && !isDone()) {
          process.stdout.write(b);
        }
      } catch {
        setCancel(null);
        // transport failed — drop loop, interactive ends
        finish();
        return;
      }
      if (isDone()) return;
      if (this.eof || this.closed || this.failure) {
        finish();
        return;
      }
    }
  }

  private _recvAsyncCancellable(
    n: number,
    timeout: number,
    setCancel: (cancel: (() => void) | null) => void,
  ): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (n <= 0) return Promise.resolve(Buffer.alloc(0));
    if (this.acc.size > 0) return Promise.resolve(this.acc.take(n));
    if (this.eof || this.closed) return Promise.resolve(Buffer.alloc(0));
    return new Promise<Buffer>((resolve, reject) => {
      const entry: WaiterEntry = {
        waiter: { kind: 'bytes', cap: n },
        resolve,
        reject,
      };
      this.waiters.push(entry);
      this.armTimer(entry, timeout);
      setCancel(() => {
        const i = this.waiters.indexOf(entry);
        if (i !== -1) this.waiters.splice(i, 1);
        if (entry.timer) clearTimeout(entry.timer);
        resolve(Buffer.alloc(0));
      });
    });
  }

  /* ------------------------- sync wait implementation ---------------------- */

  private _recvSync(n: number, timeout?: number): Buffer {
    if (this.failure) throw this.failure;
    if (n <= 0) return Buffer.alloc(0);
    if (this.acc.size > 0) return this.acc.take(n);
    if (this.eof || this.closed) return Buffer.alloc(0);
    const deadline =
      timeout === undefined
        ? Number.POSITIVE_INFINITY
        : Date.now() + timeout * 1000;
    const buf = Buffer.allocUnsafe(0x10000);
    for (;;) {
      if (this.failure) throw this.failure;
      if (this.eof || this.closed) return this.acc.take(n);
      let status: 'data' | 'eof' | 'empty';
      try {
        status = this._pollSync(buf);
      } catch (e) {
        const err = new Error(`sync read failed: ${(e as Error).message}`);
        this._feedError(err);
        throw err;
      }
      if (status === 'eof') {
        this.feedEOF();
        return this.acc.size > 0 ? this.acc.take(n) : Buffer.alloc(0);
      }
      if (status === 'data' && this.acc.size > 0) {
        return this.acc.take(n);
      }
      if (Date.now() >= deadline) return this.acc.take(n);
      sleepSync(1);
    }
  }

  private _recvuntilSync(d: Buffer, timeout?: number): Buffer {
    if (d.length === 0) throw new Error('recvuntil: empty delimiter');
    if (this.failure) throw this.failure;
    const hit = this.acc.takeThrough(d);
    if (hit !== null) return hit;
    if (this.eof || this.closed) {
      throw new EOFError('EOF reached before delimiter was found');
    }
    const deadline =
      timeout === undefined
        ? Number.POSITIVE_INFINITY
        : Date.now() + timeout * 1000;
    const buf = Buffer.allocUnsafe(0x10000);
    for (;;) {
      if (this.failure) throw this.failure;
      if (this.eof || this.closed) {
        const final = this.acc.takeThrough(d);
        if (final !== null) return final;
        throw new EOFError('EOF reached before delimiter was found');
      }
      let status: 'data' | 'eof' | 'empty';
      try {
        status = this._pollSync(buf);
      } catch (e) {
        const err = new Error(`sync read failed: ${(e as Error).message}`);
        this._feedError(err);
        throw err;
      }
      if (status === 'eof') {
        this.feedEOF();
        const final = this.acc.takeThrough(d);
        if (final !== null) return final;
        throw new EOFError('EOF reached before delimiter was found');
      }
      if (status === 'data') {
        const hit2 = this.acc.takeThrough(d);
        if (hit2 !== null) return hit2;
      }
      if (Date.now() >= deadline) {
        const lastChance = this.acc.takeThrough(d);
        if (lastChance !== null) return lastChance;
        throw new TimeoutError(
          `timeout after ${timeout}s waiting for delimiter`,
        );
      }
      sleepSync(1);
    }
  }

  /* ------------------------- async wait implementation --------------------- */

  private _recvAsync(n: number, timeout?: number): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (n <= 0) return Promise.resolve(Buffer.alloc(0));
    if (this.acc.size > 0) {
      return Promise.resolve(this.acc.take(n));
    }
    if (this.eof || this.closed) {
      return Promise.resolve(Buffer.alloc(0));
    }
    return new Promise<Buffer>((resolve, reject) => {
      const entry: WaiterEntry = {
        waiter: { kind: 'bytes', cap: n },
        resolve,
        reject,
      };
      this.waiters.push(entry);
      this.armTimer(entry, timeout);
    });
  }

  private _recvuntilAsync(d: Buffer, timeout?: number): Promise<Buffer> {
    if (d.length === 0) {
      return Promise.reject(new Error('recvuntil: empty delimiter'));
    }
    if (this.failure) return Promise.reject(this.failure);
    const hit = this.acc.takeThrough(d);
    if (hit !== null) return Promise.resolve(hit);
    if (this.eof || this.closed) {
      return Promise.reject(
        new EOFError('EOF reached before delimiter was found'),
      );
    }
    return new Promise<Buffer>((resolve, reject) => {
      const entry: WaiterEntry = {
        waiter: { kind: 'delim', delim: d },
        resolve,
        reject,
      };
      this.waiters.push(entry);
      this.armTimer(entry, timeout);
    });
  }

  /** Tear down the transport and reject/close all pending waits. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this._closeTransport();
    } catch {
      // transport already gone
    }
    this.pump();
  }

  /** Exposed for tests/debugging. */
  get _buffered(): number {
    return this.acc.size;
  }

  private armTimer(entry: WaiterEntry, timeout: number | undefined): void {
    if (timeout === undefined) return;
    const ms = Math.min(Math.ceil(timeout * 1000), 0x7fffffff);
    entry.timer = setTimeout(() => {
      const i = this.waiters.indexOf(entry);
      if (i === -1) return;
      this.waiters.splice(i, 1);
      try {
        if (entry.waiter.kind === 'bytes') {
          entry.resolve(this.acc.take(entry.waiter.cap));
        } else {
          const hit = this.acc.takeThrough(entry.waiter.delim);
          if (hit !== null) {
            entry.resolve(hit);
          } else {
            entry.reject(
              new TimeoutError(`timeout after ${timeout}s waiting for delimiter`),
            );
          }
        }
      } catch {
        // ignore post-teardown races
      }
    }, ms);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  private pump(): void {
    // Strictly FIFO: only the head waiter may consume from the byte stream.
    // Skipping past an unsettled head waiter would let a later waiter steal
    // bytes out from under it.
    while (this.waiters.length > 0) {
      const entry = this.waiters[0];
      if (!this.settle(entry)) break;
      this.waiters.shift();
    }
  }

  /** Try to finish one wait. Returns true if the wait ended (either way). */
  private settle(entry: WaiterEntry): boolean {
    if (this.failure) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(this.failure);
      return true;
    }
    if (entry.waiter.kind === 'bytes') {
      if (this.acc.size > 0) {
        const data = this.acc.take(Math.min(this.acc.size, entry.waiter.cap));
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(data);
        return true;
      }
      if (this.eof || this.closed) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(Buffer.alloc(0));
        return true;
      }
      return false;
    }
    // delim
    const hit = this.acc.takeThrough(entry.waiter.delim);
    if (hit !== null) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.resolve(hit);
      return true;
    }
    if (this.eof || this.closed) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new EOFError('EOF reached before delimiter was found'));
      return true;
    }
    return false;
  }
}
