/**
 * The way through the browser's proxy for all that is encrypted: the browser asks for a connection with `CONNECT`, and from
 * then on its bytes go through unread. They come from the socket itself. One that Bun's HTTP server hands over for this
 * doubles and changes bytes once it is paused, as it has to be for each large file that a site takes more slowly than the
 * browser sends it.
 */
import { connect, createServer, type Server, type Socket } from 'node:net';

const CONNECT = 'CONNECT ';
const HEAD_ENDS = '\r\n\r\n';
/** No browser sends more than this before the empty line. */
const MAX_HEAD_BYTES = 64 * 1024;

/** Why there is no connection, in the words of HTTP. */
export type TunnelRefusal = '400 Bad Request' | '403 Forbidden' | '502 Bad Gateway';

export interface TunnelOptions {
  /** Where all other requests go on this computer. */
  readonly httpPort: number;
  /** All that is open, so that it can be closed together with the proxy. */
  readonly openSockets: Set<Socket>;
  /** Connects with a site, if the browser may go there. `isGone` says that the browser doesn't wait for it any more. */
  readonly open: (host: string, port: number, isGone: () => boolean) => Promise<Socket | TunnelRefusal>;
}

/** Hands on what comes from each of them to the other. When one is gone, the other one closes. */
function join(client: Socket, other: Socket, first: Buffer): void {
  other.on('error', () => client.destroy());
  // After an end that was announced, the browser still gets what is on its way to it
  other.once('close', () => { if (!client.writableEnded) client.destroy(); });
  client.once('close', () => other.destroy());
  if (first.length > 0) other.write(first);
  other.pipe(client);
  client.pipe(other);
}

export function createTunnelServer({ httpPort, openSockets, open }: TunnelOptions): Server {
  const kept = (socket: Socket): void => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };
  const tunnel = async (client: Socket, address: string, first: Buffer): Promise<void> => {
    const colon = address.lastIndexOf(':');
    const port = Number(address.slice(colon + 1));
    const isAddress = colon > 0 && Number.isInteger(port) && port > 0 && port <= 65_535;
    const site = isAddress
      ? await open(address.slice(0, colon), port, () => client.destroyed).catch((): TunnelRefusal => '502 Bad Gateway')
      : '400 Bad Request';
    if (typeof site === 'string') {
      client.resume();
      if (!client.destroyed) client.end(`HTTP/1.1 ${site}${HEAD_ENDS}`);
      return;
    }
    if (client.destroyed) {
      site.destroy();
      return;
    }
    client.write(`HTTP/1.1 200 Connection Established${HEAD_ENDS}`);
    join(client, site, first);
  };
  return createServer((client) => {
    kept(client);
    let begun = Buffer.alloc(0);
    const look = (piece: Buffer): void => {
      begun = Buffer.concat([begun, piece]);
      const isTunnel = begun.toString('latin1', 0, CONNECT.length) === CONNECT.slice(0, begun.length);
      const end = isTunnel ? begun.indexOf(HEAD_ENDS) : 0;
      if (end < 0) {
        if (begun.length > MAX_HEAD_BYTES) client.destroy();
        return;
      }
      client.off('data', look);
      client.pause();
      if (isTunnel) {
        const [address = ''] = begun.toString('latin1', CONNECT.length, end).split(' ');
        void tunnel(client, address, begun.subarray(end + HEAD_ENDS.length));
        return;
      }
      const http = connect(httpPort, '127.0.0.1');
      kept(http);
      join(client, http, begun);
    };
    client.on('data', look);
  });
}
