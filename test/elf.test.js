const { test } = require('node:test');
const assert = require('node:assert');
const { Elf, BinReader, readCString } = require('..');
const { getVuln64, getVuln64Stripped, getVuln32 } = require('./helpers');

test('Elf parses a real x86_64 PIE: header', (t) => {
  const vuln = getVuln64();
  if (!vuln) return t.skip('gcc not available');
  const e = Elf.fromFile(vuln);
  assert.equal(e.header.class, 64);
  assert.equal(e.header.endian, 'le');
  assert.equal(e.header.type, 3); // ET_DYN (PIE)
  assert.equal(e.header.machine, 62); // EM_X86_64
  assert.ok(e.header.entry > 0n);
});

test('Elf: sections resolved by name', () => {
  const e = Elf.fromFile('/usr/bin/ls');
  const expected = ['.text', '.rodata', '.dynsym', '.dynstr', '.rela.dyn'];
  for (const name of expected) {
    assert.ok(e.sections.has(name), `missing section ${name}`);
  }
  const text = e.getSection('.text');
  assert.ok(text && text.size > 0, '.text has size');
});

test('Elf: symbols include main with valid bind, type, and shndx', (t) => {
  const vuln = getVuln64();
  if (!vuln) return t.skip('gcc not available');
  const e = Elf.fromFile(vuln);
  const mainAddr = e.symbols.get('main');
  assert.ok(mainAddr !== undefined, 'main symbol exists');
  assert.ok(mainAddr > 0n);

  const symtab = e.symbolTables.get('.symtab');
  assert.ok(symtab, '.symtab parsed');
  const mainSym = symtab.find((s) => s.name === 'main');
  assert.ok(mainSym, 'main found in .symtab');
  assert.equal(mainSym.bind, 1, 'STB_GLOBAL = 1');
  assert.equal(mainSym.type, 2, 'STT_FUNC = 2');
  assert.ok(mainSym.shndx > 0, 'main has a real section index');

  // Undefined imported symbols (shndx === 0) should not pollute elf.symbols
  const dyn = e.symbolTables.get('.dynsym');
  const undefPrintf = dyn && dyn.find((s) => s.name === 'printf' && s.shndx === 0);
  if (undefPrintf) {
    assert.equal(e.symbols.has('printf'), false, 'undefined symbol omitted from elf.symbols');
  }
});

test('Elf: GOT has JUMP_SLOT entries', (t) => {
  const vuln = getVuln64();
  if (!vuln) return t.skip('gcc not available');
  const e = Elf.fromFile(vuln);
  assert.ok(e.got.has('printf'), "got['printf']");
  assert.ok(e.got.has('fgets'), "got['fgets']");
  const gotP = e.got.get('printf');
  assert.ok(gotP > 0n);
  const gotSec = e.sections.get('.got');
  const gotPltSec = e.sections.get('.got.plt');
  const lo = gotSec?.addr ?? 0n;
  const hi = (gotPltSec?.addr ?? 0n) + BigInt(gotPltSec?.size ?? 0);
  assert.ok((gotP >= lo && gotP <= hi) || gotP >= (gotSec?.addr ?? hi));

  const dyn = e.symbolTables.get('.dynsym');
  assert.ok(dyn && dyn.some((s) => s.name === 'printf'));
});

test('Elf: PLT best-effort stub addresses are PLT-range', (t) => {
  const vuln = getVuln64();
  if (!vuln) return t.skip('gcc not available');
  const e = Elf.fromFile(vuln);
  const plt = e.plt.get('printf');
  assert.ok(plt !== undefined && plt > 0n);
  const pltSec = e.sections.get('.plt.sec') ?? e.sections.get('.plt');
  const end = pltSec.addr + BigInt(pltSec.size);
  assert.ok(plt >= pltSec.addr && plt < end, 'printf PLT stub inside PLT extent');
});

test('Elf: parsed symbols for libc puts', () => {
  const e = Elf.fromFile('/usr/lib/libc.so.6');
  const puts = e.symbols.get('puts');
  assert.ok(puts !== undefined && puts > 0n, 'libc exports puts');
});

