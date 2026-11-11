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

test('log.setLevel filters', () => {
  const saved = ()=>{
    // setLevel is global restore after the capture
  };
  const lines = captureLines(() => {
    log.setLevel('warn');
    log.info('silent');
    log.warn('spoken');
    log.setLevel('debug');
  });
  assert.ok(!lines.some((l) => l.includes('silent')));
  assert.ok(lines.some((l) => l.includes('spoken')));
});

test('progress writes status then final tag on same logical message', () => {
  const lines = captureLines(() => {
    const p = log.progress('connecting to target');
    p.status('connecting to target attempt 2');
    p.success('connected');
  });
  // non-TTY mode prints each state as a line ending with '...' for in-flight
  assert.ok(lines.some((l) => l.startsWith('[*] connecting to target...')));
  assert.ok(lines.some((l) => l.startsWith('[+] connected')));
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
