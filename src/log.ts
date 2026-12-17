/**
 * Leveled logger with pwntools-style tags and inline progress lines.
 *
 * Raw ANSI + process.stdout primitives only — no external color/logging deps.
 * On non-TTY output, progress lines degrade to plain lines (no cursor games).
 */

const RESET = '\x1b[0m';
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const C = {
  blue: (s: string) => `\x1b[34m${s}${RESET}`,
  green: (s: string) => `\x1b[32m${s}${RESET}`,
  yellow: (s: string) => `\x1b[33m${s}${RESET}`,
  red: (s: string) => `\x1b[31m${s}${RESET}`,
  gray: (s: string) => `\x1b[90m${s}${RESET}`,
};

function colorize(fn: (s: string) => string, s: string): string {
  return process.stdout.isTTY ? fn(s) : s;
}

function visibleLength(s: string): number {
  return s.replace(ANSI_RE, '').length;
}

function clearLine(): void {
  if (process.stdout.isTTY) {
    process.stdout.clearLine(0);
    process.stdout.cursorTo(0);
  }
}

function formatValue(v: unknown): string {
  if (v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'bigint') return `0x${v.toString(16)}`;
  try {
    return (
      JSON.stringify(v, (_k, val) =>
        typeof val === 'bigint' ? `0x${val.toString(16)}` : val,
      ) ?? String(v)
    );
  } catch {
    return String(v);
  }
}

function formatExtras(extras: unknown[]): string {
  const parts: string[] = [];
  for (const v of extras) {
    if (v !== undefined) parts.push(formatValue(v));
  }
  return parts.join(' ');
}

export type Level = 'debug' | 'info' | 'success' | 'warn' | 'error';

const LEVEL_ORDER: Record<Level, number> = {
  debug: 0,
  info: 1,
  success: 2,
  warn: 3,
  error: 4,
};

let minLevel: Level = 'info';

function shouldLog(level: Level): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[minLevel];
}

function emit(msg: string, extras: unknown[], level: Level = 'info'): void {
  if (!shouldLog(level)) return;
  const formatted = formatExtras(extras);
  const suffix = formatted.length > 0 ? colorize(C.gray, ` ${formatted}`) : '';
  process.stdout.write(`${msg}${suffix}\n`);
}

export interface ProgressHandle {
  /** Rewrite the in-flight progress line with a new status message. */
  status(msg: string): void;
  /** Rewrite the line in place with a success marker and finish it. */
  success(msg: string, ...extra: unknown[]): void;
  /** Rewrite the line in place with an error marker and finish it. */
  failure(msg: string, ...extra: unknown[]): void;
  /** Finish the line as-is. */
  close(): void;
}

class Progress implements ProgressHandle {
  private msg: string;
  private closed = false;

  constructor(msg: string) {
    this.msg = msg;
    if (shouldLog('info')) {
      this.paint(false, colorize(C.gray, '[*] '));
    }
  }

  /**
   * Paint (or repaint) the current line. When `final`, end with newline and
   * release the line. Before that, the line stays "live" (no trailing newline
   * on TTY) so the next paint rewrites it in place instead of printing a new one.
   */
  private paint(final: boolean, tagStr: string, textOverride?: string): void {
    const text = textOverride ?? this.msg;
    if (!process.stdout.isTTY) {
      // Non-TTY: no in-place rewriting possible; print each state as its own line.
      process.stdout.write(`${tagStr}${text}${final ? '' : '...'}\n`);
      return;
    }
    if (final) {
      clearLine();
      process.stdout.write(`${tagStr}${text}\n`);
      return;
    }
    // Truncate to fit the terminal width so the cursor stays on this line.
    const width = process.stdout.columns || 80;
    const maxLen = Math.max(1, width - visibleLength(tagStr) - 1);
    const shown = text.length > maxLen ? text.slice(0, maxLen - 1) + '…' : text;
    clearLine();
    process.stdout.write(`${tagStr}${shown}`);
  }

  status(msg: string): void {
    if (this.closed) return;
    this.msg = msg;
    if (shouldLog('info')) {
      this.paint(false, colorize(C.gray, '[*] '));
    }
  }

  success(msg: string, ...extra: unknown[]): void {
    if (this.closed) return;
    this.closed = true;
    if (!shouldLog('success')) return;
    const formatted = formatExtras(extra);
    const text = formatted.length > 0 ? `${msg} ${formatted}` : msg;
    this.paint(true, colorize(C.green, '[+] '), text);
  }

  failure(msg: string, ...extra: unknown[]): void {
    if (this.closed) return;
    this.closed = true;
    if (!shouldLog('error')) return;
    const formatted = formatExtras(extra);
    const text = formatted.length > 0 ? `${msg} ${formatted}` : msg;
    this.paint(true, colorize(C.red, '[-] '), text);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!shouldLog('info')) return;
    this.paint(true, colorize(C.gray, '[*] '));
  }
}

export const log = {
  /** Set the minimum level that will be emitted. */
  setLevel(l: Level): void {
    minLevel = l;
  },

  /** Get the current minimum log level. */
  getLevel(): Level {
    return minLevel;
  },

  debug(msg: string, ...extra: unknown[]): void {
    emit(colorize(C.gray, `[D] ${msg}`), extra, 'debug');
  },

  info(msg: string, ...extra: unknown[]): void {
    emit(`${colorize(C.blue, '[*] ')}${msg}`, extra, 'info');
  },

  success(msg: string, ...extra: unknown[]): void {
    emit(`${colorize(C.green, '[+] ')}${msg}`, extra, 'success');
  },

  warn(msg: string, ...extra: unknown[]): void {
    emit(`${colorize(C.yellow, '[!] ')}${msg}`, extra, 'warn');
  },

  error(msg: string, ...extra: unknown[]): void {
    emit(`${colorize(C.red, '[-] ')}${msg}`, extra, 'error');
  },

  /**
   * Start a pwntools-style progress line.
   * `p.success('connected')` / `p.failure('failed')` rewrite the same line.
   */
  progress(msg: string): ProgressHandle {
    return new Progress(msg);
  },
};
