const { test } = require('node:test');
const assert = require('node:assert');
const { ByteAccumulator, Tube, TimeoutError, EOFError, process, remote } = require('..');

/** Test tube whose feed is manually driven. */
class TestTube extends Tube {
  send() {}
  _closeTransport() {}
  feed(data) {
    this.feedData(Buffer.from(data, 'latin1'));
  }
  end(err) {
    this.feedEOF(err);
  }
}

test('ByteAccumulator: take/indexOf/drain', () => {
  const acc = new ByteAccumulator();
  acc.append(Buffer.from('hello '));
  acc.append(Buffer.from('world'));
  assert.equal(acc.size, 11);
  assert.deepEqual(acc.take(5), Buffer.from('hello'));
  assert.equal(acc.indexOf(Buffer.from('w')), 6);
  assert.deepEqual(acc.drain(), Buffer.from(' world'));
  assert.equal(acc.size, 0);
});

test('ByteAccumulator: delimiter spanning chunk boundary', () => {
  const acc = new ByteAccumulator();
  acc.append(Buffer.from('ab'));
  acc.append(Buffer.from('cd\nnext'));
  const delim = Buffer.from('d\n');
  assert.notEqual(acc.indexOf(delim), -1);
  const got = acc.takeThrough(delim);
  assert.equal(got !== null, true);
  assert.deepEqual(got, Buffer.from('abcd\n'));
  assert.deepEqual(acc.drain(), Buffer.from('next'));
});

test('ByteAccumulator: compaction does not lose data', () => {
  const acc = new ByteAccumulator();
  const delim = Buffer.from('|');
  for (let i = 0; i < 30000; i++) {
    acc.append(Buffer.from('chunky'));
    const out = acc.takeThrough(delim);
    if (out !== null) {
      assert.deepEqual(out, Buffer.from('chunky|'));
    }
  }
  // feed it > 64KB with no takes, force compaction via take
  for (let i = 0; i < 20000; i++) acc.append(Buffer.from('0123456789'));
  assert.equal(acc.size, 380000);
  assert.deepEqual(acc.take(3), Buffer.from('chu'));
  assert.equal(acc.size, 379997);
});

test('recv resolves with available bytes immediately', async () => {
  const t = new TestTube();
  t.feed('abc');
  assert.deepEqual(await t.recv(2), Buffer.from('ab'));
  assert.deepEqual(await t.recv(10), Buffer.from('c'));
});

test('recvuntil waits for data across feeds', async () => {
  const t = new TestTube();
  const p = t.recvuntil('END');
  t.feed('half...');
  t.feed('dataEND-rest');
  assert.deepEqual(await p, Buffer.from('half...dataEND'));
  assert.deepEqual(await t.recv(10), Buffer.from('-rest'));
});

test('recvline is recvuntil(\\n)', async () => {
  const t = new TestTube();
  const p = t.recvline();
  t.feed('first line\nsecond line\n');
  assert.deepEqual(await p, Buffer.from('first line\n'));
  assert.deepEqual(await t.recvline(), Buffer.from('second line\n'));
});

test('recv timeout returns short/empty buffer', async () => {
  const t = new TestTube();
  const start = Date.now();
  const b = await t.recv(10, 0.2);
  assert.equal(b.length, 0);
  assert.ok(Date.now() - start < 1000);
  t.feed('late');
  assert.deepEqual(await t.recv(4, 0.2), Buffer.from('late'));
});

test('recvuntil timeout rejects with TimeoutError', async () => {
  const t = new TestTube();
  await assert.rejects(t.recvuntil('X', 0.15), TimeoutError);
});

test('EOF resolves pending recv, rejects recvuntil', async () => {
  const t = new TestTube();
  const p1 = t.recv(10);
  const p2 = t.recvuntil('NEVER');
  t.end();
  await assert.rejects(p2, EOFError);
  assert.deepEqual(await p1, Buffer.alloc(0));
});

test('die/EOF before delim with buffered data still finds the delim', async () => {
  const t = new TestTube();
  t.feed('has\n');
  t.end();
  assert.deepEqual(await t.recvline(), Buffer.from('has\n'));
});

test('close() rejects all pending waits', async () => {
  const t = new TestTube();
  const p = t.recvline();
  t.close();
  await assert.rejects(p, Error, /closed/i);
});

/* ----- process tube ----- */

test('process tube: basic send/recv against /bin/cat', async () => {
  const io = process('/bin/cat');
  io.send('hello\n');
  assert.deepEqual(await io.recvline(), Buffer.from('hello\n'));
  io.send('again\n');
  assert.deepEqual(await io.recvline(), Buffer.from('again\n'));
  io.close();
});

test('process tube: pid exposure + wait() after kill', async () => {
  const io = process('/bin/sleep', ['10']);
  assert.equal(typeof io.pid, 'number');
  assert.ok(io.pid > 0);
  const before = Number(Date.now());
  io.kill();
  const code = await io.wait();
  assert.equal(code, null); // signaled
  assert.ok(Number(Date.now()) - before < 5000);
});

test('process tube: stderr discarded by default', async () => {
  const io = process('/bin/sh', ['-c', 'echo out1; echo err1 1>&2; echo out2']);
  assert.deepEqual(await io.recvline(), Buffer.from('out1\n'));
  assert.deepEqual(await io.recvline(), Buffer.from('out2\n'));
  io.close();
});

test('process tube: stderr merged on request', async () => {
  const io = process('/bin/sh', ['-c', 'echo out1; echo err1 1>&2; echo out2'], { stderr: 'merge' });
  try {
    // Drain everything (shell writes stderr after stdout, so wait for exit first).
    await io.wait();
    let all = Buffer.alloc(0);
    for (;;) {
      const chunk = await io.recv(65536, 0.2);
      if (chunk.length === 0) break;
      all = Buffer.concat([all, chunk]);
    }
    const out = all.toString();
    assert.ok(out.includes('out1'), 'stdout present');
    assert.ok(out.includes('err1'), 'stderr merged in');
    assert.ok(out.includes('out2'), 'fully drained');
  } finally {
    io.close();
  }
});

/* ----- remote tube (echo server) ----- */

const net = require('net');

test('remote tube against a line echo server', async () => {
  const server = net.createServer((sock) => {
    sock.on('data', (b) => sock.write(Buffer.concat([b, Buffer.from('echoed\n')])));
  });
  const socks = new Set();
  server.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const io = await remote('127.0.0.1', port);
    io.send('ping');
    assert.deepEqual(await io.recvline(), Buffer.from('pingechoed\n'));

    // second connection
    const io2 = await remote('127.0.0.1', port);
    io2.send('q');
    assert.deepEqual(await io2.recvline(), Buffer.from('qechoed\n'));
    io2.close();
    io.close();
  } finally {
    for (const s of socks) s.destroy();
    await new Promise((r) => server.close(r));
  }
});

test('remote tube connects and EOFs cleanly when server closes', async () => {
  const server = net.createServer((sock) => {
    sock.end(Buffer.from('bye\n'));
  });
  const socks = new Set();
  server.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const io = await remote('127.0.0.1', port);
    assert.deepEqual(await io.recvline(), Buffer.from('bye\n'));
    // next recv returns empty buffer at EOF
    assert.deepEqual(await io.recv(10), Buffer.alloc(0));
    io.close();
  } finally {
    for (const s of socks) s.destroy();
    await new Promise((r) => server.close(r));
  }
});
