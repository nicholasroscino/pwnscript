import net from 'net';
import { Tube } from './tube';

/**
 * Tube backed by a TCP socket (net.connect).
 */
export class RemoteTube extends Tube {
  constructor(
    readonly host: string,
    readonly port: number,
    private readonly sock: net.Socket,
  ) {
    super();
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
    if (this.sock.destroyed) {
      throw new Error('remote tube: socket is closed');
    }
    this.sock.write(data);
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
export async function remote(host: string, port: number): Promise<RemoteTube> {
  return await new Promise<RemoteTube>((resolve, reject) => {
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
      resolve(new RemoteTube(host, port, sock));
    });
  });
}