test('Elf32 parse (gcc -m32): header + symtab + got + plt', (t) => {
  const vuln32 = getVuln32();
  if (!vuln32) return t.skip('gcc -m32 not available');
  const e = Elf.fromFile(vuln32);
  assert.equal(e.header.class, 32);
  assert.equal(e.header.machine, 3); // EM_386
  assert.ok(e.symbols.has('main'));

  const mainSym = e.symbolTables.get('.symtab').find((s) => s.name === 'main');
  assert.equal(mainSym.bind, 1, 'STB_GLOBAL = 1');
  assert.equal(mainSym.type, 2, 'STT_FUNC = 2');
  assert.ok(mainSym.shndx > 0, 'main has a real section index');

  assert.ok(e.relocations.get('.rel.plt').length > 0, 'raw .rel.plt relocations parsed');
  assert.ok(e.got.has('printf'), "got['printf'] found via .rel.plt");
  const g = e.got.get('printf');
  assert.ok(g > 0n);
});

test('Elf rejects non-ELF and truncated input', () => {
  assert.throws(() => new Elf(Buffer.alloc(4)), /shorter than 16 bytes/i);

  const notElf = Buffer.from('definitely not an elf file, just text');
  assert.throws(() => new Elf(notElf), /not an ELF/i);

  // Bad class
  const badClass = Buffer.alloc(64);
  badClass.writeUInt32BE(0x7f454c46, 0);
  badClass.writeUInt8(9, 4);
  badClass.writeUInt8(1, 5);
  assert.throws(() => new Elf(badClass), /unknown ELF class/i);

  // Bad endianness
  const badEndian = Buffer.alloc(64);
  badEndian.writeUInt32BE(0x7f454c46, 0);
  badEndian.writeUInt8(2, 4);
  badEndian.writeUInt8(9, 5);
  assert.throws(() => new Elf(badEndian), /unknown ELF endianness/i);

  // Valid magic + ELF64 LE, but truncated header
  const trunc = Buffer.alloc(24);
  trunc.writeUInt32BE(0x7f454c46, 0);
  trunc.writeUInt8(2, 4);
  trunc.writeUInt8(1, 5);
  assert.throws(() => new Elf(trunc), /truncated ELF/i);

  // Valid ELF64 header with truncated section table
  const truncSh = Buffer.alloc(64);
  truncSh.writeUInt32BE(0x7f454c46, 0);
  truncSh.writeUInt8(2, 4);
  truncSh.writeUInt8(1, 5);
  truncSh.writeBigUInt64LE(64n, 40); // e_shoff = 64
  truncSh.writeUInt16LE(64, 58);     // e_shentsize = 64
  truncSh.writeUInt16LE(2, 60);      // e_shnum = 2 (needs 192 bytes)
  assert.throws(() => new Elf(truncSh), /truncated ELF section header table/i);

  // Minimal valid ELF64 with no sections (shoff === 0)
  const noSec = Buffer.alloc(64);
  noSec.writeUInt32BE(0x7f454c46, 0);
  noSec.writeUInt8(2, 4);
  noSec.writeUInt8(1, 5);
  const minimal = new Elf(noSec);
  assert.equal(minimal.sections.size, 0);
  assert.equal(minimal.sectionBytes('.text'), undefined);
});

test('Elf.sectionBytes returns raw section bytes and undefined for missing section', (t) => {
  const vuln = getVuln64();
  if (!vuln) return t.skip('gcc not available');
  const e = Elf.fromFile(vuln);
  const rodata = e.sectionBytes('.rodata');
  assert.ok(Buffer.isBuffer(rodata) && rodata.length > 0);
  assert.ok(rodata.includes(Buffer.from('got:')));
  assert.equal(e.sectionBytes('.no_such_section'), undefined);
});

