const { test } = require('node:test');
const assert = require('node:assert');
const { log } = require('..');

test('log tags render (non-TTY)', () => {
  const lines = captureLines(() => {
    log.info('joining queue');
    log.success('joined');
    log.warn('lag detected');
    log.error('dropped');
  });
  assert.ok(lines[0].startsWith('[*] joining queue'));
  assert.ok(lines[1].startsWith('[+] joined'));
  assert.ok(lines[2].startsWith('[!] lag detected'));
  assert.ok(lines[3].startsWith('[-] dropped'));
});

test('log supports variadic extras and BigInt values', () => {
  const lines = captureLines(() => {
    log.success('got:', 0x404018n, 'plt:', 0x401030n);
    log.info('leak', { base: 0x7f0012340000n });
  });
  assert.equal(lines[0], '[+] got: 0x404018 plt: 0x401030');
  assert.equal(lines[1], '[*] leak {"base":"0x7f0012340000"}');
});

test('log.setLevel filters including progress', () => {
  const prev = log.getLevel();
  try {
    const lines = captureLines(() => {
      log.setLevel('warn');
      log.info('silent');
      const p = log.progress('suppressed');
      p.status('still suppressed');
      p.success('also suppressed');
      log.warn('spoken');
    });
    assert.ok(!lines.some((l) => l.includes('silent')));
    assert.ok(!lines.some((l) => l.includes('suppressed')));
    assert.ok(lines.some((l) => l.includes('spoken')));
  } finally {
    log.setLevel(prev);
  }
});

test('progress writes status updates and final tag (non-TTY)', () => {
  const lines = captureLines(() => {
    const p = log.progress('connecting to target');
    p.status('connecting to target attempt 2');
    p.success('connected');
  });
  assert.ok(lines.some((l) => l.startsWith('[*] connecting to target...')));
  assert.ok(lines.some((l) => l.startsWith('[*] connecting to target attempt 2...')));
  assert.ok(lines.some((l) => l.startsWith('[+] connected')));
});

test('progress does not emit trailing newline on intermediate TTY renders', () => {
  const chunks = [];
  const realWrite = process.stdout.write;
  const realClearLine = process.stdout.clearLine;
  const realCursorTo = process.stdout.cursorTo;
  const realIsTTY = process.stdout.isTTY;
  const realCols = process.stdout.columns;

  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  process.stdout.clearLine = () => true;
  process.stdout.cursorTo = () => true;
  process.stdout.isTTY = true;
  process.stdout.columns = 20;
  try {
    const p = log.progress('working');
    p.status('a very long status line that must truncate');
    p.success('done', 0x10n);
    // Subsequent calls after close are no-ops
    p.status('ignored');
    p.success('ignored');
    p.failure('ignored');
    p.close();

    const p2 = log.progress('failing');
    p2.failure('boom', 'detail');

    const p3 = log.progress('closing');
    p3.close();
  } finally {
    process.stdout.write = realWrite;
    process.stdout.clearLine = realClearLine;
    process.stdout.cursorTo = realCursorTo;
    process.stdout.isTTY = realIsTTY;
    process.stdout.columns = realCols;
  }
  assert.ok(!chunks[0].endsWith('\n'), 'initial TTY render has no newline');
  assert.ok(!chunks[1].endsWith('\n') && chunks[1].includes('…'), 'long status truncated with ellipsis');
  assert.ok(chunks[2].endsWith('\n') && chunks[2].includes('0x10'), 'final success ends with newline');
  assert.ok(chunks.some((c) => c.includes('boom detail')), 'failure rendered');
  assert.ok(chunks.some((c) => c.includes('closing') && c.endsWith('\n')), 'close rendered');
});

test('log.debug and circular extra fallback', () => {
  const prev = log.getLevel();
  const circ = {};
  circ.self = circ;
  try {
    const lines = captureLines(() => {
      log.setLevel('debug');
      log.debug('trace', circ);
    });
    assert.ok(lines[0].startsWith('[D] trace'));
  } finally {
    log.setLevel(prev);
  }
});

function captureLines(fn) {
  const chunks = [];
  const real = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  const isTTY = process.stdout.isTTY;
  process.stdout.isTTY = false;
  try {
    fn();
  } finally {
    process.stdout.write = real;
    process.stdout.isTTY = isTTY;
  }
  return chunks.join('').split('\n').filter((l) => l.length > 0);
}
