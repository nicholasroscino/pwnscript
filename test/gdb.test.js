const { test } = require('node:test');
const assert = require('node:assert');
const { execSync } = require('child_process');
const { gdb, debug, attach } = require('..');

const SENTS = 'pwnscripttest';
const VULN = '/tmp/opencode/pwntest/vuln';

function paneOf(session) {
  try {
    return execSync(`tmux capture-pane -t ${session} -p`, { stdio: ['pipe', 'pipe', 'ignore'] }).toString();
  } catch {
    return '';
  }
}

test('gdb.terminal not configured → helpful error', () => {
  const saved = gdb.terminal;
  gdb.terminal = null;
  try {
    assert.throws(() => attach(1234), /gdb\.terminal is not configured/);
  } finally {
    gdb.terminal = saved;
  }
});

test('gdb.executable: pwndbg drop-in launcher works end-to-end', { timeout: 60000 }, (t) => {
  // only meaningful when the pwndbg portable launcher exists on this machine
  try {
    execSync('which pwndbg', { stdio: 'ignore' });
  } catch {
    t.skip('pwndbg not installed');
    return;
  }
  return (async () => {
    const savedTerm = gdb.terminal;
    const savedBin = gdb.executable;
    gdb.terminal = ['tmux', 'new-session', '-d', '-s', `${SENTS}pwndbg`];
    gdb.executable = 'pwndbg';
    try {
      const io = await debug(VULN); // auto-continue → vuln prints '> '
      let banner = false;
      for (let i = 0; i < 100 && !banner; i++) {
        banner = paneOf(`${SENTS}pwndbg`).includes('pwndbg:');
        if (!banner) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(banner, 'gdb pane loaded pwndbg');
      assert.deepEqual(await io.recvuntil('> ', 15), Buffer.from('> '));
      io.send('hi\n');
      assert.deepEqual(await io.recvuntil('got:hi\n', 15), Buffer.from('got:hi\n'));
      io.close();
    } finally {
      gdb.terminal = savedTerm;
      gdb.executable = savedBin;
      try {
        execSync(`tmux kill-session -t ${SENTS}pwndbg 2>/dev/null || true`);
      } catch {}
    }
  })();
});

test('debug(): gdbserver holds the target at first instruction; gdb continue runs it; tube stays alive', { timeout: 60000 }, async () => {
  const saved = gdb.terminal;
  gdb.terminal = ['tmux', 'new-session', '-d', '-s', SENTS, '-x', '100', '-y', '30'];
  try {
    execSync(`tmux kill-session -t ${SENTS} 2>/dev/null || true`);

    // Stop in main so we can *prove* the target never ran past its first
    // instruction before gdb attached (gdbserver stops it at exec entry).
    const io = await debug(VULN, 'b main');

    // Poll the tmux pane until gdb reports "Breakpoint 1 ... main" — i.e., the
    // user-visible gdb terminal is live, attached, stopped in main.
    let hit = false;
    for (let i = 0; i < 100 && !hit; i++) {
      const pane = paneOf(SENTS);
      if (pane.includes('Breakpoint 1') && pane.includes('main')) {
        hit = true;
        break;
      }
      const st = paneOf(SENTS);
      if (st.includes('Operation not permitted') || st.includes('not permitted')) {
        assert.fail(`gdb could not connect: ${st.slice(0, 400)}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(hit, 'gdb terminal shows breakpoint stop in main');

    // While stopped in main, the tube must NOT have produced the '> ' prompt.
    const early = await io.recv(64, 0.5);
    assert.equal(early.length, 0, 'target output withheld while stopped in main');

    // Simulate the user continuing in the visible gdb terminal.
    execSync(`tmux send-keys -t ${SENTS} 'continue' Enter`);

    assert.deepEqual(await io.recvuntil('> ', 15), Buffer.from('> '));
    io.send('hi\n');
    assert.deepEqual(await io.recvuntil('got:hi\n', 15), Buffer.from('got:hi\n'));

    io.close();
  } finally {
    gdb.terminal = saved;
    try {
      execSync(`tmux kill-session -t ${SENTS} 2>/dev/null || true`);
    } catch {}
  }
});