test('BinReader supports LE/BE reads, bounds checking, and C strings', () => {
  const buf = Buffer.alloc(32);
  buf.writeUInt8(0x7f, 0);
  buf.writeUInt16BE(0x1234, 1);
  buf.writeUInt32BE(0xdeadbeef, 3);
  buf.writeBigUInt64BE(0x0102030405060708n, 7);
  buf.writeBigInt64BE(-42n, 15);
  Buffer.from('abc\0rest').copy(buf, 23);

  const be = new BinReader(buf, 'be');
  assert.equal(be.length, 32);
  assert.equal(be.position, 0);
  assert.equal(be.readU8(), 0x7f);
  assert.equal(be.readU16(), 0x1234);
  assert.equal(be.readU32(), 0xdeadbeef);
  assert.equal(be.readU64(), 0x0102030405060708n);
  assert.equal(be.readI64(), -42n);
  assert.equal(be.position, 23);
  assert.equal(be.readCString(23), 'abc');
  assert.equal(be.readCString(999), '');
  assert.equal(readCString(buf, -1), '');
  assert.deepEqual(be.readBytes(4), Buffer.from('abc\0'));
  assert.throws(() => be.readBytes(100), /exceeds buffer/);

  const leBuf = Buffer.alloc(8);
  leBuf.writeBigInt64LE(-100n, 0);
  const le = new BinReader(leBuf, 'le');
  assert.equal(le.readI64(), -100n);
});

test('Elf falls back to .dynsym on stripped binaries', (t) => {
  const stripped = getVuln64Stripped();
  if (!stripped) return t.skip('gcc not available');
  const e = Elf.fromFile(stripped);
  assert.equal(e.sections.has('.symtab'), false, 'stripped binary has no .symtab');
  assert.ok(e.symbolTables.has('.dynsym'), 'stripped binary still has .dynsym');
  assert.ok(e.got.has('printf'), 'GOT still resolved on stripped binary');
});

