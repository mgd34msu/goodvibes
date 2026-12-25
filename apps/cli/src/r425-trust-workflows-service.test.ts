import { describe, expect, test } from 'bun:test';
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
import { runInteractiveCliSession } from './cli/cmd-interactive.ts';
import { prepareSessionAndMaybeRunHeadless } from './cli/cmd-run.ts';
import { createSwitchableGoodVibesClient } from './cli-hosts.ts';
import { NativeConversationIntakeJournal } from './intake-journal.ts';
import { generateServiceConfig, handleExtendedSubcommand } from './subcommands.ts';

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
    expect(out1).toContain('run_async_1');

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
    expect(trustOut).toContain('Trusted workspace /tmp/base/subrepo');
    expect(trustOut).toContain('2 repo-local skill(s) activated');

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
    expect(untrustOut).toContain('Marked workspace /tmp/base as untrusted');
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

    try {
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

  test('interactive CLI prompts once on TTY for an unseen folder and skips prompt when --trust is set', async () => {
    const sess: SessionRecord = {
      id: 'sess_tty_1',
      projectId: 'proj_tty_1',
      title: 'Interactive',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const snapshot = {
      cursor: 0,
      permissionMode: 'ask' as const,
      defaultDriver: 'native' as const,
      providerDrivers: {},
      drivers: [],
      projects: [],
      sessions: [sess],
      approvals: [],
      fleet: [],
      previews: [],
    };

    const client = new StubCliClient((method, params) => {
      if (method === 'workspace.trust.status') {
        return { path: String(params['path']), status: 'unknown', trusted: false };
      }
      if (method === 'workspace.trust.set') {
        return { path: String(params['path']), trusted: Boolean(params['trusted']), status: params['trusted'] ? 'trusted' : 'untrusted', decidedAt: 1 };
      }
      if (method === 'settings.get') return { value: null };
      if (method === 'tools.list') return { tools: [] };
      return {};
    });

    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    // First line answers the trust prompt ('n'), then EOF exits the inline REPL cleanly
    stdin.end('n\n');
    let outText = '';
    const switchable = createSwitchableGoodVibesClient(client);

    const exitCode = await runInteractiveCliSession({
      options: {
        argv: ['--no-alt-screen'],
        isTty: true,
        stdin,
        stdout: (s) => { outText += s; },
      },
      parsed: parseCliArgs(['--no-alt-screen']),
      cwd: '/tmp/unseen-repo',
      dataDir: '/tmp/gv-cli-test-data',
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: undefined,
      switchableClient: switchable,
      activeClient: switchable.client,
      snapshot,
      lifecycle: createDaemonSessionLifecycleState(),
      project: { id: 'proj_tty_1', path: '/tmp/unseen-repo' },
      session: sess,
      activeAutonomyLevel: undefined,
      activeModeOverride: undefined,
      out: (s) => { outText += s; },
      errOut: () => {},
    });

    expect(exitCode).toBe(0);
    expect(outText).toContain('Trust workspace /tmp/unseen-repo? [Y/n]');
    expect(
      client.calls.some(
        (c) => c.method === 'workspace.trust.set' && c.params['path'] === '/tmp/unseen-repo' && c.params['trusted'] === false,
      ),
    ).toBe(true);

    // Passing --trust skips the interactive prompt completely
    const clientTrusted = new StubCliClient((method, params) => {
      if (method === 'workspace.trust.status') {
        return { path: String(params['path']), status: 'unknown', trusted: false };
      }
      if (method === 'settings.get') return { value: null };
      if (method === 'tools.list') return { tools: [] };
      return {};
    });
    const stdin2 = new PassThrough();
    stdin2.end('');
    let outText2 = '';
    const switchable2 = createSwitchableGoodVibesClient(clientTrusted);
    const exitCode2 = await runInteractiveCliSession({
      options: {
        argv: ['--no-alt-screen', '--trust'],
        isTty: true,
        stdin: stdin2,
        stdout: (s) => { outText2 += s; },
      },
      parsed: parseCliArgs(['--no-alt-screen', '--trust']),
      cwd: '/tmp/unseen-repo',
      dataDir: '/tmp/gv-cli-test-data',
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: undefined,
      switchableClient: switchable2,
      activeClient: switchable2.client,
      snapshot,
      lifecycle: createDaemonSessionLifecycleState(),
      project: { id: 'proj_tty_1', path: '/tmp/unseen-repo' },
      session: sess,
      activeAutonomyLevel: undefined,
      activeModeOverride: undefined,
      out: (s) => { outText2 += s; },
      errOut: () => {},
    });
    expect(exitCode2).toBe(0);
    expect(outText2).not.toContain('Trust workspace');
    expect(clientTrusted.calls.some((c) => c.method === 'workspace.trust.status')).toBe(false);
  });
});
