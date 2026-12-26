import { describe, expect, test } from 'bun:test';
import type { ProgramSetup } from '@goodvibes/contracts';
import type { AgentDriver } from './index.ts';
import { ProgramSetups, type FoundProgram, type ProgramInstaller, type ProgramSetupHost } from './program-setup.ts';

const CLAUDE = 'claude-code';

/** A program that is installed, updated and fetched only in these variables. */
function setups(input: {
  installed?: string;
  newest?: string;
  /** What the installer and the updater leave behind. */
  readonly afterRun?: string;
  readonly exitCode?: number;
  readonly working?: number;
  readonly hasOwnCopy?: boolean;
}) {
  const state = { version: input.installed, isOwnCopy: false, ran: [] as string[], wasHeld: false, changes: 0 };
  let service: ProgramSetups;
  const installer: ProgramInstaller = {
    name: 'Claude Code',
    binary: 'claude',
    command: 'install it',
    env: () => ({}),
    find: async (): Promise<FoundProgram | undefined> => (
      state.version ? { path: '/bin/sh', version: state.version, isOwnCopy: state.isOwnCopy } : undefined
    ),
    updateWay: async () => ({ argv: ['claude', 'update'], runsHere: true, updater: 'claude', newest: async () => input.newest }),
    forget: () => {},
    ...(input.hasOwnCopy ? {
      ownCopy: {
        newest: async () => input.newest,
        fetch: async () => { Object.assign(state, { version: input.newest, isOwnCopy: true }); },
        remove: () => {},
      },
    } : {}),
  };
  const host: ProgramSetupHost = {
    closeIdle: async () => input.working ?? 0,
    changed: () => { state.changes += 1; },
    mayLookForUpdates: () => true,
    forbidden: () => undefined,
    run: async (argv) => {
      state.ran.push(argv.at(-1) ?? '');
      state.wasHeld = service.busy(CLAUDE) !== undefined;
      state.version = input.afterRun ?? state.version;
      return { exitCode: input.exitCode ?? 0, stdout: 'Working\n', stderr: input.exitCode ? 'npm error EACCES: permission denied\n' : '' };
    },
  };
  service = new ProgramSetups(() => ({ installer }) as Partial<AgentDriver> as AgentDriver, host);
  const ended = async (begin: () => Promise<ProgramSetup>): Promise<string> => {
    let { job } = await begin();
    while (job?.status === 'running') {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      job = (await service.read(CLAUDE))?.job;
    }
    return `${job?.status}: ${job?.message}`;
  };
  return {
    service,
    state,
    install: () => ended(() => service.install(CLAUDE)),
    update: () => ended(() => service.update(CLAUDE)),
  };
}

describe('installing and updating a program', () => {
  test("GoodVibes fetches a copy when the model provider's own installer leaves nothing that works", async () => {
    const plain = setups({ afterRun: '2.0.0' });
    expect(await plain.install()).toBe('done: Claude Code 2.0.0 is installed.');
    expect(await plain.install()).toBe('done: Claude Code 2.0.0 is installed already.');
    expect(plain.state.ran).toEqual(['install it']);

    const without = setups({ exitCode: 3 });
    expect(await without.install()).toBe('failed: The installer ended with exit code 3: npm error EACCES: permission denied. To see why, run it in a terminal: install it');
    const fallback = setups({ exitCode: 3, newest: '2.1.0', hasOwnCopy: true });
    expect(await fallback.install()).toBe('done: Claude Code 2.1.0 is installed.');
    expect(await fallback.service.read(CLAUDE)).toMatchObject({ isOwnCopy: true, isBehind: false, installed: true });
  });

  test('an update holds back new starts, and nothing is touched while a conversation is at work', async () => {
    const free = setups({ installed: '2.0.0', newest: '2.1.0', afterRun: '2.1.0' });
    expect(await free.service.read(CLAUDE)).toMatchObject({ isBehind: true, newestVersion: '2.1.0' });
    expect(await free.update()).toBe('done: Claude Code is version 2.1.0 now.');
    expect(free.state).toMatchObject({ wasHeld: true, changes: 1 });
    expect(free.service.busy(CLAUDE)).toBeUndefined();

    const working = setups({ installed: '2.0.0', newest: '2.1.0', afterRun: '2.1.0', working: 2 });
    expect(await working.update()).toBe('failed: Claude Code is at work in 2 conversations. Try again when that is done.');
    expect(working.state).toMatchObject({ ran: [], changes: 0 });
    expect(working.service.busy(CLAUDE)).toBeUndefined();
  });

  test('an update that fails or changes nothing says so', async () => {
    expect(await setups({ installed: '2.0.0', newest: '2.1.0', exitCode: 1 }).update())
      .toBe('failed: The update failed: npm error EACCES: permission denied');
    expect(await setups({ installed: '2.0.0', newest: '2.1.0' }).update())
      .toBe('failed: The update ran, but Claude Code is still version 2.0.0.');
    expect(await setups({ installed: '2.1.0', newest: '2.1.0' }).update())
      .toBe('done: Claude Code 2.1.0 is the newest version.');
  });
});