test('Elf parses synthetic Big-Endian ELF64 and ELF32 binaries', () => {
  // ---- Synthetic Big-Endian ELF64 ----
  // Layout:
  //   0x000: Ehdr (64)
  //   0x040: .shstrtab (48): "\0.shstrtab\0.dynstr\0.dynsym\0.rela.plt\0"
  //   0x070: .dynstr   (16): "\0puts\0"
  //   0x080: .dynsym   (48): 2 entries (null + puts)
  //   0x0b0: .rela.plt (24): 1 R_X86_64_JUMP_SLOT entry for symIdx=1
  //   0x0c8: 5 Shdrs (5 * 64 = 320)
  const be64 = Buffer.alloc(0x0c8 + 5 * 64);
  be64.writeUInt32BE(0x7f454c46, 0);
  be64.writeUInt8(2, 4); // ELFCLASS64
  be64.writeUInt8(2, 5); // ELFDATA2MSB (big-endian)
  be64.writeUInt16BE(2, 16); // ET_EXEC
  be64.writeUInt16BE(62, 18); // EM_X86_64
  be64.writeUInt32BE(1, 20);
  be64.writeBigUInt64BE(0x401000n, 24); // e_entry
  be64.writeBigUInt64BE(0x0c8n, 40); // e_shoff
  be64.writeUInt16BE(64, 52); // e_ehsize
  be64.writeUInt16BE(64, 58); // e_shentsize
  be64.writeUInt16BE(5, 60); // e_shnum
  be64.writeUInt16BE(1, 62); // e_shstrndx = 1

  const shstr = Buffer.from('\0.shstrtab\0.dynstr\0.dynsym\0.rela.plt\0');
  shstr.copy(be64, 0x040);
  const dynstr = Buffer.from('\0puts\0');
  dynstr.copy(be64, 0x070);

  // .dynsym entry 1: name=1 ("puts"), info=(STB_GLOBAL<<4)|STT_FUNC = 0x12, shndx=2, value=0x401234
  const sym1 = 0x080 + 24;
  be64.writeUInt32BE(1, sym1);
  be64.writeUInt8(0x12, sym1 + 4);
  be64.writeUInt16BE(2, sym1 + 6);
  be64.writeBigUInt64BE(0x401234n, sym1 + 8);
  be64.writeBigUInt64BE(0x20n, sym1 + 16);

  // .rela.plt entry 0: offset=0x404018, info=(1<<32)|7
  be64.writeBigUInt64BE(0x404018n, 0x0b0);
  be64.writeBigUInt64BE((1n << 32n) | 7n, 0x0b8);

  const writeSh64 = (idx, nameIdx, type, off, size, link) => {
    const base = 0x0c8 + idx * 64;
    be64.writeUInt32BE(nameIdx, base);
    be64.writeUInt32BE(type, base + 4);
    be64.writeBigUInt64BE(BigInt(off), base + 24);
    be64.writeBigUInt64BE(BigInt(size), base + 32);
    be64.writeUInt32BE(link, base + 40);
  };
  writeSh64(1, 1, 3, 0x040, shstr.length, 0);    // .shstrtab
  writeSh64(2, 11, 3, 0x070, dynstr.length, 0);  // .dynstr
  writeSh64(3, 19, 11, 0x080, 48, 2);            // .dynsym -> link .dynstr (2)
  writeSh64(4, 27, 4, 0x0b0, 24, 3);             // .rela.plt

  const e64 = new Elf(be64);
  assert.equal(e64.header.endian, 'be');
  assert.equal(e64.header.entry, 0x401000n);
  assert.equal(e64.symbols.get('puts'), 0x401234n);
  assert.equal(e64.got.get('puts'), 0x404018n);

  // ---- Synthetic Big-Endian ELF32 ----
  //   0x000: Ehdr (52)
  //   0x040: .shstrtab
  //   0x070: .dynstr
  //   0x080: .dynsym (32 = 2 * 16)
  //   0x0a0: .rel.plt (8)
  //   0x0b0: 5 Shdrs (5 * 40 = 200)
  const be32 = Buffer.alloc(0x0b0 + 5 * 40);
  be32.writeUInt32BE(0x7f454c46, 0);
  be32.writeUInt8(1, 4); // ELFCLASS32
  be32.writeUInt8(2, 5); // ELFDATA2MSB (big-endian)
  be32.writeUInt16BE(2, 16); // ET_EXEC
  be32.writeUInt16BE(3, 18); // EM_386
  be32.writeUInt32BE(1, 20);
  be32.writeUInt32BE(0x08048000, 24); // e_entry
  be32.writeUInt32BE(0x0b0, 32); // e_shoff
  be32.writeUInt16BE(52, 40); // e_ehsize
  be32.writeUInt16BE(40, 46); // e_shentsize
  be32.writeUInt16BE(5, 48); // e_shnum
  be32.writeUInt16BE(1, 50); // e_shstrndx = 1

  const shstr32 = Buffer.from('\0.shstrtab\0.dynstr\0.dynsym\0.rel.plt\0');
  shstr32.copy(be32, 0x040);
  dynstr.copy(be32, 0x070);

  const sym32 = 0x080 + 16;
  be32.writeUInt32BE(1, sym32);
  be32.writeUInt32BE(0x08048400, sym32 + 4);
  be32.writeUInt32BE(0x10, sym32 + 8);
  be32.writeUInt8(0x12, sym32 + 12);
  be32.writeUInt16BE(2, sym32 + 14);

  be32.writeUInt32BE(0x0804a00c, 0x0a0);
  be32.writeUInt32BE((1 << 8) | 7, 0x0a4);

  const writeSh32 = (idx, nameIdx, type, off, size, link) => {
    const base = 0x0b0 + idx * 40;
    be32.writeUInt32BE(nameIdx, base);
    be32.writeUInt32BE(type, base + 4);
    be32.writeUInt32BE(off, base + 16);
    be32.writeUInt32BE(size, base + 20);
    be32.writeUInt32BE(link, base + 24);
  };
  writeSh32(1, 1, 3, 0x040, shstr32.length, 0);
  writeSh32(2, 11, 3, 0x070, dynstr.length, 0);
  writeSh32(3, 19, 11, 0x080, 32, 2);
  writeSh32(4, 27, 9, 0x0a0, 8, 3);

  const e32 = new Elf(be32);
  assert.equal(e32.header.class, 32);
  assert.equal(e32.header.endian, 'be');
  assert.equal(e32.header.entry, 0x08048000n);
  assert.equal(e32.symbols.get('puts'), 0x08048400n);
  assert.equal(e32.got.get('puts'), 0x0804a00cn);
});
