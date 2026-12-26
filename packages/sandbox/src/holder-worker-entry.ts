/** The thread that finds out who holds a connection: going through all processes must not hold up the conversations. */
import { areHeldByUser, type Marking } from './connection-holder.ts';
import { ownLoopbackPeerSockets, queryNativeDarwinLoopbackSockets, readProcFileSafe, type DarwinLoopbackSocketProbe } from './loopback-peer.ts';

export interface AskedConnection {
  readonly remoteAddress: string;
  readonly remotePort: number;
  /** The port of the service. */
  readonly boundPort: number;
  /** The first process of every terminal that the user has open in GoodVibes. */
  readonly terminals: readonly number[];
}

export interface HolderQuestion {
  readonly marking: Marking | null;
  readonly connections: readonly AskedConnection[];
}

declare const self: {
  onmessage: ((event: MessageEvent<HolderQuestion>) => void) | null;
  postMessage(areUsers: readonly boolean[]): void;
};

self.onmessage = ({ data: { marking, connections } }) => {
  // The system takes some milliseconds to list all connections, however few there are. Once is enough for all that are asked about.
  const lists = new Map<string, string | null>();
  const readProcFile = (path: string): string | null => {
    const list = lists.has(path) ? lists.get(path)! : readProcFileSafe(path);
    lists.set(path, list);
    return list;
  };
  let onDarwin: ReturnType<DarwinLoopbackSocketProbe> | undefined;
  const darwinSocketProbe: DarwinLoopbackSocketProbe = ({ currentUid }) => {
    if (onDarwin === undefined) onDarwin = queryNativeDarwinLoopbackSockets(currentUid);
    return onDarwin;
  };
  self.postMessage(areHeldByUser(connections.map(({ remoteAddress, remotePort, boundPort, terminals }) => (
    { sockets: ownLoopbackPeerSockets(remoteAddress, remotePort, boundPort, { readProcFile, darwinSocketProbe }), terminals }
  )), { marking }));
};
