const { test } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { ByteAccumulator, Tube, TimeoutError, EOFError, process: spawnProc, remote } = require('..');

/** Test tube whose feed is manually driven (no real fd, so async mode). */
class TestTube extends Tube {
  constructor() {
    super({ async: true });
  }
  send() {}
  _closeTransport() {}
  feed(data) {
    this.feedData(Buffer.from(data, 'latin1'));
  }
  end(err) {
    this.feedEOF(err);
  }
}

test('ByteAccumulator: take/indexOf/drain uses relative offsets', () => {
  const acc = new ByteAccumulator();
  acc.append(Buffer.from('hello '));
  acc.append(Buffer.from('world'));
  assert.equal(acc.size, 11);
  assert.deepEqual(acc.take(5), Buffer.from('hello'));
  // Unread window is ' world', so 'w' is at relative offset 1 (not 6)
  assert.equal(acc.indexOf(Buffer.from('w')), 1);
  assert.deepEqual(acc.drain(), Buffer.from(' world'));
  assert.equal(acc.size, 0);
});

test('ByteAccumulator: delimiter spanning chunk boundary', () => {
  const acc = new ByteAccumulator();
  acc.append(Buffer.from('ab'));
  acc.append(Buffer.from('cd\nnext'));
  const delim = Buffer.from('d\n');
  assert.equal(acc.indexOf(delim), 3);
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
  for (let i = 0; i < 20000; i++) acc.append(Buffer.from('0123456789'));
  assert.equal(acc.size, 380000);
  assert.deepEqual(acc.take(3), Buffer.from('chu'));
  assert.equal(acc.size, 379997);
});

