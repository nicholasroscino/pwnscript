const { test } = require('node:test');
const assert = require('node:assert');
const { execSync } = require('child_process');
const { gdb, debug, attach } = require('..');
const { shellQuoteJoin } = require('../dist/gdb');
const { getVuln64, hasCommand } = require('./helpers');

const SENTS = 'pwnscripttest';

function paneOf(session) {
  try {
    return execSync(`tmux capture-pane -t ${session} -p`, { stdio: ['pipe', 'pipe', 'ignore'] }).toString();
  } catch {
    return '';
  }
}

test('gdb exposes debug and attach methods matching named exports', () => {
  assert.equal(gdb.debug, debug);
  assert.equal(gdb.attach, attach);
});

test('gdb.terminal not configured → helpful error without spawning gdbserver', async () => {
  const saved = gdb.terminal;
  gdb.terminal = null;
  try {
    assert.throws(() => gdb.attach(1234), /gdb\.terminal is not configured/);
    await assert.rejects(() => gdb.debug('/nonexistent/binary'), /gdb\.terminal is not configured/);
  } finally {
    gdb.terminal = saved;
  }
});

test('gdb.attach passes -p <pid> without duplicate attach and handles continue', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const saved = gdb.terminal;
  const out1 = path.join(os.tmpdir(), `pwnscript-attach-1-${process.pid}.json`);
  const out2 = path.join(os.tmpdir(), `pwnscript-attach-2-${process.pid}.json`);
  const captureScript = 'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))';
  try {
    gdb.terminal = [process.execPath, '-e', captureScript, out1];
    gdb.attach(12345, 'b main\n');

    gdb.terminal = [process.execPath, '-e', captureScript, out2];
    gdb.attach(12345, 'b main\nc\n');

    // Wait briefly for the detached capture scripts to finish writing
    for (let i = 0; i < 50 && (!fs.existsSync(out1) || !fs.existsSync(out2)); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const args1 = JSON.parse(fs.readFileSync(out1, 'utf8'));
    const args2 = JSON.parse(fs.readFileSync(out2, 'utf8'));

    assert.deepEqual(args1, ['gdb', '-q', '-p', '12345', '-ex', 'b main', '-ex', 'continue']);
    assert.deepEqual(args2, ['gdb', '-q', '-p', '12345', '-ex', 'b main', '-ex', 'c']);
  } finally {
    gdb.terminal = saved;
    for (const f of [out1, out2]) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
});

test('shellQuoteJoin safely quotes shell metacharacters, spaces, quotes, and empty strings', () => {
  assert.equal(
    shellQuoteJoin(['gdb', '-ex', 'b *0x401234', '-ex', 'p $rax', '-ex', "x/s 'hi'", '']),
    "gdb -ex 'b *0x401234' -ex 'p $rax' -ex 'x/s '\\''hi'\\''' ''",
  );
  assert.equal(shellQuoteJoin(['gdb', '-q', '-ex', 'continue']), 'gdb -q -ex continue');
});

test('gdb.debug fails fast when target binary does not exist', { timeout: 10000 }, async (t) => {
  if (!hasCommand('gdbserver')) return t.skip('gdbserver not installed');
  const saved = gdb.terminal;
  gdb.terminal = ['/bin/true'];
  const t0 = Date.now();
  try {
    await assert.rejects(
      () => gdb.debug('/nonexistent/pwnscript-missing-binary'),
      /gdbserver exited before gdb connected/,
    );
    assert.ok(Date.now() - t0 < 5000, 'failed fast instead of waiting 30s');
  } finally {
    gdb.terminal = saved;
  }
});

test('gdb.executable: pwndbg drop-in launcher works end-to-end', { timeout: 60000 }, async (t) => {
  const vuln = getVuln64();
  if (!vuln) return t.skip('gcc not available');
  if (!hasCommand('pwndbg') || !hasCommand('gdbserver') || !hasCommand('tmux')) {
    return t.skip('pwndbg/gdbserver/tmux not installed');
  }
  const savedTerm = gdb.terminal;
  const savedBin = gdb.executable;
  gdb.terminal = ['tmux', 'new-session', '-d', '-s', `${SENTS}pwndbg`];
  gdb.executable = 'pwndbg';
  let io;
  try {
    execSync(`tmux kill-session -t ${SENTS}pwndbg 2>/dev/null || true`);
    io = await gdb.debug(vuln); // auto-continue → vuln prints '> '
    let banner = false;
    for (let i = 0; i < 100 && !banner; i++) {
      banner = paneOf(`${SENTS}pwndbg`).includes('pwndbg:');
      if (!banner) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(banner, 'gdb pane loaded pwndbg');
    assert.deepEqual(await io.recvuntil('> ', 15), Buffer.from('> '));
    io.send('hi\n');
    assert.deepEqual(await io.recvuntil('got:hi\n', 15), Buffer.from('got:hi\n'));
  } finally {
    io?.close();
    gdb.terminal = savedTerm;
    gdb.executable = savedBin;
    try {
      execSync(`tmux kill-session -t ${SENTS}pwndbg 2>/dev/null || true`);
    } catch {}
  }
});

test('debug(): gdbserver holds the target at first instruction; gdb continue runs it; tube stays alive', { timeout: 60000 }, async (t) => {
  const vuln = getVuln64();
  if (!vuln) return t.skip('gcc not available');
  if (!hasCommand('gdb') || !hasCommand('gdbserver') || !hasCommand('tmux')) {
    return t.skip('gdb/gdbserver/tmux not installed');
  }
  const saved = gdb.terminal;
  gdb.terminal = ['tmux', 'new-session', '-d', '-s', SENTS, '-x', '100', '-y', '30'];
  let io;
  try {
    execSync(`tmux kill-session -t ${SENTS} 2>/dev/null || true`);

    io = await gdb.debug(vuln, 'b main');

    let hit = false;
    for (let i = 0; i < 100 && !hit; i++) {
      const pane = paneOf(SENTS);
      if (pane.includes('Breakpoint 1') && pane.includes('main')) {
        hit = true;
        break;
      }
      if (pane.includes('Operation not permitted') || pane.includes('not permitted')) {
        assert.fail(`gdb could not connect: ${pane.slice(0, 400)}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(hit, 'gdb terminal shows breakpoint stop in main');

    const early = await io.recv(64, 0.5);
    assert.equal(early.length, 0, 'target output withheld while stopped in main');

    execSync(`tmux send-keys -t ${SENTS} 'continue' Enter`);

    assert.deepEqual(await io.recvuntil('> ', 15), Buffer.from('> '));
    io.send('hi\n');
    assert.deepEqual(await io.recvuntil('got:hi\n', 15), Buffer.from('got:hi\n'));
  } finally {
    io?.close();
    gdb.terminal = saved;
    try {
      execSync(`tmux kill-session -t ${SENTS} 2>/dev/null || true`);
    } catch {}
  }
});
