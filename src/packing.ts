/**
 * Packing/unpacking helpers, pwntools-style.
 *
 * Endianness defaults to little-endian to match x86/x86_64. There is no
 * implicit global `context` — endianness is always an explicit parameter,
 * avoiding the hidden-global-state footguns of pwntools.
 */

export type Endian = 'le' | 'be';

/** Pack a 32-bit value. Accepts number or bigint (e.g. from u64). */
export function p32(x: number | bigint, endian: Endian = 'le'): Buffer {
  const b = Buffer.allocUnsafe(4);
  const v = typeof x === 'bigint' ? Number(BigInt.asUintN(32, x)) : x >>> 0;
  if (endian === 'be') b.writeUInt32BE(v);
  else b.writeUInt32LE(v);
  return b;
}

/** Pack a 64-bit value as bigint (required to stay lossless above 2^53). */
export function p64(x: bigint, endian: Endian = 'le'): Buffer {
  const b = Buffer.allocUnsafe(8);
  const v = BigInt.asUintN(64, x);
  if (endian === 'be') b.writeBigUInt64BE(v);
  else b.writeBigUInt64LE(v);
  return b;
}

/** Unpack 4 bytes as unsigned 32-bit number. */
export function u32(b: Buffer, endian: Endian = 'le'): number {
  return endian === 'be' ? b.readUInt32BE(0) : b.readUInt32LE(0);
}

/** Unpack 8 bytes as unsigned 64-bit bigint. */
export function u64(b: Buffer, endian: Endian = 'le'): bigint {
  return endian === 'be' ? b.readBigUInt64BE(0) : b.readBigUInt64LE(0);
}

/** Pad a Buffer on the right to length n (like Python's bytes.ljust). No-op if already >= n. */
export function ljust(b: Buffer, n: number, fill: number | Buffer = 0x00): Buffer {
  return pad(b, n, fill, false);
}

/** Pad a Buffer on the left to length n (like Python's bytes.rjust). No-op if already >= n. */
export function rjust(b: Buffer, n: number, fill: number | Buffer = 0x00): Buffer {
  return pad(b, n, fill, true);
}

function pad(b: Buffer, n: number, fill: number | Buffer, left: boolean): Buffer {
  if (b.length >= n) return b;
  if (typeof fill !== 'number' && fill.length === 0) {
    throw new Error('pad: fill buffer must not be empty');
  }
  const padLen = n - b.length;
  const out = Buffer.alloc(n);
  const at = left ? 0 : b.length;
  const stop = left ? padLen : n;
  if (typeof fill === 'number') {
    out.fill(fill, at, stop);
  } else {
    for (let i = at; i < stop; i += fill.length) {
      fill.copy(out, i, 0, Math.min(fill.length, stop - i));
    }
  }
  b.copy(out, left ? padLen : 0);
  return out;
}

/** Pack a series of values as consecutive 32-bit words (le/be as given). */
export function p32All(xs: (number | bigint)[], endian: Endian = 'le'): Buffer {
  return Buffer.concat(xs.map((x) => p32(x, endian)));
}

/** Pack a series of values as consecutive 64-bit words (le/be as given). */
export function p64All(xs: bigint[], endian: Endian = 'le'): Buffer {
  return Buffer.concat(xs.map((x) => p64(x, endian)));
}
