/** Normalized ELF structures shared by ELF32 and ELF64 parsers. */

export interface ElfHeader {
  class: 32 | 64;
  endian: 'le' | 'be';
  /** ET_EXEC=2, ET_DYN=3, ET_REL=1, ... */
  type: number;
  /** EM_386=3, EM_X86_64=62, ... */
  machine: number;
  version: number;
  /** Normalized to bigint even for 32-bit binaries. */
  entry: bigint;
  phoff: bigint;
  shoff: bigint;
  flags: number;
  ehsize: number;
  phentsize: number;
  phnum: number;
  shentsize: number;
  shnum: number;
  shstrndx: number;
}

export interface SectionHeader {
  name: string;
  nameIdx: number;
  /** SHT_ type code */
  type: number;
  flags: bigint;
  addr: bigint;
  offset: number;
  size: number;
  /** Numeric index into the section header table (used for symtab→strtab links). */
  link: number;
  info: number;
  addralign: number;
  entsize: number;
}

export interface Symbol {
  name: string;
  /** absolute address, bigint even for 32-bit */
  value: bigint;
  size: bigint;
  /** STB_ binding (info >> 4) */
  bind: number;
  /** STT_ type (info & 0xf) */
  type: number;
  shndx: number;
}

/** Relocation entry, normalized. */
export interface Reloc {
  /** virtual address of the slot the loader patches (e.g. a GOT slot) */
  offset: bigint;
  /** reloc type (R_X86_64_* / R_386_*) */
  type: number;
  /** index into the associated symbol table */
  symIdx: number;
}

export interface ParsedElf {
  header: ElfHeader;
  /** section headers in index order */
  sections: SectionHeader[];
  /** parsed symbol tables alongside their owning section name */
  symbolTables: Map<string, Symbol[]>;
  /** parsed relocation sections keyed by section name (.rela.plt, .rel.plt, ...) */
  relocations: Map<string, Reloc[]>;
}
