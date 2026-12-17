import fs from 'fs';
import { BinReader, readCString } from './reader';
import * as E32 from './elf32';
import * as E64 from './elf64';
import type { ElfHeader, SectionHeader, Symbol, Reloc } from './types';

/* Public ELF class. Parses ELF32/ELF64 x86/x86_64 binaries without external
 * dependencies. Scope per the design doc: headers, sections, symbols, GOT,
 * and a best-effort PLT. Program-header-dependent parsing stays out of scope.
 */

export class Elf {
  readonly path?: string;
  readonly header: ElfHeader;
  /** Sections by name (a name that appears twice keeps the last one). */
  readonly sections: Map<string, SectionHeader>;
  /** name → virtual address, from .symtab (or .dynsym if stripped). */
  readonly symbols: Map<string, bigint>;
  /** name → GOT slot address (JUMP_SLOT relocations against .dynsym). */
  readonly got: Map<string, bigint>;
  /** name → best-effort PLT stub address. Verify before trusting in a chain. */
  readonly plt: Map<string, bigint>;

  /** All symbol tables parsed, keyed by owning section name (.symtab, .dynsym). */
  readonly symbolTables: Map<string, Symbol[]>;
  /** Parsed relocations, keyed by owning section name (.rela.plt, .rel.plt, ...). */
  readonly relocations: Map<string, Reloc[]>;

  /* Internal, index-ordered section list (needed because `link` fields are numeric). */
  private readonly secList: SectionHeader[];
  private readonly buf: Buffer;

  static fromFile(path: string): Elf {
    return new Elf(fs.readFileSync(path), path);
  }

  constructor(buf: Buffer, path?: string) {
    this.buf = buf;
    if (buf.length < 16) {
      throw new Error('not an ELF file: shorter than 16 bytes');
    }
    if (buf.readUInt32BE(0) !== 0x7f454c46) {
      throw new Error('not an ELF file: bad magic');
    }
    const eiClass = buf.readUInt8(4);
    const eiData = buf.readUInt8(5);
    if (eiClass !== 1 && eiClass !== 2) {
      throw new Error(`unknown ELF class ${eiClass}`);
    }
    if (eiData !== 1 && eiData !== 2) {
      throw new Error(`unknown ELF endianness ${eiData}`);
    }
    const elfClass: 32 | 64 = eiClass === 1 ? 32 : 64;
    const endian: 'le' | 'be' = eiData === 1 ? 'le' : 'be';
    const minEhdrSize = elfClass === 32 ? 52 : 64;
    if (buf.length < minEhdrSize) {
      throw new Error(`truncated ELF header: expected at least ${minEhdrSize} bytes`);
    }

    this.path = path;
    const r = new BinReader(buf, endian);
    // e_ident (first 16 bytes) handled above; the class-specific header parse starts after it.
    r.seek(16);
    this.header =
      elfClass === 32
        ? E32.parseHeader32(r, endian)
        : E64.parseHeader64(r, endian);

    this.secList = this.parseSections(buf, endian, elfClass);
    this.sections = new Map();
    for (const sec of this.secList) {
      if (sec.name.length > 0) this.sections.set(sec.name, sec);
    }

    this.symbolTables = this.parseSymbolTables(buf, endian, elfClass);
    this.relocations = this.parseRelocationTables(buf, endian, elfClass);

    this.symbols = this.buildSymbolsMap();
    this.got = this.buildGot();
    this.plt = this.buildPlt();
  }

  getSection(name: string): SectionHeader | undefined {
    return this.sections.get(name);
  }

  /** Raw bytes of a section (clamped to file bounds). */
  sectionBytes(name: string): Buffer | undefined {
    const sec = this.sections.get(name);
    if (!sec) return undefined;
    return getFileRange(this.buf, sec.offset, sec.size);
  }

  private parseSections(
    buf: Buffer,
    endian: 'le' | 'be',
    elfClass: 32 | 64,
  ): SectionHeader[] {
    const h = this.header;
    const shoff = Number(h.shoff);
    if (shoff === 0 || h.shnum === 0 || h.shentsize === 0) return [];
    const entsize = h.shentsize;
    if (shoff < 0 || shoff + h.shnum * entsize > buf.length) {
      throw new Error('truncated ELF section header table');
    }
    const r = new BinReader(buf, endian);
    const out: SectionHeader[] = [];
    for (let i = 0; i < h.shnum; i++) {
      r.seek(shoff + i * entsize);
      out.push(elfClass === 32 ? E32.parseSection32(r) : E64.parseSection64(r));
    }

    // Resolve names from the section-header string table (shstrndx).
    const shstrndx = h.shstrndx;
    if (shstrndx > 0 && shstrndx < out.length) {
      const shstr = out[shstrndx];
      const bytes = getFileRange(buf, shstr.offset, shstr.size);
      for (const sec of out) {
        sec.name = readCString(bytes, sec.nameIdx);
      }
    }
    return out;
  }

