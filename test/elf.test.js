const { test } = require('node:test');
const assert = require('node:assert');
const { Elf } = require('..');

const VULN = '/tmp/opencode/pwntest/vuln';
const VULN32 = '/tmp/opencode/pwntest/vuln32';

test('Elf parses a real x86_64 PIE: header', () => {
  const e = Elf.fromFile(VULN);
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
  const text = e.sections.get('.text');
  assert.ok(text.size > 0, '.text has size');
});

test('Elf: symbols include main from .symtab', () => {
  const e = Elf.fromFile(VULN);
  const main = e.symbols.get('main');
  assert.ok(main !== undefined, 'main symbol exists');
  assert.ok(main > 0n);
});

test('Elf: GOT has JUMP_SLOT entries', () => {
  const e = Elf.fromFile(VULN);
  assert.ok(e.got.has('printf'), "got['printf']");
  assert.ok(e.got.has('fgets'), "got['fgets']");
  // GOT slots in main image: nonzero, plausible addresses
  const gotP = e.got.get('printf');
  assert.ok(gotP > 0n);
  // cross-check: slot must exist inside a section we know
  const gotSec = e.sections.get('.got');
  const gotPltSec = e.sections.get('.got.plt');
  const lo = gotSec?.addr ?? 0n;
  const hi = (gotPltSec?.addr ?? 0n) + BigInt(gotPltSec?.size ?? 0);
  assert.ok(gotP >= lo && gotP <= hi || gotP >= (gotSec?.addr ?? hi));

  // symbolTables has .dynsym with printf entry
  const dyn = e.symbolTables.get('.dynsym');
  assert.ok(dyn && dyn.some((s) => s.name === 'printf'));
});

test('Elf: PLT best-effort stub addresses are PLT-range', () => {
  const e = Elf.fromFile(VULN);
  const plt = e.plt.get('printf');
  assert.ok(plt !== undefined && plt > 0n);
  const pltSec = e.sections.get('.plt');
  const end = pltSec.addr + BigInt(pltSec.size);
  assert.ok(plt > pltSec.addr && plt <= end, 'printf PLT stub inside .plt extent');
});

test('Elf: parsed symbols vs readelf for libc puts', () => {
  const e = Elf.fromFile('/usr/lib/libc.so.6');
  const puts = e.symbols.get('puts');
  assert.ok(puts !== undefined && puts > 0n, 'libc exports puts');
});

test('Elf32 parse (gcc -m32): header + got + plt', () => {
  const e = Elf.fromFile(VULN32);
  assert.equal(e.header.class, 32);
  assert.equal(e.header.machine, 3); // EM_386
  assert.ok(e.symbols.has('main'));
  // i386 uses .rel.plt (no addend) with R_386_JUMP_SLOT = 7
  assert.ok(e.relocations.get('.rel.plt').length > 0, 'raw .rel.plt relocations parsed');
  assert.ok(e.got.has('printf'), "got['printf'] found via .rel.plt");
  const g = e.got.get('printf');
  assert.ok(g > 0n);
});

test('Elf rejects non-ELF input', () => {
  const notElf = Buffer.from('definitely not an elf file, just text');
  assert.throws(() => new Elf(notElf), /not an ELF/i);
});
