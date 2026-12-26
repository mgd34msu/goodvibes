import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { startDaemon, type RunningDaemon } from '@goodvibes/daemon';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import { createLiveSshPolicyEvaluator, runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { parseSshTarget, PYTHON_SSH_TOOL_SHIM, SshToolShimClient } from './ssh-remote.ts';
import {
  buildContextInspectorModal,
  computeContextInspectorMaxScrollBack,
  computeModalBodyHeight,
  contextInspectorHeaderLines,
} from './tui/modals.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { stripAnsi } from './tui/width.ts';

const tmpDirs: string[] = [];
const daemons: RunningDaemon[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeSession(id: string, title = 'R7 Session'): SessionRecord {
  return {
    id,
    projectId: 'proj-r7',
    title,
    driverId: 'native',
    model: 'gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeHarnessClient(
  initialState: ClientRuntimeState,
  callImpl?: (method: string, params: unknown) => Promise<unknown>,
): {
  readonly client: GoodVibesClient;
  readonly state: ClientRuntimeState;
  readonly updateState: (patch: Partial<ClientRuntimeState>) => void;
} {
  let state: ClientRuntimeState = { ...initialState };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<() => void>();

  const client = {
    getState: () => state,
    subscribeEvents: (fn: (env: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    subscribeState: (fn: () => void) => {
      stateListeners.add(fn);
      return () => { stateListeners.delete(fn); };
    },
    loadSessionDetail: async () => {},
    call: async (method: string, params: unknown) => {
      if (callImpl) return callImpl(method, params);
      return {};
    },
  } as unknown as GoodVibesClient;

  return {
    client,
    get state() {
      return state;
    },
    updateState: (patch: Partial<ClientRuntimeState>) => {
      state = { ...state, ...patch };
      for (const fn of stateListeners) fn();
    },
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('ssh live policy and context', () => {
  test('F--1a: createLiveSshPolicyEvaluator + SshToolShimClient immediately enforce mid-session never-run & deny rules and fail closed on RPC failure', async () => {
    const dir = makeTmpDir('gv-r7-ssh-live-');
    writeFileSync(join(dir, 'sample.txt'), 'hello-r7\n', 'utf8');
    const pythonBin = Bun.which('python3');
    expect(pythonBin).not.toBeNull();

    const daemon = await startDaemon({ dataDir: dir, port: 0 });
    daemons.push(daemon);

    const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    await client.connect();
    try {
      const evaluateSshPolicy = createLiveSshPolicyEvaluator(client);
      const sshClient = new SshToolShimClient(
        parseSshTarget(`devbox:${dir}`),
        async (tool, params) => {
          const risk =
            tool === 'read' || tool === 'find' || tool === 'grep'
              ? 'read'
              : tool === 'write' || tool === 'edit' || tool === 'multi_edit'
                ? 'write'
                : 'exec';
          const cmd = typeof params['command'] === 'string' ? params['command'] : undefined;
          const dec = await evaluateSshPolicy({
            sessionId: 'sess-r7-ssh',
            toolName: `ssh.${tool}`,
            riskClass: risk,
            summary: `SSH remote ${tool}`,
            workspaceRoot: dir,
            mode: 'just-vibes',
            ...(cmd ? { command: cmd } : {}),
          });
          if (dec.action === 'deny') return { allowed: false, reason: dec.reason };
          return { allowed: true };
        },
        {
          cwd: dir,
          spawnImpl: () =>
            spawnContainedProcess([pythonBin!, '-u', '-c', PYTHON_SSH_TOOL_SHIM], {
              cwd: dir,
              sandboxPolicy: 'host',
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
            }),
        },
      );

      await sshClient.start();
      try {
        // 1. Initially allowed before mid-session rules are added
        const okBefore = (await sshClient.invokeTool('exec', { command: 'echo live-token-1' })) as { stdout: string };
        expect(okBefore.stdout.trim()).toBe('live-token-1');
        const readBefore = (await sshClient.invokeTool('read', { path: 'sample.txt' })) as { lines: string[] };
        expect(readBefore.lines).toEqual(['hello-r7', '']);

        // 2. Mid-session `permissions.neverRun.add` immediately blocks subsequent matching exec calls
        await client.call('permissions.neverRun.add', { pattern: 'forbidden-r7' });
        await expect(
          sshClient.invokeTool('exec', { command: 'echo forbidden-r7' }),
        ).rejects.toThrow(/denied locally|never-run/i);

        // 3. Mid-session `permissions.rules.add` deny on `ssh.read` immediately blocks `read`
        await client.call('permissions.rules.add', {
          scope: 'workspace',
          action: 'deny',
          toolName: 'ssh.read',
          workspaceRoot: dir,
        });
        await expect(
          sshClient.invokeTool('read', { path: 'sample.txt' }),
        ).rejects.toThrow(/denied locally/i);

        // 4. Mid-session `permissions.rules.add` deny on base `exec` also blocks `ssh.exec`
        await client.call('permissions.rules.add', {
          scope: 'workspace',
          action: 'deny',
          toolName: 'exec',
          workspaceRoot: dir,
        });
        await expect(
          sshClient.invokeTool('exec', { command: 'echo harmless-cmd' }),
        ).rejects.toThrow(/denied locally/i);
      } finally {
        await sshClient.close();
      }
    } finally {
      client.disconnect();
    }

    // 5. RPC failure fails CLOSED with exact reason and never invokes the remote shim
    const failingEvaluator = createLiveSshPolicyEvaluator({
      call: async () => {
        throw new Error('daemon socket closed');
      },
    });
    const failedDecision = await failingEvaluator({
      sessionId: 'sess-r7-fail',
      toolName: 'ssh.exec',
      riskClass: 'exec',
      summary: 'SSH remote exec',
      workspaceRoot: dir,
      mode: 'just-vibes',
      command: 'echo should-fail-closed',
    });
    expect(failedDecision).toMatchObject({
      action: 'deny',
      reason: 'Failed to refresh SSH policy state',
    });

    // Malformed RPC payload also fails closed
    const malformedEvaluator = createLiveSshPolicyEvaluator({
      call: async () => ({ unexpected: true }) as never,
    });
    const malformedDecision = await malformedEvaluator({
      sessionId: 'sess-r7-fail',
      toolName: 'ssh.exec',
      riskClass: 'exec',
      summary: 'SSH remote exec',
      workspaceRoot: dir,
      mode: 'just-vibes',
      command: 'echo should-fail-closed',
    });
    expect(malformedDecision).toMatchObject({
      action: 'deny',
      reason: 'Failed to refresh SSH policy state',
    });
  });

  test('F--1b: end-to-end `runCli --ssh` immediately blocks `!cmd` after mid-session `/permissions never-run add` and `/rules add deny`', async () => {
    const dir = makeTmpDir('gv-r7-ssh-cli-');
    const pythonBin = Bun.which('python3');
    expect(pythonBin).not.toBeNull();

    const stdinStream = new PassThrough();
    let stdoutBuf = '';
    let stderrBuf = '';

    const waitForPromptCount = async (minCount: number): Promise<void> => {
      await new Promise<void>((resolveReady) => {
        const check = (): void => {
          const count = (stdoutBuf.match(/gv> /g) ?? []).length;
          if (count >= minCount) {
            resolveReady();
          } else {
            setImmediate(check);
          }
        };
        setImmediate(check);
      });
    };

    const cliPromise = runCli({
      argv: ['--ssh', `devbox:${dir}`, '--no-alt-screen', '--accessible', '--just-vibes'],
      cwd: dir,
      isTty: true,
      stdin: stdinStream,
      stdout: (chunk) => { stdoutBuf += chunk; },
      stderr: (chunk) => { stderrBuf += chunk; },
      standaloneDaemonOptions: { dataDir: dir, dbPath: ':memory:', writeDiscoveryFile: false },
      sshSpawnImpl: () =>
        spawnContainedProcess([pythonBin!, '-u', '-c', PYTHON_SSH_TOOL_SHIM], {
          cwd: dir,
          sandboxPolicy: 'host',
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        }),
    });

    await waitForPromptCount(1);

    // 1. Direct `!!cmd` executes via SSH shim initially
    stdinStream.write('!!echo ssh-before-r7\n');
    await waitForPromptCount(2);
    expect(stripAnsi(stdoutBuf)).toContain('ssh-before-r7');

    // 2. Mid-session `/permissions never-run add` blocks subsequent `!!cmd` immediately
    stdinStream.write('/permissions never-run add poison-r7-token\n');
    await waitForPromptCount(3);
    expect(stripAnsi(stdoutBuf)).toContain('Added hard-deny never-run pattern "poison-r7-token"');

    const outBeforeNeverRun = stdoutBuf.length;
    const errBeforeNeverRun = stderrBuf.length;
    stdinStream.write('!!echo poison-r7-token\n');
    await waitForPromptCount(4);
    expect(stripAnsi(stdoutBuf.slice(outBeforeNeverRun))).not.toContain('poison-r7-token');
    expect(stripAnsi(stderrBuf.slice(errBeforeNeverRun))).toContain('SSH policy denied exec');

    // 3. Mid-session `/rules add deny ssh.exec` blocks all subsequent `!!cmd` immediately
    stdinStream.write('/rules add deny ssh.exec\n');
    await waitForPromptCount(5);
    expect(stripAnsi(stdoutBuf)).toContain('Added deny rule for "ssh.exec"');

    const outBeforeRuleDeny = stdoutBuf.length;
    const errBeforeRuleDeny = stderrBuf.length;
    stdinStream.write('!!echo after-rule-r7\n');
    await waitForPromptCount(6);
    expect(stripAnsi(stdoutBuf.slice(outBeforeRuleDeny))).not.toContain('after-rule-r7');
    expect(stripAnsi(stderrBuf.slice(errBeforeRuleDeny))).toContain('SSH policy denied exec');

    stdinStream.write('/exit\n');
    stdinStream.end();
    const exitCode = await cliPromise;
    expect(exitCode).toBe(0);
  });

  test('F--1: Context Inspector maxScrollBack matches identically for <80% (3 headers) vs >=80% (4 headers) with zero dead Down keypress', async () => {
    // 1. Direct helper & modal parity check across <80% and >=80%
    expect(contextInspectorHeaderLines(false)).toBe(3);
    expect(contextInspectorHeaderLines(true)).toBe(4);
    const rows = 20;
    const maxBodyRows = computeModalBodyHeight(rows);
    expect(computeContextInspectorMaxScrollBack(25, maxBodyRows, false)).toBe(25 - Math.max(1, maxBodyRows - 3));
    expect(computeContextInspectorMaxScrollBack(25, maxBodyRows, true)).toBe(25 - Math.max(1, maxBodyRows - 4));

    const smallMsgs = Array.from({ length: 25 }, (_, i) => ({
      role: 'user' as const,
      label: `msg-${i + 1}`,
      tokens: 100,
    }));
    const lowMax = computeContextInspectorMaxScrollBack(smallMsgs.length, maxBodyRows, false);
    const lowAtTop = buildContextInspectorModal({
      messages: smallMsgs,
      contextWindow: 128_000,
      systemTokens: 1_200,
      toolSchemaTokens: 440,
      scrollBack: lowMax,
      cols: 90,
      rows,
    });
    const lowAtTopText = stripAnsi(lowAtTop.lines.map((l) => l.map((c) => c.char).join('')).join('\n'));
    expect(lowAtTopText).toContain('#1 [user] msg-1');
    expect(lowAtTopText).not.toContain('More than 80% is used');

    const highMsgs = Array.from({ length: 25 }, (_, i) => ({
      role: 'user' as const,
      label: `heavy-${i + 1}`,
      tokens: 4_500,
    }));
    const highMax = computeContextInspectorMaxScrollBack(highMsgs.length, maxBodyRows, true);
    expect(highMax).toBe(lowMax + 1);
    const highAtTop = buildContextInspectorModal({
      messages: highMsgs,
      contextWindow: 128_000,
      systemTokens: 1_200,
      toolSchemaTokens: 440,
      scrollBack: highMax,
      cols: 90,
      rows,
    });
    const highAtTopText = stripAnsi(highAtTop.lines.map((l) => l.map((c) => c.char).join('')).join('\n'));
    expect(highAtTopText).toContain('#1 [user] heavy-1');
    expect(highAtTopText).toContain('More than 80% is used');

    // 2. Full-screen session-loop test: press Up past top, then press Down ONCE -> MUST immediately advance by 1 row (zero dead Down keypress!) for BOTH <80% and >=80%
    const verifyNoDeadDownKeypress = async (heavy: boolean): Promise<void> => {
      const dir = makeTmpDir('gv-r7-ctx-modal-');
      const sess = makeFakeSession(`sess-r7-ctx-${heavy ? 'high' : 'low'}`);
      const pad = heavy ? 'x'.repeat(18_000) : 'short';
      const sessionMsgs = Array.from({ length: 25 }, (_, i) => ({
        id: `m-${i + 1}`,
        sessionId: sess.id,
        role: 'user' as const,
        content: `item-${i + 1} ${pad}`,
        deliveryState: 'sent' as const,
        createdAt: Date.now() + i,
        updatedAt: Date.now() + i,
      }));
      const harness = makeHarnessClient({
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        sessions: [sess],
        messagesBySession: { [sess.id]: sessionMsgs },
      }, async (method) => (method === 'session.contextUse'
        ? { model: 'gpt-5', contextWindow: 128_000, usedTokens: heavy ? 110_000 : 2_000, toolTokens: 440 }
        : {}));

      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const readyPromise = new Promise<void>((r) => { readyResolve = r; });
      const cmds = createBuiltinSlashCommands();

      const loopPromise = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'plain',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        toolCount: 4,
        initialHistory: [],
        commands: cmds,
        slashMap: buildSlashCommandMap(cmds),
        getEffectiveTheme: () => resolveTuiTheme('plain'),
        executeLine: async () => {},
        writeStdout: () => {},
        getSize: () => ({ cols: 100, rows: 20 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; readyResolve(); },
      });
      await readyPromise;

      const modalPromise = ctrl!.openWorkspaceModal('context');
      await flushMicrotasks();

      const readModalText = (): string => {
        const frame = ctrl!.getLastFrame()!;
        const lines: string[] = [];
        for (let y = 0; y < frame.grid.height; y += 1) {
          let row = '';
          for (let x = 0; x < frame.grid.width; x += 1) {
            row += frame.grid.getCell(x, y)?.char ?? ' ';
          }
          lines.push(row);
        }
        return lines.join('\n');
      };

      // Verify initial render shows warning iff heavy (>= 80%)
      const initialText = readModalText();
      if (heavy) {
        expect(initialText).toContain('More than 80% is used');
      } else {
        expect(initialText).not.toContain('More than 80% is used');
      }
      expect(initialText).toContain('#25 [user] item-25');

      // Press Up 40 times (well past maxScrollBack)
      for (let i = 0; i < 40; i += 1) {
        ctrl!.feedInput('\x1b[A');
      }
      const atTopText = readModalText();
      expect(atTopText).toContain('#1 [user] item-1');
      expect(atTopText).not.toContain('#25 [user] item-25');

      // Press Down ONCE -> MUST immediately scroll #1 out of view (zero dead keypress!)
      ctrl!.feedInput('\x1b[B');
      const afterOneDownText = readModalText();
      expect(afterOneDownText).not.toContain('#1 [user] item-1');
      expect(afterOneDownText).toContain('#2 [user] item-2');

      // Close modal & exit cleanly
      ctrl!.feedInput('\x1b');
      await modalPromise;
      ctrl!.exit();
      await loopPromise;
    };

    await verifyNoDeadDownKeypress(false);
    await verifyNoDeadDownKeypress(true);
  });
});
