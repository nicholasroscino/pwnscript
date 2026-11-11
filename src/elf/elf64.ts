import type { BinReader } from './reader';
import type { ElfHeader, SectionHeader, Symbol, Reloc } from './types';

/* ELF64 struct parsers. Field widths per the ELF64 spec:
 *
 *  Elf64_Ehdr (after e_ident):
 *    e_type(2) e_machine(2) e_version(4) e_entry(8) e_phoff(8) e_shoff(8)
 *    e_flags(4) e_ehsize(2) e_phentsize(2) e_phnum(2) e_shentsize(2)
 *    e_shnum(2) e_shstrndx(2)                        = 48 bytes (64 total)
 *  Elf64_Shdr = 64 bytes
 *  Elf64_Sym  = 24 bytes
 *  Elf64_Rela = 24 bytes, Elf64_Rel = 16 bytes
 *
 * Relocation types used for GOT-building:
 *   R_X86_64_JUMP_SLOT = 7
 */

export const R_X86_64_JUMP_SLOT = 7;

export function parseHeader64(r: BinReader, endian: 'le' | 'be'): ElfHeader {
  const type = r.readU16();
  const machine = r.readU16();
  const version = r.readU32();
  const entry = r.readU64();
  const phoff = r.readU64();
  const shoff = r.readU64();
  const flags = r.readU32();
  const ehsize = r.readU16();
  const phentsize = r.readU16();
  const phnum = r.readU16();
  const shentsize = r.readU16();
  const shnum = r.readU16();
  const shstrndx = r.readU16();
  return {
    class: 64,
    endian,
    type,
    machine,
    version,
    entry,
    phoff,
    shoff,
    flags,
    ehsize,
    phentsize,
    phnum,
    shentsize,
    shnum,
    shstrndx,
  };
}

export function parseSection64(r: BinReader): SectionHeader {
  const nameIdx = r.readU32();
  const type = r.readU32();
  const flags = r.readU64();
  const addr = r.readU64();
  const offset = r.readU64();
  const size = r.readU64();
  const link = r.readU32();
  const info = r.readU32();
  const addralign = r.readU64();
  const entsize = r.readU64();
  return {
    name: '',
    nameIdx,
    type,
    flags,
    addr,
    offset: Number(offset),
    size: Number(size),
    link,
    info,
    addralign: Number(addralign),
    entsize: Number(entsize),
  };
}

/** Parse symbol entries from raw symtab bytes, with names resolved against strtab bytes. */
export function parseSymbols64(symBytes: Buffer, strBytes: Buffer, endian: 'le' | 'be'): Symbol[] {
  const be = endian === 'be';
  const u32 = (b: Buffer, off: number): number => (be ? b.readUInt32BE(off) : b.readUInt32LE(off));
  const u16 = (b: Buffer, off: number): number => (be ? b.readUInt16BE(off) : b.readUInt16LE(off));
  const u64 = (b: Buffer, off: number): bigint => (be ? b.readBigUInt64BE(off) : b.readBigUInt64LE(off));
  const syms: Symbol[] = [];
  const count = Math.floor(symBytes.length / 24);
  for (let i = 0; i < count; i++) {
    const off = i * 24;
    const nameIdx = u32(symBytes, off);
    const stInfo = symBytes.readUInt8(off + 4);
    const stOther = symBytes.readUInt8(off + 5);
    const shndx = u16(symBytes, off + 6);
    const value = u64(symBytes, off + 8);
    const size = u64(symBytes, off + 16);
    const name = readName(strBytes, nameIdx);
    syms.push({
      name,
      value,
      size,
      bind: stInfo & 0x0f,
      type: stInfo >> 4,
      shndx: stOther,
    });
  }
  return syms;
}

/** Parse relocation entries from raw relocation-section bytes. */
export function parseRelocs64(bytes: Buffer, withAddend: boolean, endian: 'le' | 'be'): Reloc[] {
  const stride = withAddend ? 24 : 16;
  const be = endian === 'be';
  const u32 = (b: Buffer, off: number): number => (be ? b.readUInt32BE(off) : b.readUInt32LE(off));
  const u64 = (b: Buffer, off: number): bigint => (be ? b.readBigUInt64BE(off) : b.readBigUInt64LE(off));
  const count = Math.floor(bytes.length / stride);
  const rels: Reloc[] = [];
  for (let i = 0; i < count; i++) {
    const off = i * stride;
    const rOffset = u64(bytes, off);
    const rInfo = u64(bytes, off + 8);
    rels.push({
      offset: rOffset,
      type: Number(rInfo & 0xffffffffn),
      symIdx: Number(rInfo >> 32n),
    });
  }
  return rels;
}

function readName(strBytes: Buffer, idx: number): string {
  if (idx >= strBytes.length) return '';
  let end = strBytes.indexOf(0, idx);
  if (end === -1) end = strBytes.length;
  return strBytes.subarray(idx, end).toString('latin1');
}
