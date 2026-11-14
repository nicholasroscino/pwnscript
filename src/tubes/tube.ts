/**
 * ByteAccumulator — growable byte buffer with amortized-O(n) appends and takes.
 *
 * Backed by a single flat Buffer with a [start, end) valid window. Grows
 * geometrically on append and compacts on take, so the common pattern of
 * "lots of small data events, incremental takes" never degrades to O(n²)
 * concatenation.
 */

import { readSync } from 'fs';

export class ByteAccumulator {
  private buf: Buffer = Buffer.alloc(0);
  private start = 0;
  private end = 0;

  get size(): number {
    return this.end - this.start;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    // Capture BEFORE mutating start/end, so the reset below can't
    // accidentally read a shifted window.
    const oldSize = this.size;
    const end = this.end;
    const start = this.start;
    const spare = this.buf.length - end;
    if (spare < chunk.length) {
      const needed = oldSize + chunk.length;
      let cap = this.buf.length || 8192;
      while (cap < needed * 2) cap *= 2;
      const next = Buffer.alloc(cap);
      if (this.size > 0) this.buf.copy(next, 0, start, end);
      this.buf = next;
      this.start = 0;
      this.end = oldSize; // read BEFORE start was zeroed
    }
    chunk.copy(this.buf, this.end);
    this.end += chunk.length;
  }

  /** Index of `delim` inside the valid window, or -1. Handles the delim
   *  spanning a growth boundary safely by refusing matches past `end`. */
  indexOf(delim: Buffer): number {
    let from = this.start;
    for (;;) {
      const idx = this.buf.indexOf(delim, from);
      if (idx === -1) return -1;
      if (idx + delim.length <= this.end) return idx;
      // Match extends past valid data; rescan forward from past this hit.
      from = idx + 1;
      if (from > this.end) return -1;
    }
  }

  /** Consume and return the first `n` bytes (clamped to what's buffered). */
  take(n: number): Buffer {
    const n2 = Math.min(n, this.size);
    if (n2 <= 0) return Buffer.alloc(0);
    const out = Buffer.from(this.buf.subarray(this.start, this.start + n2));
    this.start += n2;
    this.maybeCompact();
    return out;
  }

  /** Consume everything up to and including the first `delim`. null if absent. */
  takeThrough(delim: Buffer): Buffer | null {
    const idx = this.indexOf(delim);
    if (idx === -1) return null;
    const upto = idx + delim.length;
    const out = Buffer.from(this.buf.subarray(this.start, upto));
    this.start = upto;
    this.maybeCompact();
    return out;
  }

  /** Consume and return all buffered bytes (possibly empty). */
  drain(): Buffer {
    if (this.size === 0) return Buffer.alloc(0);
    const out = Buffer.from(this.buf.subarray(this.start, this.end));
    this.start = this.end;
    this.maybeCompact();
    return out;
  }

  /** Release headroom when the consumed prefix grows large. */
  private maybeCompact(): void {
    if (
      this.start > 0 &&
      this.start >= 65536 &&
      this.start * 2 >= this.buf.length
    ) {
      const oldSize = this.size;
      const next = Buffer.alloc(Math.max(8192, oldSize * 2));
      if (this.size > 0) this.buf.copy(next, 0, this.start, this.end);
      this.buf = next;
      this.start = 0;
      this.end = oldSize; // read BEFORE start was zeroed
    }
  }
}

/**
 * Abstract tube base class. Implements all byte-accumulation / waiting /
 * timeout logic against a subclass-supplied transport:
 * - subclass calls `send`'s transport write directly
 * - subclass feeds incoming bytes via `feedData` / `feedEOF`
 * - subclass shuts the transport down in `_closeTransport`
 */
export class EOFError extends Error {
  constructor(msg = "EOF reached") {
    super(msg);
    this.name = "EOFError";
  }
}

export class TimeoutError extends Error {
  constructor(msg = "timed out") {
    super(msg);
    this.name = "TimeoutError";
  }
}

type Waiter = { kind: "bytes"; cap: number } | { kind: "delim"; delim: Buffer };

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

/** Module-level scratch for Atomics.wait-based sleeps (created once). */
const SLEEP_SLOT = new Int32Array(new SharedArrayBuffer(4));

