import { expect, test } from 'bun:test';
import { remainsEnded, spawnExternalProgram } from './index.ts';

const isRunning = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test('What a program leaves running ends with it, also in a session of its own, and no other process does', async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const stranger = Bun.spawn(['sleep', '300'], { env: { ...env, GOODVIBES_PROGRAM_ID: crypto.randomUUID() } });
  // macOS has no `setsid`
  const ownSession = process.platform === 'linux' ? 'setsid ' : `perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' `;
  const program = spawnExternalProgram(
    ['/bin/sh', '-c', `sleep 300 >/dev/null 2>&1 & echo $!; ${ownSession}sleep 300 >/dev/null 2>&1 & echo $!`],
    { cwd: import.meta.dir, env, driverId: 'claude-code' },
  );
  const left = (await new Response(program.stdout).text()).trim().split('\n').map(Number);
  expect(await program.exited).toBe(0);
  await remainsEnded();
  expect(left.map(isRunning)).toEqual([false, false]);
  expect(isRunning(stranger.pid)).toBe(true);
  stranger.kill();
  await stranger.exited;
});
