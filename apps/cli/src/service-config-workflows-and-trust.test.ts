import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  createInitialClientState,
  GoodVibesClient,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { parseCliArgs } from './cli/args-parse.ts';
import { createDaemonSessionLifecycleState } from './cli/cmd-daemon-relay.ts';
import { prepareSessionAndMaybeRunHeadless } from './cli/cmd-run.ts';
import { NativeConversationIntakeJournal } from './intake-journal.ts';
import { generateServiceConfig, handleExtendedSubcommand } from './subcommands.ts';
import { TypedAhead } from './tui/key-input-buffer.ts';

class StubCliClient extends GoodVibesClient {
  readonly calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
  private readonly stubState: ClientRuntimeState;
  private readonly handler: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;

  constructor(
    handler: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown,
    stateOverrides?: Partial<ClientRuntimeState>,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws', reconnect: false });
    this.handler = handler;
    this.stubState = {
      ...createInitialClientState(),
      connection: 'connected',
      ...stateOverrides,
    };
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override subscribeState(): () => void {
    return () => {};
  }

  override subscribeEvents(): () => void {
    return () => {};
  }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const rec = params ?? {};
    this.calls.push({ method, params: rec });
    return (await this.handler(method, rec)) as T;
  }
}

describe('CLI service GOODVIBES_SUPERVISED, non-blocking workflows run, and workspace trust flows', () => {
  test('generateServiceConfig sets GOODVIBES_SUPERVISED=1 for both systemd and launchd', () => {
    const systemd = generateServiceConfig('systemd', '/usr/local/bin/goodvibes-daemon');
    expect(systemd).toContain('Environment=GOODVIBES_SUPERVISED=1');

    const launchd = generateServiceConfig('launchd', '/usr/local/bin/goodvibes-daemon');
    expect(launchd).toContain('<key>EnvironmentVariables</key>');
    expect(launchd).toContain('<key>GOODVIBES_SUPERVISED</key>');
    expect(launchd).toContain('<string>1</string>');
  });

  test('goodvibes workflows run defaults to non-blocking workflows.start and --wait polls workflows.runDetail without 30s RPC timeout', async () => {
    let detailPolls = 0;
    const client = new StubCliClient((method, params) => {
      if (method === 'workflows.start') {
        return { runId: 'run_async_1', workflowId: params['workflowId'], status: 'running' };
      }
      if (method === 'workflows.runDetail') {
        detailPolls += 1;
        return {
          runId: String(params['runId']),
          workflowId: 'nightly',
          status: detailPolls >= 2 ? 'completed' : 'running',
        };
      }
      return {};
    });

    // Default: `goodvibes workflows run nightly` -> workflows.start (returns immediately)
    const parsedAsync = parseCliArgs(['workflows', 'run', 'nightly']);
    expect(parsedAsync.parseError).toBeUndefined();
    expect(parsedAsync.command).toBe('workflows');
    let out1 = '';
    const code1 = await handleExtendedSubcommand({
      command: parsedAsync.command,
      subArgs: parsedAsync.subArgs,
      output: parsedAsync.output,
      cwd: '/tmp/repo',
      client,
      out: (s) => { out1 += s; },
      errOut: () => {},
    });
    expect(code1).toBe(0);
    expect(client.calls[0]).toEqual({ method: 'workflows.start', params: { workflowId: 'nightly', from: { cwd: '/tmp/repo' } } });
    // Not on a terminal: a script goes on reading JSON without --json
    expect(JSON.parse(out1)).toEqual({ runId: 'run_async_1', workflowId: 'nightly', status: 'running' });

    // Explicit `--wait`: `goodvibes workflows run nightly --wait` -> workflows.start + workflows.runDetail polling (never blocking workflows.run!)
    const parsedWait = parseCliArgs(['workflows', 'run', 'nightly', '--wait']);
    expect(parsedWait.parseError).toBeUndefined();
    let out2 = '';
    const code2 = await handleExtendedSubcommand({
      command: parsedWait.command,
      subArgs: parsedWait.subArgs,
      output: parsedWait.output,
      cwd: '/tmp/repo',
      client,
      out: (s) => { out2 += s; },
      errOut: () => {},
    });
    expect(code2).toBe(0);
    expect(client.calls.some((c) => c.method === 'workflows.run')).toBe(false);
    expect(client.calls.some((c) => c.method === 'workflows.runDetail' && c.params['runId'] === 'run_async_1')).toBe(true);
    expect(out2).toContain('completed');

    // `--wait` before workflowId also works
    detailPolls = 1;
    const parsedWaitFirst = parseCliArgs(['workflows', 'run', '--wait', 'nightly']);
    expect(parsedWaitFirst.parseError).toBeUndefined();
    const code3 = await handleExtendedSubcommand({
      command: parsedWaitFirst.command,
      subArgs: parsedWaitFirst.subArgs,
      output: parsedWaitFirst.output,
      cwd: '/tmp/repo',
      client,
      out: () => {},
      errOut: () => {},
    });
    expect(code3).toBe(0);

    // `--wait` on a non-workflows command is rejected cleanly
    const invalidWait = parseCliArgs(['status', '--wait']);
    expect(invalidWait.parseError).toContain('--wait');
  });

  test('goodvibes trust and untrust subcommands call workspace.trust.set with resolved paths', async () => {
    const client = new StubCliClient((method, params) => {
      if (method === 'workspace.trust.set') {
        const trusted = Boolean(params['trusted']);
        return {
          path: String(params['path']),
          trusted,
          status: trusted ? 'trusted' : 'untrusted',
          decidedAt: 123,
          ...(trusted ? { promotedSkills: 2 } : { demotedSkills: 2 }),
        };
      }
      return {};
    });

    const parsedTrust = parseCliArgs(['trust', 'subrepo']);
    expect(parsedTrust.command).toBe('trust');
    let trustOut = '';
    const codeTrust = await handleExtendedSubcommand({
      command: parsedTrust.command,
      subArgs: parsedTrust.subArgs,
      output: parsedTrust.output,
      cwd: '/tmp/base',
      client,
      out: (s) => { trustOut += s; },
      errOut: () => {},
    });
    expect(codeTrust).toBe(0);
    expect(client.calls[0]).toEqual({
      method: 'workspace.trust.set',
      params: { path: '/tmp/base/subrepo', trusted: true },
    });
    expect(trustOut).toBe('GoodVibes trusts this folder now: /tmp/base/subrepo. Its skills are on (2).\n');

    const parsedUntrust = parseCliArgs(['untrust']);
    expect(parsedUntrust.command).toBe('untrust');
    let untrustOut = '';
    const codeUntrust = await handleExtendedSubcommand({
      command: parsedUntrust.command,
      subArgs: parsedUntrust.subArgs,
      output: parsedUntrust.output,
      cwd: '/tmp/base',
      client,
      out: (s) => { untrustOut += s; },
      errOut: () => {},
    });
    expect(codeUntrust).toBe(0);
    expect(client.calls[1]).toEqual({
      method: 'workspace.trust.set',
      params: { path: '/tmp/base', trusted: false },
    });
    expect(untrustOut).toContain("GoodVibes doesn't trust this folder any more: /tmp/base");
  });

  test('prepareSessionAndMaybeRunHeadless honors --trust flag and never hangs without --trust', async () => {
    const sess: SessionRecord = {
      id: 'sess_1',
      projectId: 'proj_1',
      title: 'Test',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const makeClient = () =>
      new StubCliClient((method) => {
        if (method === 'project.upsert') return { id: 'proj_1' };
        if (method === 'session.create') return sess;
        if (method === 'workspace.trust.set') return { path: '/tmp/proj', trusted: true, status: 'trusted', decidedAt: 1 };
        return {};
      });

    const snapshot = {
      cursor: 0,
      permissionMode: 'ask' as const,
      defaultDriver: 'native' as const,
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [],
      approvals: [],
      fleet: [],
      previews: [],
    };

    const tmpDataDir = mkdtempSync(join(tmpdir(), 'gv-cli-trust-run-'));
    const intakeJournal = new NativeConversationIntakeJournal(tmpDataDir);
    const baseIntakePrep = {
      kind: 'ready' as const,
      intakeJournal,
      tryBuildLocalIntakeBinding: async () => ({
        ok: true as const,
        binding: {
          endpoint: 'http://127.0.0.1:4878',
          projectId: 'proj_1',
          workspace: '/tmp/proj',
          principalId: 'owner',
        },
      }),
      resolvedRunPrompt: '',
      parsedSchemaObj: undefined,
      resumedIntakeRecord: undefined,
      resolvedIntakeBinding: undefined,
      explicitResumeSessionId: undefined,
    };

    // A start on a terminal in a folder nobody has decided about yet. Of several typed texts, each comes when the question is asked.
    const startAtQuestion = async (argv: string[], typed: string | string[], typedEarlier?: string) => {
      const atQuestion = [typed].flat();
      const typeNext = () => stdin.write(atQuestion.shift() ?? '');
      const parsed = parseCliArgs(argv);
      const client = new StubCliClient((method) => {
        if (method === 'workspace.trust.status') return { path: '/tmp/proj', status: 'unknown', trusted: false };
        if (method === 'project.upsert') return { id: 'proj_1' };
        if (method === 'session.create') return sess;
        return {};
      });
      const stdin = Object.assign(new PassThrough(), { isTTY: true });
      let typedAhead: TypedAhead | undefined;
      if (typedEarlier === undefined) {
        typeNext();
      } else {
        typedAhead = new TypedAhead(stdin, () => {});
        const arrives = once(stdin, 'data');
        stdin.write(typedEarlier);
        await arrives;
      }
      let printed = '';
      const result = await prepareSessionAndMaybeRunHeadless({
        parsed,
        options: { argv, cwd: '/tmp/proj', isTty: true, stdin },
        cwd: '/tmp/proj',
        dataDir: tmpDataDir,
        wsUrl: 'ws://127.0.0.1:4878/ws',
        activeClient: client,
        snapshot,
        lifecycle: createDaemonSessionLifecycleState(),
        intakePrep: { ...baseIntakePrep, parsed },
        typedAhead,
        out: (s) => {
          printed += s;
          if (typedAhead && s.endsWith('? [Y/n] ')) typeNext();
        },
        errOut: () => {},
      });
      return { result, printed, calls: client.calls, forTheChat: typedAhead?.handOver() };
    };

    try {
      // Leaving at the question makes no project, no session and sets no level.
      const left = await startAtQuestion(['--yolo'], '\u0003');
      expect(left.printed).toContain('Do you trust the folder /tmp/proj? [Y/n]');
      expect(left.result).toEqual({ kind: 'exit', exitCode: 130 });
      expect(left.calls.map((c) => c.method)).toEqual(['workspace.trust.status']);

      // YOLO is only for a trusted folder; any other level counts either way.
      const levelsSet = (started: { readonly calls: readonly { readonly method: string; readonly params: unknown }[] }) =>
        started.calls.filter((c) => c.method === 'session.setOverrides').map((c) => c.params);
      for (const flags of [['--yolo'], ['--autonomy', 'yolo']]) {
        const refused = await startAtQuestion(flags, 'n\n');
        expect(refused.calls).toContainEqual({ method: 'workspace.trust.set', params: { path: '/tmp/proj', trusted: false } });
        expect(levelsSet(refused)).toEqual([]);
        expect(refused.result).toMatchObject({
          kind: 'interactive',
          activeAutonomyLevel: undefined,
          activeModeOverride: undefined,
          startNote: expect.stringContaining('This folder is not trusted, so YOLO is not used.'),
        });
      }
      expect(levelsSet(await startAtQuestion(['--yolo'], 'y\n'))).toMatchObject([{ sessionId: sess.id, permissionMode: 'yolo' }]);
      const refusedAtMax = await startAtQuestion(['--autonomy', 'max'], 'n\n');
      expect(levelsSet(refusedAtMax)).toMatchObject([{ sessionId: sess.id, autonomyLevel: 'max' }]);
      expect(refusedAtMax.result).not.toHaveProperty('startNote');

      // A message typed or pasted during the start or at the question is no answer: it reaches the chat, in the order in which it was typed.
      const early = await startAtQuestion([], ['yes please\r', 'y\rthird'], 'first\r\x1b[200~two\rlines\x1b[201~');
      expect(early.calls.filter(({ method }) => method === 'workspace.trust.set')).toEqual([
        { method: 'workspace.trust.set', params: { path: '/tmp/proj', trusted: true } },
      ]);
      expect(early.forTheChat).toBe('first\r\x1b[200~two\rlines\x1b[201~yes please\rthird');

      const trusted = await startAtQuestion(['--trust'], '');
      expect(trusted.printed).not.toContain('Do you trust');

      // With --trust: calls workspace.trust.set({ path: cwd, trusted: true })
      const parsedWithTrust = parseCliArgs(['--trust']);
      const clientWithTrust = makeClient();
      const res1 = await prepareSessionAndMaybeRunHeadless({
        parsed: parsedWithTrust,
        options: { argv: ['--trust'], cwd: '/tmp/proj' },
        cwd: '/tmp/proj',
        dataDir: tmpDataDir,
        wsUrl: 'ws://127.0.0.1:4878/ws',
        activeClient: clientWithTrust,
        snapshot,
        lifecycle: createDaemonSessionLifecycleState(),
        intakePrep: { ...baseIntakePrep, parsed: parsedWithTrust },
        out: () => {},
        errOut: () => {},
      });
      expect(res1.kind).toBe('interactive');
      expect(clientWithTrust.calls.some((c) => c.method === 'workspace.trust.set' && c.params['trusted'] === true)).toBe(true);

      // Without --trust: does NOT call workspace.trust.set and does NOT block
      const parsedNoTrust = parseCliArgs([]);
      const clientNoTrust = makeClient();
      const res2 = await prepareSessionAndMaybeRunHeadless({
        parsed: parsedNoTrust,
        options: { argv: [], cwd: '/tmp/proj' },
        cwd: '/tmp/proj',
        dataDir: tmpDataDir,
        wsUrl: 'ws://127.0.0.1:4878/ws',
        activeClient: clientNoTrust,
        snapshot,
        lifecycle: createDaemonSessionLifecycleState(),
        intakePrep: { ...baseIntakePrep, parsed: parsedNoTrust },
        out: () => {},
        errOut: () => {},
      });
      expect(res2.kind).toBe('interactive');
      expect(clientNoTrust.calls.some((c) => c.method === 'workspace.trust.set')).toBe(false);
    } finally {
      rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });
});
