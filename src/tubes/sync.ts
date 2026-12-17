import { readSync, writeSync } from 'fs';

/** Module-level scratch for Atomics.wait-based sleeps (created once). */
const SLEEP_SLOT = new Int32Array(new SharedArrayBuffer(4));

/** Block the thread for ~ms without a running event loop. */
export function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_SLOT, 0, 0, ms);
}

/**
 * Non-blocking fd read helper for sync tube polling.
 * Returns:
 *   > 0 : bytes read into `buf`
 *     0 : EOF
 *    -1 : EAGAIN / EWOULDBLOCK (nothing available right now)
 * Retries automatically on EINTR; throws on other errors.
 */
export function tryReadSync(fd: number, buf: Buffer): number {
  for (;;) {
    try {
      return readSync(fd, buf, 0, buf.length, null);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EINTR') continue;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return -1;
      throw e;
    }
  }
}

/**
 * Non-blocking fd write helper for sync tube sends.
 * Returns:
 *   > 0 : bytes written
 *    -1 : EAGAIN / EWOULDBLOCK (kernel buffer full)
 * Retries automatically on EINTR; throws on other errors (including EPIPE).
 */
export function tryWriteSync(fd: number, buf: Buffer, offset: number, length: number): number {
  for (;;) {
    try {
      return writeSync(fd, buf, offset, length, null);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EINTR') continue;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return -1;
      throw e;
    }
  }
}
