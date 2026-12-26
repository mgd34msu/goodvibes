import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isHeldByUser, markWhatIsStarted, type HolderOptions, type ProcessFacts } from './connection-holder.ts';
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

/** Whether the connection that `start` brings about counts as one of a program of the user. */
async function isUsers(start: () => unknown, options: Partial<HolderOptions> = {}): Promise<boolean> {
  nextConnection = Promise.withResolvers<Socket>();
  start();
  const { remoteAddress, remotePort } = await nextConnection.promise;
  return isHeldByUser(ownLoopbackPeerSockets(remoteAddress, remotePort, port), { terminals: [], ...options });
}

const run = (...cmd: string[]) => Bun.spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit', detached: true });

test('only a program that the service did not start is one of the user', async () => {
  // Started before the service begins its work, like what the user has running.
  nextConnection = Promise.withResolvers<Socket>();
  run(...HOLDS);
  const { remoteAddress, remotePort } = await nextConnection.promise;
  const before = ownLoopbackPeerSockets(remoteAddress, remotePort, port);
  markWhatIsStarted(dataDir);
  const other = run('/usr/bin/tail', '-f', '/dev/null');
  try {
    // On macOS the look goes by the parents, so there the service is another process here.
    expect(isHeldByUser(before, { terminals: [], ...(process.platform === 'darwin' ? { service: other.pid } : {}) })).toBe(true);
  } finally {
    other.kill('SIGKILL');
  }

  expect(await isUsers(() => run(...HOLDS))).toBe(false);
  expect(await isUsers(() => run('/usr/bin/perl', '-e', LEAVES, ...HOLDS))).toBe(false);
  expect(await isUsers(() => accepted.push(connect(port, '127.0.0.1')))).toBe(false);
  expect(isHeldByUser([], { terminals: [] })).toBe(false);

  // What runs in a terminal the user has opened is theirs, also when its parent has ended.
  const terminal = run('/bin/bash', '-c', '(sleep 0; exec "$@") & wait', 'bash', ...HOLDS);
  nextConnection = Promise.withResolvers<Socket>();
  const inTerminal = await nextConnection.promise;
  const sockets = ownLoopbackPeerSockets(inTerminal.remoteAddress, inTerminal.remotePort, port);
  expect(isHeldByUser(sockets, { terminals: [terminal.pid] })).toBe(true);
  expect(isHeldByUser(sockets, { terminals: [] })).toBe(false);
});

test('macOS: the numbers of the jobs tell what the service has started', () => {
  const process = (name: string, parent: number, job: bigint | undefined, session = 1): ProcessFacts => ({ name, parent, session, job });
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
  const isUsersOne = (ownerPid: number | undefined, service = 100): boolean => isHeldByUser(
    [{ family: 'ipv4', localAddress: '127.0.0.1', localPort: 1, remoteAddress: '127.0.0.1', remotePort: 2, state: 'ESTABLISHED', ownerPid }],
    { terminals: [103], service, darwinProcess: (pid) => processes.get(pid) ?? null },
  );
  expect([200, 103, 104].map((pid) => isUsersOne(pid))).toEqual([true, true, true]);
  expect([100, 101, 102, 300, 400, 999, undefined].map((pid) => isUsersOne(pid))).toEqual(Array<boolean>(7).fill(false));
  expect([502, 503].map((pid) => isUsersOne(pid, 501))).toEqual([true, false]);
});
