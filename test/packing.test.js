const { test } = require('node:test');
const assert = require('node:assert');
const { p32, p64, u32, u64, p32All, p64All, ljust, rjust } = require('..');

test('p32/u32 little-endian roundtrip defaults', () => {
  assert.deepEqual(p32(0x41424344), Buffer.from('44434241', 'hex'));
  assert.equal(u32(Buffer.from('44434241', 'hex')), 0x41424344);
});

test('p32/u32 big-endian', () => {
  assert.deepEqual(p32(0x41424344, 'be'), Buffer.from('41424344', 'hex'));
  assert.equal(u32(Buffer.from('41424344', 'hex'), 'be'), 0x41424344);
});

test('p32 accepts bigint and wraps negative/overflow', () => {
  assert.deepEqual(p32(0x41424344n), Buffer.from('44434241', 'hex'));
  assert.deepEqual(p32(-1), Buffer.from('ffffffff', 'hex'));
  assert.deepEqual(p32(0x123456789n), Buffer.from('89674523', 'hex'));
});

test('p64/u64 bigint roundtrip and wrapping', () => {
  const v = 0x1122334455667788n;
  assert.deepEqual(p64(v), Buffer.from('8877665544332211', 'hex'));
  assert.equal(u64(p64(v)), v);
  assert.equal(u64(p64(v, 'be'), 'be'), v);
  assert.deepEqual(p64(v, 'be'), Buffer.from('1122334455667788', 'hex'));
  assert.deepEqual(p64(-1n), Buffer.from('ffffffffffffffff', 'hex'));
  assert.deepEqual(p64(0x10000000000000001n), Buffer.from('0100000000000000', 'hex'));
});

test('u64 stays lossless above 2^53', () => {
  const v = 0xfffffffffffff00dn;
  assert.equal(u64(p64(v)), v);
});

test('p32All / p64All', () => {
  assert.deepEqual(p32All([1, 2]), Buffer.from('01000000' + '02000000', 'hex'));
  assert.deepEqual(p64All([0x88n, 0x77n]), Buffer.from('8800000000000000' + '7700000000000000', 'hex'));
});

test('ljust/rjust pad to target length', () => {
  const six = Buffer.from('deadbeefcafe', 'hex');
  assert.deepEqual(ljust(six, 8), Buffer.from('deadbeefcafe0000', 'hex'));
  assert.deepEqual(rjust(six, 8), Buffer.from('0000deadbeefcafe', 'hex'));
  assert.deepEqual(ljust(six, 8, 0x41), Buffer.from('deadbeefcafe4141', 'hex'));
});

test('ljust/rjust support fill patterns and reject empty fill buffer', () => {
  const b = Buffer.from('ab', 'hex');
  assert.deepEqual(ljust(b, 5, Buffer.from('cd', 'hex')), Buffer.from('abcdcdcdcd', 'hex'));
  assert.deepEqual(rjust(b, 5, Buffer.from('cd', 'hex')), Buffer.from('cdcdcdcdab', 'hex'));
  assert.throws(() => ljust(b, 5, Buffer.alloc(0)), /fill buffer must not be empty/);
  assert.throws(() => rjust(b, 5, Buffer.alloc(0)), /fill buffer must not be empty/);
});

test('ljust/rjust are no-ops when already long enough', () => {
  const b = Buffer.from('aabbccddeeff0011', 'hex');
  assert.deepEqual(ljust(b, 8), b);
  assert.deepEqual(rjust(b, 4), b);
});

test('ljust + u64 pads little-endian values', () => {
  const six = Buffer.from('deadbeefcafe', 'hex');
  assert.equal(u64(ljust(six, 8)), 0x0000fecaefbeadden);
});