/** Block the thread for ~ms without a running event loop. */
export function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_SLOT, 0, 0, ms);
}

/**
 * Abstract tube base class. Implements all byte-accumulation / waiting /
 * timeout logic against a subclass-supplied transport:
 * - subclass calls `send`'s transport write directly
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
      "this transport does not support synchronous recv; construct it with { async: true }",
    );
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
    return (this.asyncMode
      ? this._recvAsync(n, timeout)
      : this._recvSync(n, timeout)) as TubeResult<Async>;
  }

  /**
   * Receive until `delim` (inclusive). Throws/rejects with TimeoutError if the
   * timeout elapses first, or EOFError if the stream closes before the
   * delimiter is seen. Nothing is consumed until a match is found.
   */
  recvuntil(delim: Buffer | string, timeout?: number): TubeResult<Async> {
    const d = typeof delim === "string" ? Buffer.from(delim, "latin1") : delim;
    return (this.asyncMode
      ? this._recvuntilAsync(d, timeout)
      : this._recvuntilSync(d, timeout)) as TubeResult<Async>;
  }

  /** Convenience: recvuntil('\n'). The trailing newline is kept. */
  recvline(timeout?: number): TubeResult<Async> {
    return this.recvuntil("\n", timeout);
  }

  /**
   * Hand terminal control to the tube until EOF or Ctrl-D.
   *
   * process.stdin is put in raw mode so Ctrl-C (0x03) is forwarded to the
   * target as a raw byte instead of killing this script; Ctrl-D (0x04)
   * exits and restores normal terminal mode.
   */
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
   * to the target as a '\x03' byte, Ctrl-D ends the session) — useful when the
   * you need byte-exact interactivity before a newline, e.g. sending
   * partial input.
   */
  interactive(options: { raw?: boolean } = {}): Promise<void> {
    if (this.interactiveActive)
      return Promise.reject(new Error("interactive() already in progress"));
    this.interactiveActive = true;

    return new Promise<void>((resolve) => {
      const stdin = process.stdin;
      const wasTTY = stdin.isTTY === true;
      const raw = options.raw === true && wasTTY;
      let done = false;

      const finish = (): void => {
        if (done) return;
        done = true;
        stdin.off("data", onData);
        stdin.off("end", onStdinEnd);
        process.off("SIGINT", onSigInt);
        if (raw) stdin.setRawMode(false);
        stdin.pause();
        this.interactiveActive = false;
        resolve();
      };

      const onData = (chunk: Buffer | string): void => {
        if (done) return;
        const b =
          typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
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
      stdin.on("data", onData);
      stdin.once("end", onStdinEnd);
      if (!raw) process.on("SIGINT", onSigInt);
      stdin.resume();
      void this.pumpOutput(finish);
    });
  }

  /** Forward tube output to process.stdout until interactive() ends. */
  private async pumpOutput(finish: () => void): Promise<void> {
    // 100ms polling: zero-cost in practice and lets Ctrl-D / closes unblock us.
    // Always the async path: interactive() needs the event loop alive, so it
    // works on sync tubes too (it never goes through the sync recv dispatch).
    for (;;) {
      try {
        const b = await this._recvAsync(0x1000, 0.1);
        if (b.length > 0) process.stdout.write(b + "\u001b[31m $ \u001b[0m");
      } catch {
        // transport failed — drop loop, interactive ends
      }
      if (this.eof || this.closed || this.failure) {
        finish();
        return;
      }
    }
  }

  /* ------------------------- sync wait implementation ---------------------- */

  private _recvSync(n: number, timeout?: number): Buffer {
    if (this.failure) throw this.failure;
    if (this.acc.size > 0) return this.acc.take(n);
    if (this.eof || this.closed) return Buffer.alloc(0);
    const deadline =
      timeout === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeout * 1000;
    const fd = this._syncFd();
    const buf = Buffer.allocUnsafe(0x10000);
    for (;;) {
      if (this.closed) return this.acc.drain();
      let got: number;
      try {
        got = readSync(fd, buf, 0, buf.length, null);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EAGAIN") {
          const err = new Error(`sync read failed: ${(e as Error).message}`);
          this._feedError(err);
          throw err;
        }
        got = -1; // fd has nothing yet
      }
      if (got === 0) {
        // EOF: async mirror takes buffered data first, then reports EOF.
        this.feedEOF();
        return this.acc.size > 0 ? this.acc.take(n) : Buffer.alloc(0);
      }
      if (got > 0) {
        this.feedData(buf.subarray(0, got));
        if (this.acc.size > 0) return this.acc.take(n);
      }
      if (Date.now() >= deadline) return this.acc.drain();
      sleepSync(1);
    }
  }

  private _recvuntilSync(d: Buffer, timeout?: number): Buffer {
    if (d.length === 0) throw new Error("recvuntil: empty delimiter");
    if (this.failure) throw this.failure;
    const hit = this.acc.takeThrough(d);
    if (hit !== null) return hit;
    if (this.eof || this.closed) {
      throw new EOFError("EOF reached before delimiter was found");
    }
    const deadline =
      timeout === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeout * 1000;
    const fd = this._syncFd();
    const buf = Buffer.allocUnsafe(0x10000);
    for (;;) {
      if (this.closed) {
        throw new EOFError("EOF reached before delimiter was found");
      }
      let got: number;
      try {
        got = readSync(fd, buf, 0, buf.length, null);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EAGAIN") {
          const err = new Error(`sync read failed: ${(e as Error).message}`);
          this._feedError(err);
          throw err;
        }
        got = -1;
      }
      if (got === 0) {
        this.feedEOF();
        const final = this.acc.takeThrough(d);
        if (final !== null) return final;
        throw new EOFError("EOF reached before delimiter was found");
      }
      if (got > 0) {
        this.feedData(buf.subarray(0, got));
        const hit2 = this.acc.takeThrough(d);
        if (hit2 !== null) return hit2;
      }
      if (Date.now() >= deadline) {
        // Mirror async: consume a match that landed in the timeout race,
        // keep nothing else.
        this.acc.takeThrough(d);
        throw new TimeoutError(`timeout after ${timeout}s waiting for delimiter`);
      }
      sleepSync(1);
    }
  }

  /* ------------------------- async wait implementation --------------------- */

  private _recvAsync(n: number, timeout?: number): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.acc.size > 0) {
      return Promise.resolve(this.acc.take(n));
    }
    if (this.eof || this.closed) {
      return Promise.resolve(Buffer.alloc(0));
    }
    return new Promise<Buffer>((resolve, reject) => {
      const entry: WaiterEntry = {
        waiter: { kind: "bytes", cap: n },
        resolve,
        reject,
      };
      this.waiters.push(entry);
      this.armTimer(entry, timeout);
    });
  }

  private _recvuntilAsync(d: Buffer, timeout?: number): Promise<Buffer> {
    if (d.length === 0) {
      return Promise.reject(new Error("recvuntil: empty delimiter"));
    }
    if (this.failure) return Promise.reject(this.failure);
    const hit = this.acc.takeThrough(d);
    if (hit !== null) return Promise.resolve(hit);
    if (this.eof || this.closed) {
      return Promise.reject(
        new EOFError("EOF reached before delimiter was found"),
      );
    }
    return new Promise<Buffer>((resolve, reject) => {
      const entry: WaiterEntry = {
        waiter: { kind: "delim", delim: d },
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
        if (entry.waiter.kind === "bytes") {
          entry.resolve(this.acc.drain());
        } else {
          this.acc.takeThrough(entry.waiter.delim); // keep nothing on timeout
          entry.reject(
            new TimeoutError(`timeout after ${timeout}s waiting for delimiter`),
          );
        }
      } catch {
        // ignore post-teardown races
      }
    }, ms);
    if (typeof entry.timer.unref === "function") entry.timer.unref();
  }

  private pump(): void {
    for (let i = 0; i < this.waiters.length;) {
      const entry = this.waiters[i];
      const isLast = this.settle(entry);
      if (isLast) {
        this.waiters.splice(i, 1);
      } else {
        i += 1;
      }
    }
  }

  /** Try to finish one wait. Returns true if the wait ended (either way). */
  private settle(entry: WaiterEntry): boolean {
    if (this.failure) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(this.failure);
      return true;
    }
    if (entry.waiter.kind === "bytes") {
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
      entry.reject(new EOFError("EOF reached before delimiter was found"));
      return true;
    }
    return false;
  }
}
