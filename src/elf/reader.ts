/**
 * BinReader — endian-aware cursor over a Buffer.
 */

export class BinReader {
  private readonly buf: Buffer;
  private readonly le: boolean;
  private pos: number;

  constructor(buf: Buffer, endian: 'le' | 'be') {
    this.buf = buf;
    this.le = endian === 'le';
    this.pos = 0;
  }

  get position(): number {
    return this.pos;
  }

  get length(): number {
    return this.buf.length;
  }

  seek(offset: number): void {
    this.pos = offset;
  }

  readU8(): number {
    const v = this.buf.readUInt8(this.pos);
    this.pos += 1;
    return v;
  }

  readU16(): number {
    const v = this.le ? this.buf.readUInt16LE(this.pos) : this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  readU32(): number {
    const v = this.le ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  readU64(): bigint {
    const v = this.le ? this.buf.readBigUInt64LE(this.pos) : this.buf.readBigUInt64BE(this.pos);
    this.pos += 8;
    return v;
  }

  readI64(): bigint {
    const v = this.le ? this.buf.readBigInt64LE(this.pos) : this.buf.readBigInt64BE(this.pos);
    this.pos += 8;
    return v;
  }

  readBytes(n: number): Buffer {
    const end = this.pos + n;
    if (end > this.buf.length) {
      throw new Error(`BinReader: read of ${n} bytes at ${this.pos} exceeds buffer of ${this.buf.length}`);
    }
    const out = Buffer.from(this.buf.subarray(this.pos, end));
    this.pos = end;
    return out;
  }

  /** NUL-terminated string starting at `offset` (does not move the cursor). */
  readCString(offset: number): string {
    return readCString(this.buf, offset);
  }
}

/** Read a NUL-terminated latin1 string from `buf` starting at `offset`. */
export function readCString(buf: Buffer, offset: number): string {
  if (offset < 0 || offset >= buf.length) return '';
  const z = buf.indexOf(0, offset);
  const end = z === -1 ? buf.length : z;
  // latin1 keeps byte values intact for names that aren't valid UTF-8.
  return buf.subarray(offset, end).toString('latin1');
}