test('recv resolves with available bytes immediately and handles n <= 0', async () => {
  const t = new TestTube();
  assert.deepEqual(await t.recv(0), Buffer.alloc(0));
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

test('recvuntil timeout rejects with TimeoutError without losing buffered bytes', async () => {
  const t = new TestTube();
  t.feed('partial');
  await assert.rejects(t.recvuntil('X', 0.1), TimeoutError);
  assert.deepEqual(await t.recv(16), Buffer.from('partial'));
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
  await assert.rejects(p, Error, /EOF/i);
});

test('interactive() stops pumpOutput after SIGINT and forwards raw bytes', async () => {
  const t = new TestTube();
  const written = [];
  const realWrite = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    if (Buffer.isBuffer(chunk) && chunk.equals(Buffer.from('banner\n'))) {
      written.push(Buffer.from(chunk));
      return true;
    }
    if (typeof chunk === 'string' && chunk.includes('banner')) {
      written.push(Buffer.from(chunk));
      return true;
    }
    return realWrite.call(process.stdout, chunk, ...rest);
  };
  try {
    const done = t.interactive();
    t.feed('banner\n');
    await new Promise((r) => setTimeout(r, 30));
    process.emit('SIGINT');
    await done;

    // Output should be exact bytes, with no injected prompt
    const out = Buffer.concat(written);
    assert.deepEqual(out, Buffer.from('banner\n'));

    // After interactive() exits, subsequent data must remain in the tube (not stolen)
    t.feed('after-interactive\n');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(await t.recvline(), Buffer.from('after-interactive\n'));
  } finally {
    process.stdout.write = realWrite;
    t.close();
  }
});

/* ----- process tube ----- */

test('process tube: basic send/recv against /bin/cat', async () => {
  const io = spawnProc('/bin/cat');
  io.send('hello\n');
  assert.deepEqual(await io.recvline(), Buffer.from('hello\n'));
  io.send('again\n');
  assert.deepEqual(await io.recvline(), Buffer.from('again\n'));
  io.close();
});

test('process tube: pid exposure + wait() after kill', async () => {
  const io = spawnProc('/bin/sleep', ['10']);
  assert.equal(typeof io.pid, 'number');
  assert.ok(io.pid > 0);
  const before = Number(Date.now());
  io.kill();
  const code = await io.wait();
  assert.equal(code, null); // signaled
  assert.ok(Number(Date.now()) - before < 5000);
});

test('process tube: stderr discarded by default', async () => {
  const io = spawnProc('/bin/sh', ['-c', 'echo out1; echo err1 1>&2; echo out2']);
  assert.deepEqual(await io.recvline(), Buffer.from('out1\n'));
  assert.deepEqual(await io.recvline(), Buffer.from('out2\n'));
  io.close();
});

test('process tube: stderr merged in sync mode without awaiting wait()', () => {
  const io = spawnProc('/bin/sh', ['-c', 'echo out1; echo err1 1>&2; echo out2'], { stderr: 'merge' });
  try {
    let all = Buffer.alloc(0);
    for (;;) {
      const chunk = io.recv(65536, 1.0);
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

/* ----- synchronous mode (default) ----- */

test('sync: recvuntil blocks until the delimiter arrives', () => {
  const io = spawnProc('/bin/sh', ['-c', 'sleep 0.3; echo hello-sync']);
  const t0 = Date.now();
  assert.deepEqual(io.recvline(), Buffer.from('hello-sync\n'));
  assert.ok(Date.now() - t0 >= 250, 'blocked for the sleep duration');
  io.close();
});

test('sync: send/recvline roundtrip against /bin/cat', () => {
  const io = spawnProc('/bin/cat');
  io.send('hello\n');
  assert.deepEqual(io.recvline(), Buffer.from('hello\n'));
  io.send('again\n');
  assert.deepEqual(io.recvline(), Buffer.from('again\n'));
  io.close();
});

test('sync: recv timeout returns drained buffer without throwing', () => {
  const io = spawnProc('/bin/cat');
  const t0 = Date.now();
  assert.equal(io.recv(10, 0.3).length, 0);
  assert.ok(Date.now() - t0 >= 250, 'waited out the timeout');
  io.close();
});

test('sync: recvuntil timeout throws TimeoutError', () => {
  const io = spawnProc('/bin/cat');
  assert.throws(() => io.recvuntil('X', 0.25), TimeoutError);
  io.close();
});

test('sync: EOF after delimiter flushes, then errors/empties like async', () => {
  const io = spawnProc('/bin/sh', ['-c', 'echo once']);
  assert.deepEqual(io.recvline(), Buffer.from('once\n'));
  assert.deepEqual(io.recv(10), Buffer.alloc(0)); // EOF: empty, no throw
  assert.throws(() => io.recvline(), EOFError);
  io.close();
});

test('sync: data after EOF-marker in same read still finds delimiter', () => {
  const io = spawnProc('/bin/sh', ['-c', 'printf "has\\n"']);
  assert.deepEqual(io.recvline(), Buffer.from('has\n'));
  io.close();
});

test('sync: partial chunk boundaries reassemble (cat echoes big blob)', () => {
  const io = spawnProc('/bin/cat');
  const blob = 'x'.repeat(200000) + 'END-marker';
  io.send(blob);
  assert.deepEqual(io.recvuntil('END-marker'), Buffer.from(blob));
  io.close();
});

test('sync: remote tube against an external line echo server', async () => {
  const nodeBin = require('node:process').execPath;
  const srv = spawnProc(nodeBin, [
    '-e',
    `const net=require('net');const srv=net.createServer((s)=>{s.on('data',(b)=>s.write(Buffer.concat([b,Buffer.from('sync-echoed\\n')])));});srv.listen(0,'127.0.0.1',()=>process.stdout.write(String(srv.address().port)+'\\n'))`,
  ]);
  const t0 = Date.now();
  let port = '';
  while (Date.now() - t0 < 3000) {
    const chunk = srv.recv(64, 0.2);
    if (chunk.length > 0) {
      port += chunk.toString();
      if (port.includes('\n')) break;
    }
  }
  port = port.trim();
  assert.ok(/^\d+$/.test(port), 'echo server reported a port');
  try {
    const io = await remote('127.0.0.1', Number(port));
    io.send('ping');
    assert.deepEqual(io.recvline(), Buffer.from('pingsync-echoed\n'));
    // Large sync send exercises bidirectional EAGAIN draining on TCP socket
    const big = 'A'.repeat(2_000_000) + 'END';
    io.send(big);
    const echoed = io.recvuntil('ENDsync-echoed\n');
    assert.ok(echoed.length >= big.length);
    io.close();
  } finally {
    srv.close();
  }
});

/* ----- async opt-in still available ----- */

test('async mode: recvuntil resolves/rejects like before', async () => {
  const io = spawnProc('/bin/cat', [], { async: true });
  const p = io.recvuntil('DONE');
  io.send('some DONE');
  assert.deepEqual(await p, Buffer.from('some DONE'));
  await assert.rejects(io.recvuntil('NEVER', 0.15), TimeoutError);
  io.close();
});

/* ----- remote tube (echo server) ----- */

test('remote tube against a line echo server', async () => {
  const server = net.createServer((sock) => {
    sock.on('data', (b) => sock.write(Buffer.concat([b, Buffer.from('echoed\n')])));
  });
  const socks = new Set();
  server.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const io = await remote('127.0.0.1', port, { async: true });
    io.send('ping');
    assert.deepEqual(await io.recvline(), Buffer.from('pingechoed\n'));

    const io2 = await remote('127.0.0.1', port, { async: true });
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
    const io = await remote('127.0.0.1', port, { async: true });
    assert.deepEqual(await io.recvline(), Buffer.from('bye\n'));
    assert.deepEqual(await io.recv(10), Buffer.alloc(0));
    io.close();
  } finally {
    for (const s of socks) s.destroy();
    await new Promise((r) => server.close(r));
  }
});

/* ----- additional edge cases & error paths ----- */

test('ByteAccumulator: compaction when consumed prefix >= 64KB and >= half capacity', () => {
  const acc = new ByteAccumulator();
  acc.append(Buffer.alloc(150000, 0x41));
  acc.append(Buffer.from('TAIL'));
  // cap is 262144 -> consuming 140000 makes start * 2 >= cap and triggers maybeCompact()
  assert.equal(acc.take(140000).length, 140000);
  assert.equal(acc.size, 10004);
  assert.equal(acc.indexOf(Buffer.from('TAIL')), 10000);
  assert.equal(acc.indexOf(Buffer.alloc(0)), 0);
});

test('Tube edge cases: empty delim, sync unsupported, failure propagation, _buffered', async () => {
  class SyncUnsupportedTube extends Tube {
    send() {}
    _closeTransport() {}
  }
  const st = new SyncUnsupportedTube();
  assert.equal(st.recv(0).length, 0);
  assert.throws(() => st.recvuntil(''), /empty delimiter/);
  assert.throws(() => st.recv(4), /does not support synchronous recv/);

  const at = new TestTube();
  await assert.rejects(at.recvuntil(''), /empty delimiter/);
  at.feed('abc');
  assert.equal(at._buffered, 3);
  const p = at.recvuntil('Z');
  at.end(new Error('boom'));
  await assert.rejects(p, /boom/);
  await assert.rejects(at.recv(4), /boom/);
  await assert.rejects(at.recvuntil('a'), /boom/);
});

test('interactive(): rejects concurrent call and handles cooked & raw stdin forwarding', async () => {
  const sent = [];
  class RecordingTube extends TestTube {
    send(data) {
      sent.push(Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'latin1'));
    }
  }
  const t = new RecordingTube();
  const realIsTTY = process.stdin.isTTY;
  const realSetRawMode = process.stdin.setRawMode;
  try {
    // Cooked mode: forwards lines and ends on stdin 'end'
    process.stdin.isTTY = false;
    const p1 = t.interactive();
    await assert.rejects(t.interactive(), /already in progress/);
    process.stdin.emit('data', Buffer.from('hello\n'));
    process.stdin.emit('end');
    await p1;
    assert.deepEqual(Buffer.concat(sent), Buffer.from('hello\n'));

    // Raw mode: forwards bytes up to Ctrl-D (0x04) and exits
    sent.length = 0;
    let rawModeCalls = [];
    process.stdin.isTTY = true;
    process.stdin.setRawMode = (v) => { rawModeCalls.push(v); };
    const p2 = t.interactive({ raw: true });
    process.stdin.emit('data', Buffer.from('ab'));
    process.stdin.emit('data', Buffer.from('c\x04ignored'));
    await p2;
    assert.deepEqual(Buffer.concat(sent), Buffer.from('abc'));
    assert.deepEqual(rawModeCalls, [true, false]);
  } finally {
    process.stdin.isTTY = realIsTTY;
    process.stdin.setRawMode = realSetRawMode;
    t.close();
  }
});

test('process tube: error on spawn failure, send after exit, wait() after exit', async () => {
  const bad = spawnProc('/nonexistent/pwnscript-no-such-binary', [], { async: true });
  await assert.rejects(bad.recv(4), /process failed/);
  bad.close();

  const short = spawnProc('/bin/true', [], { async: true });
  assert.equal(await short.wait(), 0);
  // Second wait() hits the already-exited fast path
  assert.equal(await short.wait(), 0);
  assert.throws(() => short.send('x'), /stdin is closed/);
  short.close();
});

test('remote tube: connection refused rejects and send after close throws', async () => {
  // Bind and immediately close a port to get a guaranteed-refused port
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  await assert.rejects(() => remote('127.0.0.1', deadPort), /ECONNREFUSED/);

  const srv = net.createServer((s) => s.on('data', (b) => s.write(b)));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const io = await remote('127.0.0.1', port, { async: true });
    io.close();
    assert.throws(() => io.send('x'), /socket is closed/);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('binary / high-byte / NUL payloads roundtrip cleanly over ProcessTube', () => {
  const io = spawnProc('/bin/cat');
  try {
    const payload = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0xde, 0xad, 0xbe, 0xef]);
    const delim = Buffer.from([0x00, 0xff, 0x7f]);
    io.send(Buffer.concat([payload, delim]));
    assert.deepEqual(io.recvuntil(delim), Buffer.concat([payload, delim]));

    // latin1 string preserves raw bytes 0x00..0xff without UTF-8 mangling
    const latin1 = '\x00\x80\xff\xfeEND';
    io.send(latin1);
    assert.deepEqual(io.recvuntil('END'), Buffer.from([0x00, 0x80, 0xff, 0xfe, 0x45, 0x4e, 0x44]));
  } finally {
    io.close();
  }
});

test('sync ProcessTube.send() throws on EPIPE when child exits before event loop runs', () => {
  const { sleepSync } = require('..');
  const io = spawnProc('/bin/sh', ['-c', 'exit 0']);
  try {
    // Block the event loop with sleepSync so child exits without 'close' firing yet
    sleepSync(100);
    assert.throws(() => io.send('A'.repeat(1024)), /stdin is closed/);
  } finally {
    io.close();
  }
});

test('queued async waiters resolve in strict FIFO order without losing bytes', async () => {
  const t = new TestTube();
  const p1 = t.recvline();
  const p2 = t.recvline();
  const p3 = t.recv(3);

  t.feed('first');
  t.feed('\nsec');
  t.feed('ond\nabcdef');

  const [l1, l2, chunk] = await Promise.all([p1, p2, p3]);
  assert.deepEqual(l1, Buffer.from('first\n'));
  assert.deepEqual(l2, Buffer.from('second\n'));
  assert.deepEqual(chunk, Buffer.from('abc'));
  assert.deepEqual(await t.recv(10), Buffer.from('def'));
});

test('sync RemoteTube throws EOFError on recvuntil when server closes abruptly', async () => {
  const nodeBin = require('node:process').execPath;
  const srv = spawnProc(nodeBin, [
    '-e',
    `const net=require('net');const srv=net.createServer((s)=>{s.end('partial-no-delim');});srv.listen(0,'127.0.0.1',()=>process.stdout.write(String(srv.address().port)+'\\n'))`,
  ]);
  let port = '';
  const t0 = Date.now();
  while (Date.now() - t0 < 3000) {
    const c = srv.recv(64, 0.2);
    if (c.length > 0) {
      port += c.toString();
      if (port.includes('\n')) break;
    }
  }
  try {
    const io = await remote('127.0.0.1', Number(port.trim()));
    assert.throws(() => io.recvuntil('NEVER', 2), EOFError);
    // Buffered bytes prior to EOF are still readable via recv()
    assert.deepEqual(io.recv(64), Buffer.from('partial-no-delim'));
    assert.deepEqual(io.recv(64), Buffer.alloc(0));
    io.close();
  } finally {
    srv.close();
  }
});

test('ESM default import of dist/index.js exposes public API', async () => {
  const mod = await import('../dist/index.js');
  const pw = mod.default;
  assert.equal(typeof pw.process, 'function');
  assert.equal(typeof pw.remote, 'function');
  assert.equal(typeof pw.gdb.debug, 'function');
  assert.equal(typeof pw.gdb.attach, 'function');
  assert.equal(typeof pw.p64, 'function');
  assert.equal(typeof pw.Elf, 'function');
  assert.equal(typeof pw.log.info, 'function');
});
