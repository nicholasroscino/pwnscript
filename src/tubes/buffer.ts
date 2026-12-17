/**
 * ByteAccumulator — growable byte buffer with amortized-O(n) appends and takes.
 *
 * Backed by a single flat Buffer with a [start, end) valid window. Grows
 * geometrically on append and compacts on take, so the common pattern of
 * "lots of small data events, incremental takes" never degrades to O(n²)
 * concatenation.
 */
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
      if (oldSize > 0) this.buf.copy(next, 0, start, end);
      this.buf = next;
      this.start = 0;
      this.end = oldSize;
    }
    chunk.copy(this.buf, this.end);
    this.end += chunk.length;
  }

  /**
   * Offset of `delim` relative to the start of the unread window, or -1 if absent.
   * Only scans within [start, end), never inspecting stale bytes outside the window.
   */
  indexOf(delim: Buffer): number {
    if (delim.length === 0) return 0;
    if (delim.length > this.size) return -1;
    return this.buf.subarray(this.start, this.end).indexOf(delim);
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
    const rel = this.indexOf(delim);
    if (rel === -1) return null;
    const upto = this.start + rel + delim.length;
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
      if (oldSize > 0) this.buf.copy(next, 0, this.start, this.end);
      this.buf = next;
      this.start = 0;
      this.end = oldSize;
    }
  }
}