  private parseSymbolTables(
    buf: Buffer,
    endian: 'le' | 'be',
    elfClass: 32 | 64,
  ): Map<string, Symbol[]> {
    const tables = new Map<string, Symbol[]>();
    for (const name of ['.symtab', '.dynsym']) {
      const sec = this.secList.find((s) => s.name === name);
      if (!sec) continue;
      // sh_link is the numeric index of the paired string table section.
      const strSec = this.secList[sec.link];
      if (!strSec) continue;
      const symBytes = getFileRange(buf, sec.offset, sec.size);
      const strBytes = getFileRange(buf, strSec.offset, strSec.size);
      tables.set(
        name,
        elfClass === 32
          ? E32.parseSymbols32(symBytes, strBytes, endian)
          : E64.parseSymbols64(symBytes, strBytes, endian),
      );
    }
    return tables;
  }

  private parseRelocationTables(
    buf: Buffer,
    endian: 'le' | 'be',
    elfClass: 32 | 64,
  ): Map<string, Reloc[]> {
    const rels = new Map<string, Reloc[]>();
    for (const sec of this.secList) {
      if (
        sec.name !== '.rela.plt' &&
        sec.name !== '.rel.plt' &&
        sec.name !== '.rela.dyn' &&
        sec.name !== '.rel.dyn'
      ) {
        continue;
      }
      const withAddend = sec.name.startsWith('.rela');
      const bytes = getFileRange(buf, sec.offset, sec.size);
      rels.set(
        sec.name,
        elfClass === 32
          ? E32.parseRelocs32(bytes, withAddend, endian)
          : E64.parseRelocs64(bytes, withAddend, endian),
      );
    }
    return rels;
  }

  private buildSymbolsMap(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    // Prefer .symtab (richer); fall back to .dynsym (stripped binaries).
    const src =
      this.symbolTables.get('.symtab') ??
      this.symbolTables.get('.dynsym') ??
      [];
    for (const sym of src) {
      // Skip unnamed and undefined (SHN_UNDEF = 0) symbols so imported
      // placeholders don't pollute elf.symbols or overwrite defined entries.
      if (sym.name.length === 0 || sym.shndx === 0) continue;
      out.set(sym.name, sym.value);
    }
    return out;
  }

  private buildGot(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    const dynsym = this.symbolTables.get('.dynsym') ?? [];
    for (const secName of ['.rela.plt', '.rel.plt']) {
      const relocs = this.relocations.get(secName);
      if (!relocs) continue;
      for (const reloc of relocs) {
        // R_X86_64_JUMP_SLOT = 7, R_386_JUMP_SLOT = 7 — same code, both archs.
        if (reloc.type !== E64.R_X86_64_JUMP_SLOT) continue;
        const sym = dynsym[reloc.symIdx];
        if (!sym || sym.name.length === 0) continue;
        out.set(sym.name, reloc.offset);
      }
    }
    return out;
  }

  /**
   * Best-effort PLT stub mapping. The layout of .plt varies (and .plt.sec's
   * presence shifts offsets), so callers should treat these as approximations.
   * elf.got[name] is the reliable primitive.
   */
  private buildPlt(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    const stride = 16n;
    const pltSec = this.sections.get('.plt');
    const pltSec2 = this.sections.get('.plt.sec');
    if (!pltSec && !pltSec2) return out;
    const dynsym = this.symbolTables.get('.dynsym') ?? [];
    let relIdx = 0;
    for (const secName of ['.rela.plt', '.rel.plt']) {
      const relocs = this.relocations.get(secName);
      if (!relocs) continue;
      for (const reloc of relocs) {
        if (reloc.type !== E64.R_X86_64_JUMP_SLOT) continue;
        const sym = dynsym[reloc.symIdx];
        if (!sym || sym.name.length === 0) continue;
        const stubAddr = pltSec2
          ? pltSec2.addr + stride * BigInt(relIdx)
          : pltSec!.addr + stride * (BigInt(relIdx) + 1n);
        out.set(sym.name, stubAddr);
        relIdx += 1;
      }
    }
    return out;
  }
}

/* ------------------------------- helpers -------------------------------- */

function getFileRange(buf: Buffer, offset: number, size: number): Buffer {
  const lo = Math.max(0, offset);
  const hi = Math.min(buf.length, offset + size);
  if (hi <= lo) return Buffer.alloc(0);
  return buf.subarray(lo, hi);
}
