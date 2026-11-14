import net from 'net';
import { writeSync } from 'fs';
import { Tube, sleepSync } from './tube';

/**
 * Tube backed by a TCP socket (net.connect).
 */
export class RemoteTube<Async extends boolean = false> extends Tube<Async> {
  constructor(
    readonly host: string,
    readonly port: number,
    private readonly sock: net.Socket,
    options: { async?: boolean } = {},
  ) {
    super({ async: options.async });
    sock.on('data', (chunk: Buffer) => {
      this.feedData(chunk);
    });
    sock.on('error', (err) => {
      this._feedError(err);
    });
    sock.on('close', (hadError?: boolean) => {
      this.feedEOF(hadError ? new Error('socket closed with error') : undefined);
    });
  }

  send(data: Buffer | string): void {
    const b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    if (this.sock.destroyed) {
      throw new Error('remote tube: socket is closed');
    }
    if (this.asyncMode) {
      this.sock.write(b);
      return;
    }
    // Sync mode: fd-level blocking write. Node's writable layer queues
    // writes for the event loop, which a blocking sync recv starves — the
    // fd path is pwntools-like (blocking os.write).
    const fd = this._syncFd();
    let off = 0;
    while (off < b.length) {
      let w: number;
      try {
        w = writeSync(fd, b, off, b.length - off, null);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EPIPE') {
          throw new Error('remote tube: socket is closed');
        }
        if (code !== 'EAGAIN') throw e;
        w = -1;
      }
      if (w > 0) {
        off += w;
      } else {
        // kernel send buffer full: peer consumes at its own pace
        sleepSync(1);
      }
    }
  }

  /** Raw socket fd for Tube's synchronous recv poll loop. */
  protected _syncFd(): number {
    const fd = (this.sock as unknown as { _handle?: { fd?: number } })._handle?.fd;
    if (typeof fd !== 'number' || fd < 0) {
      throw new Error(
        'remote tube: socket fd not ready (still connecting?) — await remote() first',
      );
    }
    return fd;
  }

  protected _closeTransport(): void {
    this.sock.destroy();
  }
}

/**
 * Connect to a TCP service and return a tube.
 *
 * Pending connection failures reject the promise; once connected, events are
 * handled by the tube (so post-connect socket errors surface through recv*).
 */
export function remote(
  host: string,
  port: number,
  options?: { async?: false },
): Promise<RemoteTube>;
export function remote(
  host: string,
  port: number,
  options: { async: true },
): Promise<RemoteTube<true>>;
export async function remote(
  host: string,
  port: number,
  options: { async?: boolean } = {},
): Promise<RemoteTube<boolean>> {
  return await new Promise<RemoteTube<boolean>>((resolve, reject) => {
    const sock = net.connect({ host, port });
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      reject(err);
    };
    sock.once('error', fail);
    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      sock.off('error', fail);
      resolve(new RemoteTube(host, port, sock, options));
    });
  });
}
