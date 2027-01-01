import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentMarking, holdersOf, markWhatIsStarted, type ProcessFacts } from './socket-owner.ts';
import { isUsersConnection } from './socket-owner-thread.ts';
import type { AskedConnection } from './holder-worker-entry.ts';
import { ownLoopbackPeerSockets } from './loopback-peer.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'gv-holder-'));
const accepted: Socket[] = [];
let nextConnection = Promise.withResolvers<Socket>();
const server = createServer((socket) => { accepted.push(socket); nextConnection.resolve(socket); });
await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const { port } = server.address() as AddressInfo;

afterAll(() => {
  for (const socket of accepted) socket.destroy();
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Ends when the server closes the connection. */
const HOLDS = ['/bin/bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${port}; read -r _ <&3`];
/** A new session, no parent, no environment. */
const LEAVES = 'use POSIX; fork and exit; POSIX::setsid(); fork and exit; %ENV = (); exec @ARGV';

/** Linux: the system hides what it has open, as it does with the process of the SSH service that a tunnel comes in through. */
const HIDES = 'use IO::Socket::INET; $0 = $ARGV[1]; my $prctl = `uname -m` =~ /x86/ ? 157 : 167; syscall($prctl, 4, 0, 0, 0, 0);'
  + ' my $s = IO::Socket::INET->new(PeerAddr => "127.0.0.1", PeerPort => $ARGV[0]); <$s>';

/** The connection that `start` brings about. */
async function connectionOf(start: () => unknown): Promise<Omit<AskedConnection, 'terminals'>> {
  nextConnection = Promise.withResolvers<Socket>();
  start();
  const { remoteAddress, remotePort } = await nextConnection.promise;
  return { remoteAddress: remoteAddress!, remotePort: remotePort!, boundPort: port };
}

/** Whether the connection that `start` brings about counts as one of a program of the user. */
async function isUsers(start: () => unknown): Promise<boolean> {
  return isUsersConnection({ ...await connectionOf(start), terminals: [] });
}

const run = (...cmd: string[]) => Bun.spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit', detached: true });

test('only a program that the service did not start is one of the user', async () => {
  // Started before the service begins its work, like what the user has running.
  const before = await connectionOf(() => run(...HOLDS));
  const hides = (name: string) => connectionOf(() => run('/usr/bin/perl', '-e', HIDES, String(port), name));
  const isLinux = process.platform === 'linux';
  const tunnel = isLinux ? await hides('sshd-session') : undefined;
  markWhatIsStarted(dataDir);
  const other = run('/usr/bin/tail', '-f', '/dev/null');
  try {
    const sockets = ownLoopbackPeerSockets(before.remoteAddress, before.remotePort, port);
    // On macOS the look goes by the parents, so there the service is another process here.
    const service = process.platform === 'darwin' ? other.pid : process.pid;
    expect(holdersOf([{ sockets, terminals: [] }, { sockets: [], terminals: [] }], { marking: currentMarking(), service }).holders).toEqual(['users', 'none']);
    if (process.platform === 'linux') {
      const inParts = [0, 1, 2].flatMap((at) => holdersOf([{ sockets, terminals: [] }], { marking: currentMarking(), part: { at, of: 3 } }).holders);
      expect(inParts.sort()).toEqual(['none', 'none', 'users']);
    }
  } finally {
    other.kill('SIGKILL');
  }

  expect(await isUsers(() => run(...HOLDS))).toBe(false);
  expect(await isUsers(() => run('/usr/bin/perl', '-e', LEAVES, ...HOLDS))).toBe(false);
  expect(await isUsers(() => accepted.push(connect(port, '127.0.0.1')))).toBe(false);

  if (tunnel) {
    expect(await isUsersConnection({ ...tunnel, terminals: [] })).toBe(true);
    await hides('curl');
    expect(await isUsersConnection({ ...tunnel, terminals: [] })).toBe(true);
  }

  // What runs in a terminal the user has opened is theirs, also when its parent has ended.
  let terminal = 0;
  const inTerminal = await connectionOf(() => { terminal = run('/bin/bash', '-c', '(sleep 0; exec "$@") & wait', 'bash', ...HOLDS).pid; });
  expect(await Promise.all([[terminal], []].map((terminals) => isUsersConnection({ ...inTerminal, terminals })))).toEqual([true, false]);
});

test('macOS: the numbers of the jobs tell what the service has started', () => {
  const process = (_name: string, parent: number, job: bigint | undefined, session = 1): ProcessFacts => ({ parent, session, job });
  const processes = new Map<number, ProcessFacts>([
    [100, process('goodvibes', 1, 7n)],
    [101, process('curl', 100, 7n)],
    [102, process('curl', 1, 7n)],
    [103, process('zsh', 100, 7n, 103)],
    [104, process('firefox', 1, 7n, 103)],
    [200, process('com.apple.WebKit.Networking', 1, 9n)],
    [299, process('sshd-session', 1, 12n)],
    [300, process('curl', 299, 12n)],
    [400, process('curl', 1, undefined)],
    // A service started in a terminal window, and a browser started in another tab of it.
    [500, process('Terminal', 1, 5n)],
    [501, process('goodvibes', 500, 5n)],
    [502, process('firefox', 500, 5n)],
    [503, process('curl', 1, 5n)],
  ]);
  const areUsers = (pids: readonly (number | undefined)[], service = 100): boolean[] => holdersOf(
    pids.map((ownerPid) => ({
      sockets: [{ family: 'ipv4', localAddress: '127.0.0.1', localPort: 1, remoteAddress: '127.0.0.1', remotePort: 2, state: 'ESTABLISHED', ownerPid }],
      terminals: [103],
    })),
    { marking: null, service, darwinProcess: (pid) => processes.get(pid) ?? null },
  ).holders.map((holder) => holder === 'users');
  // The curl in 300 came in through SSH, as a browser on another computer does through a tunnel.
  expect(areUsers([200, 103, 104, 300, 400])).toEqual(Array<boolean>(5).fill(true));
  expect(areUsers([100, 101, 102, 999, undefined])).toEqual(Array<boolean>(5).fill(false));
  expect(areUsers([502, 503], 501)).toEqual([true, false]);
});
