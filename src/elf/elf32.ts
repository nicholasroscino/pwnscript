import type { BinReader } from './reader';
import type { ElfHeader, SectionHeader, Symbol, Reloc } from './types';

/* ELF32 struct parsers. Field widths per the ELF32 spec:
 *
 *  Elf32_Ehdr (after e_ident):
 *    e_type(2) e_machine(2) e_version(4) e_entry(4) e_phoff(4) e_shoff(4)
 *    e_flags(4) e_ehsize(2) e_phentsize(2) e_phnum(2) e_shentsize(2)
 *    e_shnum(2) e_shstrndx(2)                        = 36 bytes (52 total)
 *  Elf32_Shdr = 40 bytes
 *  Elf32_Sym  = 16 bytes
 *  Elf32_Rela = 12 bytes, Elf32_Rel = 8 bytes
 *
 * Relocation types used for GOT-building:
 *   R_386_JUMP_SLOT = 7
 */

export const R_386_JUMP_SLOT = 7;

export function parseHeader32(r: BinReader, endian: 'le' | 'be'): ElfHeader {
  const type = r.readU16();
  const machine = r.readU16();
  const version = r.readU32();
  const entry = BigInt(r.readU32());
  const phoff = BigInt(r.readU32());
  const shoff = BigInt(r.readU32());
  const flags = r.readU32();
  const ehsize = r.readU16();
  const phentsize = r.readU16();
  const phnum = r.readU16();
  const shentsize = r.readU16();
  const shnum = r.readU16();
  const shstrndx = r.readU16();
  return {
    class: 32,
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

export function parseSection32(r: BinReader): SectionHeader {
  const nameIdx = r.readU32();
  const type = r.readU32();
  const flags = BigInt(r.readU32());
  const addr = BigInt(r.readU32());
  const offset = r.readU32();
  const size = r.readU32();
  const link = r.readU32();
  const info = r.readU32();
  const addralign = r.readU32();
  const entsize = r.readU32();
  return {
    name: '',
    nameIdx,
    type,
    flags,
    addr,
    offset,
    size,
    link,
    info,
    addralign,
    entsize,
  };
}

/** Parse symbol entries from raw symtab bytes, with names resolved against strtab bytes. */
export function parseSymbols32(symBytes: Buffer, strBytes: Buffer, endian: 'le' | 'be'): Symbol[] {
  const be = endian === 'be';
  const u32 = (b: Buffer, off: number): number => (be ? b.readUInt32BE(off) : b.readUInt32LE(off));
  const u16 = (b: Buffer, off: number): number => (be ? b.readUInt16BE(off) : b.readUInt16LE(off));
  const syms: Symbol[] = [];
  const count = Math.floor(symBytes.length / 16);
  for (let i = 0; i < count; i++) {
    const off = i * 16;
    const nameIdx = u32(symBytes, off);
    const value = u32(symBytes, off + 4);
    const size = u32(symBytes, off + 8);
    const stInfo = symBytes.readUInt8(off + 12);
    const stOther = symBytes.readUInt8(off + 13);
    const shndx = u16(symBytes, off + 14);
    const name = readName(strBytes, nameIdx);
    syms.push({
      name,
      value: BigInt(value >>> 0),
      size: BigInt(size >>> 0),
      bind: stInfo & 0x0f,
      type: stInfo >> 4,
      shndx: stOther,
    });
  }
  return syms;
}

/** Parse relocation entries from raw relocation-section bytes (ELF32 uses Elf32_Rel for i386 GOT use). */
export function parseRelocs32(bytes: Buffer, withAddend: boolean, endian: 'le' | 'be'): Reloc[] {
  const stride = withAddend ? 12 : 8;
  const u32 = (b: Buffer, off: number): number =>
    endian === 'be' ? b.readUInt32BE(off) : b.readUInt32LE(off);
  const count = Math.floor(bytes.length / stride);
  const rels: Reloc[] = [];
  for (let i = 0; i < count; i++) {
    const off = i * stride;
    const rOffset = BigInt(u32(bytes, off) >>> 0);
    const rInfo = u32(bytes, off + 4) >>> 0;
    rels.push({
      offset: rOffset,
      type: rInfo & 0xff,
      symIdx: rInfo >>> 8,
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
