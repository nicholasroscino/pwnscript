# pwnscript

A lightweight, pwntools-inspired exploitation library for TypeScript/Node.
Scoped to **Linux** x86_64 (and x86 32-bit where cheap to support).

## Install / Build

```sh
npm install
npm run build   # tsc → dist/
npm test        # node --test (built target + real binaries + real gdb/tmux)
```

## Quickstart

```ts
import { process, remote, p32, p64, u64, gdb, Elf, log } from 'pwnscript';

const io = await process('./vuln');            // or: remote('127.0.0.1', 1337)
log.info('connected');
io.send(p64(0xdeadbeefcafebaben));             // tube I/O is sync by default
io.recvuntil('Give me: ');
io.recvline();

const elf = Elf.fromFile('./vuln');
log.success('got:', elf.got.get('printf'), 'plt:', elf.plt.get('printf'));
```

## API surface

### Tubes

Tubes are **synchronous by default** — exploit code reads top-to-bottom, no
`await` on tube calls:

```ts
interface Tube {
  send(data: Buffer | string): void;
  recv(n?: number, timeout?: number): Buffer;                // ≤ n bytes; short/empty on timeout
  recvuntil(delim: Buffer | string, timeout?: number): Buffer;  // inclusive
  recvline(timeout?: number): Buffer;                        // recvuntil('\n')
  interactive(opts?: { raw?: boolean }): Promise<void>;      // pwntools-style cooked session
  close(): void;
}

const io = await process('./vuln');      // spawn is async; everything after is sync
io.send(p64(0xdeadbeefcafebaben));
const leak = io.recvuntil('Give me: ');
```

Prefer Promise-style I/O (e.g. in a web backend or concurrent script)? Opt in
per tube with `{ async: true }`; your old `await`s keep working:

```ts
const io = await process('./vuln', [], { async: true });
const line = await io.recvline();
```

Sync-mode caveats (inherent to blocking reads on a Node event loop):

- A blocked `recv*` spins the event loop: no timers, no socket callbacks, no
  other async work completes while it waits. This is exactly what an exploit
  script wants, and interactive() still works (it pumps the loop between
  reads), but keep helpers on separate *processes* — a server started inside
  the same process will deadlock.
- Writes go through a blocking fd path (`writeSync`) so data can't be stuck
  behind an event loop that never spins; output from a target like `cat` is
  interleaved automatically to avoid deadlock.

- `interactive()` keeps your terminal in cooked mode: your tty echoes and
  line-edits, and the whole line is forwarded on Enter. Ctrl-C or Ctrl-D ends
  the session (the tube stays open). With `{ raw: true }` every keystroke is
  forwarded immediately for byte-exact interaction.

- All transports share one buffering core (`Tube`): a single growable buffer +
  waiters. Data events append and resolve pending waits.
- `timeout` is in **seconds** like pwntools. On timeout, `recv` returns
  whatever is buffered (pwntools behavior); `recvuntil` rejects with
  `TimeoutError`. At EOF, `recv` returns an empty Buffer and `recvuntil`
  rejects with `EOFError`.
- Underlying errors (`socket closed with error`, spawn failures) reject
  pending and future `recv*` calls instead of hanging.

```ts
const io = process('./vuln', ['arg1'], { stderr: 'discard' });  // default: discard
process('./cmd', [], { stderr: 'merge' });                      // stderr into the recv stream?
io.pid;          // useful for gdb.attach
await io.wait(); // exit code once the child exits
```

### Packing

```ts
p32(0x41424344)          // Buffer, LE by default (x86/x86_64)
p32(0x41424344, 'be')
p64(0x1122334455667788n)
u32(b), u64(b)
p32All([1, 2, 3])        // pack consecutive words
ljust(buf, 32, 0x90)     // pwntools-style pad: pad-left/right to n bytes
rjust(buf, 32, 0x90)
```

64-bit values are always `bigint` — no precision loss above 2^53.
There is **no implicit global context**: endianness is an explicit parameter
with a sensible LE default (a known pwntools pain point, deliberately avoided).

### gdb.debug / gdb.attach

Requires you to configure the terminal explicitly, pwntools-style
(`context.terminal` equivalent):

