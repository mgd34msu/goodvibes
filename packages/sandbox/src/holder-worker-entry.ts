/** A thread that finds out who holds a connection: going through all processes must not hold up the conversations. */
import { holdersOf, type Hidden, type Holder, type Marking, type Part } from './connection-holder.ts';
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
  /** The processes this thread goes through. */
  readonly part: Part;
  /** The `sockets` that need no look, because they are known not to be the user's. */
  readonly refused: ReadonlySet<string>;
}

export interface HolderAnswer {
  /** For each connection the numbers of its sockets (Linux), and who holds them among the processes of this part. */
  readonly found: ReadonlyArray<{ readonly sockets: string; readonly holder: Holder }>;
  /** Linux: how many processes there are in all parts. */
  readonly processes: number;
  /** What can't be looked into among the processes of this part. It only counts when nobody holds one of them. */
  readonly hidden: Hidden;
}

declare const self: {
  onmessage: ((event: MessageEvent<HolderQuestion>) => void) | null;
  postMessage(answer: HolderAnswer): void;
};

self.onmessage = ({ data: { marking, connections, part, refused } }) => {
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
  const asked = connections.map(({ remoteAddress, remotePort, boundPort, terminals }) => {
    const sockets = ownLoopbackPeerSockets(remoteAddress, remotePort, boundPort, { readProcFile, darwinSocketProbe });
    const numbers = sockets.flatMap(({ inode }) => inode ?? []).join(' ');
    // Without its sockets nobody is found to hold it.
    return refused.has(numbers) ? { numbers, sockets: [], terminals } : { numbers, sockets, terminals };
  });
  const { holders, processes, hidden } = holdersOf(asked, { marking, part });
  self.postMessage({ found: asked.map(({ numbers }, index) => ({ sockets: numbers, holder: holders[index]! })), processes, hidden });
};