```ts
gdb.terminal = ['alacritty', '-e'];      // direct exec after the template
gdb.terminal = ['tmux', 'new-session', '-d', '-s', 'pwn'];  // tmux flavor: shell-joined
gdb.terminal = ['tmux', 'splitw', '-h'];
gdb.terminal = ['gnome-terminal', '--'];

const io = await gdb.debug('./vuln', 'b main');   // remote-style attach under gdbserver
const io = await gdb.debug('./vuln', 'b main', { args: ['--flag'] });
gdb.attach(pid);                                   // attach to a live pid

// Choose which gdb to launch (default 'gdb'). Plain gdb loads ~/.gdbinit, so a
// pwndbg/gef configured there works as-is. Full drop-ins also work, e.g. the
// pwndbg portable launcher (a self-contained gdb with pwndbg preloaded):
gdb.executable = 'pwndbg';
```

Implementation notes:

- **No ptrace/Yama problems**: the target is spawned *by `gdbserver`* with our
  pipes as stdio — gdb connects to gdbserver over localhost. The target is
  guaranteed stopped at its first instruction until your gdbscript continues
  it (best possible pause-until-attached; no SIGSTOP race).
- **gdbserver runs in `--multi` mode** (pwntools-style): the server survives
  inferior exit/restarts made from the gdb prompt; `io.close()` kills it.
- **`debug()` resolves only after gdb has actually connected**: gdbserver's
  stderr is captured internally (via a tube hook, never mixed into your data)
  and we sync on its "Remote debugging from host" line. Sends issued straight
  after `debug()` do not race the attach handshake. If a gdbserver build
  doesn't print the line, we warn after 30s and return anyway.
- The returned tube is connected to the target's stdio (through gdbserver), so
  `send`/`recv`/`interactive` all keep working while gdb sits in its pane.
- `-ex` flags are used for the gdbscript (no temp file races).
- Direct-exec templates (alacritty/xterm/konsole/gnome-terminal) get the gdb
  argv as-is; tmux templates get the gdb command shell-quoted for `sh -c`.
- gdbserver diagnostics are logged at `log.debug` level, including the child
  pid reported by gdbserver itself.

### ELF

Hand-rolled, no external ELF dependency. ELF32 + ELF64, x86/x86_64
relocation formats (i386 `.rel.plt` and x86_64 `.rela.plt`).

```ts
const elf = Elf.fromFile('/usr/bin/ls');
elf.header.class           // 32 | 64
elf.header.endian          // 'le' | 'be'
elf.header.entry           // bigint
elf.sections               // Map<string, SectionHeader>
elf.symbols                // Map<string, bigint> — .symtab, or .dynsym if stripped
elf.get('.got')            // sectionHeader.shortcut
elf.got                    // Map<string, bigint> — the reliable primitive
elf.plt                    // Map<string, bigint> — best-effort stub addresses
elf.sectionBytes('.rodata')
```

GOT is built from `.rela.plt`/`.rel.plt` JUMP_SLOT relocations cross-referenced
with `.dynsym`. PLT addresses assume the classic 16-byte-stride layout (I386
and x86_64-64), and use `.plt.sec` if present (Intel CET/IBT binaries). Treat
`elf.plt[name]` as approximate; `elf.got[name]` is authoritative.

### Logging

```ts
log.info('...'); log.success('...'); log.warn('...'); log.error('...'); log.debug('...');
log.setLevel('warn');

const p = log.progress('connecting to target');
// ... do the thing ...
p.status('second attempt');
p.success('connected');       // rewrites the same terminal line, pwntools-style
p.failure('failed');          // same line, error marker
```

## Design decisions (v1)

| Question | Decision |
|---|---|
| Pause until gdb attaches? | Yes — solved perfectly by gdbserver (target stopped at entry until your script continues) |
| stderr policy in `process` | Discard by default; `stderr: 'merge'` opts into the recv stream |
| `recv(n)` on timeout | Return short/empty buffer (pwntools behavior) |
| Terminal config for gdb | Explicit only — `gdb.terminal = [...]` in pwntools style; no guessing |
| Sync vs async I/O | Sync by default (exploit-script ergonomics); `{ async: true }` opts back into Promise I/O |

## Out of scope (v1)

Assembler/disassembler glue, ROP builders, `cyclic()`, ARM, non-Linux
platforms, SSH tubes. See `pwnscript-design.md` for the full design rationale.
