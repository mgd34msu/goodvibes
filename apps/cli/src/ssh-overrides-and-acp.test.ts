import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { startDaemon } from '@goodvibes/daemon';
import type { AgentDriver } from '@goodvibes/driver-core';
import { runContained, spawnContainedProcess } from '@goodvibes/sandbox';
import {
  CodeIndexStore,
  createBuiltinCoreTools,
  createCodebaseTools,
  createCodemodeTools,
  ToolRegistry,
} from '@goodvibes/tools-core';
import { runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import {
  installSshToolOverrides,
  parseSshTarget,
  sshToolProgram,
  SshToolShimClient,
} from './ssh-remote.ts';
import { followEvent } from './test-live-state.ts';
import { InlineViewportRenderer } from './tui/accessible.ts';
import { stringToLine } from './tui/cell-grid.ts';
import { ComposerBuffer } from './tui/composer.ts';
import { buildScreenFrame } from './tui/compositor.ts';
import {
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildOnboardingWizardModal,
  type OnboardingField,
} from './tui/modals.ts';
import { probeTerminalPalette } from './tui/palette-probe.ts';
import {
  renderAgentCockpitPane,
  renderApprovalCard,
  renderQueuedTray,
  renderStatusBar,
  renderToolCard,
} from './tui/renderer.ts';
import { SelectionManager } from './tui/selection-clipboard.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { stripAnsi } from './tui/width.ts';
import { paintWorkTree } from './tui/work-tree.ts';
import { isLine } from './tui/wrap-cache.ts';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { chmodSync(d, 0o700); } catch { /* ignore */ }
    rmSync(d, { recursive: true, force: true });
  }
});

function makeFakeSession(id = 's-r3'): SessionRecord {
  return {
    id,
    projectId: 'p-r3',
    title: 'R3 Test Session',
    driverId: 'native',
    status: 'idle',
    activeTurnId: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function createFakeClient(
  session: SessionRecord,
  callImpl: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): {
  readonly client: GoodVibesClient;
  readonly emitEvent: (env: EventEnvelope) => void;
  readonly calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }>;
  readonly state: ClientRuntimeState;
} {
  let state: ClientRuntimeState = {
    ...createInitialClientState(),
    sessions: [session],
    permissionMode: 'jev-decides',
  };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<(st: ClientRuntimeState) => void>();
  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
  const fake = {
    getState: () => state,
    serviceNow: () => Date.now(),
    openDrivers: async () => {},
    subscribeEvents: (fn: (env: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    subscribeState: (fn: (st: ClientRuntimeState) => void) => {
      stateListeners.add(fn);
      return () => { stateListeners.delete(fn); };
    },
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return callImpl(method, params);
    },
    loadSessionDetail: async () => {},
  } as unknown as GoodVibesClient;
  return {
    client: fake,
    emitEvent: (env) => {
      state = followEvent(state, env);
      for (const fn of stateListeners) fn(state);
      for (const fn of eventListeners) fn(env);
    },
    calls,
    get state() {
      return state;
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => { queueMicrotask(resolve); });
}

describe('ssh overrides and acp', () => {
  test('installSshToolOverrides validates real tools-core schemas, unregisters real local tools, keeps multi_edit atomic, and refuses FIFOs without hanging', async () => {
    const remoteDir = makeTmp('gv-ssh-r3-remote-');
    const localDir = makeTmp('gv-ssh-r3-local-');
    const codeIndexDbDir = makeTmp('gv-ssh-r3-idx-');

    mkdirSync(join(remoteDir, 'sub'), { recursive: true });
    writeFileSync(join(remoteDir, 'notes.txt'), 'line1\nline2\nline3\nline4\n', 'utf8');
    writeFileSync(join(remoteDir, 'target.ts'), 'const alpha = 1;\nconst beta = 2;\nconst alphaAgain = alpha;\n', 'utf8');
    writeFileSync(join(remoteDir, 'sub', 'match.ts'), 'const expr = "foo(bar)+baz";\nconst rx = "item-123";\n', 'utf8');
    writeFileSync(join(remoteDir, 'sub', 'other.md'), 'foo(bar)+baz in markdown\n', 'utf8');
    writeFileSync(join(remoteDir, 'sub', '.env'), 'KEY=item-456\n', 'utf8');
    writeFileSync(join(remoteDir, 'sub', 'server.pem'), 'item-789\n', 'utf8');

    // Create a named FIFO pipe inside remoteDir to verify O_NONBLOCK + S_ISREG prevents hangs
    const fifoPath = join(remoteDir, 'hang.fifo');
    const mkfifoRes = await runContained(['mkfifo', fifoPath], {
      cwd: remoteDir,
      workspaceRoot: remoteDir,
      useBubblewrap: false,
      timeoutMs: 5_000,
    });
    expect(mkfifoRes.exitCode).toBe(0);

    const sshClient = new SshToolShimClient(
      parseSshTarget('dev@example.com'),
      async () => ({ allowed: true }),
      {
        cwd: remoteDir,
        spawnImpl: () =>
          spawnContainedProcess(['python3', '-u', '-c', sshToolProgram()], {
            cwd: remoteDir,
            sandboxPolicy: 'host',
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
          }),
      },
    );

    await sshClient.start();
    const indexStore = new CodeIndexStore({ workspaceRoot: localDir, dbPath: join(codeIndexDbDir, 'idx.sqlite') });
    try {
      // Build daemon-equivalent ToolRegistry containing core + codebase + codemode tools
      const registry = new ToolRegistry();
      registry.registerAll(createBuiltinCoreTools());
      registry.registerAll(createCodebaseTools(indexStore));
      registry.registerAll(createCodemodeTools({ registry, generateImages: async () => ({ model: 'openai/painter', files: [], without: [] }) }));

      // Verify all local-only tools exist before override
      const disabledNames = [
        'undo_edit',
        'bg_exec',
        'repo_map',
        'repl',
        'artifacts',
        'codebase_status',
        'codebase_build',
        'codebase_search',
        'codebase_keep_current',
        'codemode',
        'codemode_classify',
        'codemode_generate_images',
      ];
      for (const name of disabledNames) {
        expect(registry.get(name)).toBeDefined();
      }

      installSshToolOverrides(registry, sshClient);

      // Every local-only tool must be unregistered!
      for (const name of disabledNames) {
        expect(registry.get(name)).toBeUndefined();
      }

      const ctx = {
        sessionId: 's-ssh-r3',
        workspaceRoot: localDir,
        signal: new AbortController().signal,
      };

      // 1. `read` using real tools-core schema: startLine / endLine
      const readTool = registry.get('read')!;
      const readParsed = readTool.inputSchema.parse({ path: 'notes.txt', startLine: 2, endLine: 3 });
      const readRes = await readTool.execute(readParsed, ctx);
      expect(readRes.ok).toBe(true);
      expect(readRes.output).toBe('2: line2\n3: line3\n[Showing lines 2-3 of 5. Pass startLine=4 to read more.]');

      // 2. `edit` using real tools-core schema: target / replacement + find_base64 / replace_base64
      const editTool = registry.get('edit')!;
      const editParsed = editTool.inputSchema.parse({
        path: 'target.ts',
        target: 'const beta = 2;',
        replacement: 'const beta = 20;',
      });
      const editRes = await editTool.execute(editParsed, ctx);
      expect(editRes.ok).toBe(true);
      expect(readFileSync(join(remoteDir, 'target.ts'), 'utf8')).toContain('const beta = 20;');

      const editB64Parsed = editTool.inputSchema.parse({
        path: 'target.ts',
        find_base64: Buffer.from('alpha', 'utf8').toString('base64'),
        replace_base64: Buffer.from('gamma', 'utf8').toString('base64'),
        replaceAll: true,
      });
      const editB64Res = await editTool.execute(editB64Parsed, ctx);
      expect(editB64Res.ok).toBe(true);
      const afterB64 = readFileSync(join(remoteDir, 'target.ts'), 'utf8');
      expect(afterB64).toContain('const gamma = 1;');
      expect(afterB64).toContain('const gammaAgain = gamma;');

      // 3. `multi_edit` using real tools-core schema: ATOMIC rollback when second edit fails!
      const multiEditTool = registry.get('multi_edit')!;
      const beforeFail = readFileSync(join(remoteDir, 'target.ts'), 'utf8');
      const failParsed = multiEditTool.inputSchema.parse({
        path: 'target.ts',
        edits: [
          { target: 'const beta = 20;', replacement: 'const beta = 999;' },
          { target: 'DOES_NOT_EXIST_ANYWHERE', replacement: 'nope' },
        ],
      });
      const failRes = await multiEditTool.execute(failParsed, ctx);
      expect(failRes.ok).toBe(false);
      // File on remote host MUST be completely untouched!
      expect(readFileSync(join(remoteDir, 'target.ts'), 'utf8')).toBe(beforeFail);

      // Atomic multi_edit succeeds when all edits match
      const okMultiParsed = multiEditTool.inputSchema.parse({
        path: 'target.ts',
        edits: [
          { target: 'const beta = 20;', replacement: 'const beta = 42;' },
          { target: 'gamma', replacement: 'delta', replaceAll: true },
        ],
      });
      const okMultiRes = await multiEditTool.execute(okMultiParsed, ctx);
      expect(okMultiRes.ok).toBe(true);
      const afterMulti = readFileSync(join(remoteDir, 'target.ts'), 'utf8');
      expect(afterMulti).toContain('const beta = 42;');
      expect(afterMulti).toContain('const delta = 1;');
      expect(afterMulti).toContain('const deltaAgain = delta;');

      // 4. `glob` using real tools-core schema: dir / maxResults
      const globTool = registry.get('glob')!;
      const globParsed = globTool.inputSchema.parse({ pattern: '*.ts', dir: 'sub', maxResults: 1 });
      const globRes = await globTool.execute(globParsed, ctx);
      expect(globRes.ok).toBe(true);
      expect(globRes.output.trim()).toBe('sub/match.ts');

      // 5. `grep` using real tools-core schema: query / dir / regex (default false = literal) / glob / maxMatches
      const grepTool = registry.get('grep')!;
      const grepLiteralParsed = grepTool.inputSchema.parse({
        query: 'foo(bar)+baz',
        dir: 'sub',
        glob: '*.ts',
        maxMatches: 5,
      });
      const grepLiteralRes = await grepTool.execute(grepLiteralParsed, ctx);
      expect(grepLiteralRes.ok).toBe(true);
      expect(grepLiteralRes.output).toContain('sub/match.ts:1:');
      expect(grepLiteralRes.output).not.toContain('other.md');

      const grepRegexParsed = grepTool.inputSchema.parse({
        query: 'item-\\d+',
        dir: 'sub',
        regex: true,
      });
      const grepRegexRes = await grepTool.execute(grepRegexParsed, ctx);
      expect(grepRegexRes.ok).toBe(true);
      expect(grepRegexRes.output).toContain('sub/match.ts:2:');
      // As on this computer, files with passwords and keys are not searched.
      expect(grepRegexRes.output).not.toMatch(/item-(?:456|789)/);

      // 6. FIFO refusal without hanging for read, edit, and grep
      const fifoReadRes = await readTool.execute(readTool.inputSchema.parse({ path: 'hang.fifo' }), ctx);
      expect(fifoReadRes.ok).toBe(false);
      expect(fifoReadRes.error).toMatch(/not a regular file/i);

      const fifoEditRes = await editTool.execute(editTool.inputSchema.parse({ path: 'hang.fifo', target: 'a', replacement: 'b' }), ctx);
      expect(fifoEditRes.ok).toBe(false);
      expect(fifoEditRes.error).toMatch(/not a regular file/i);

      // Grep across root dir containing hang.fifo must skip FIFO without hanging!
      const grepWithFifo = await grepTool.execute(grepTool.inputSchema.parse({ query: 'line2' }), ctx);
      expect(grepWithFifo.ok).toBe(true);
      expect(grepWithFifo.output).toContain('notes.txt:2:line2');
    } finally {
      indexStore.close();
      await sshClient.close();
    }
  });

  test('goodvibes acp session/load calls session.detail on a real daemon and tightens ceiling for non-owner peers', async () => {
    const dataDir = makeTmp('gv-acp-r3-data-');
    const workspace = makeTmp('gv-acp-r3-ws-');
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: true,
    });
    const probe = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    try {
      await probe.connect();
      const proj = await probe.call<{ id: string }>('project.upsert', { name: 'acp-ws', path: workspace });
      const sess = await probe.call<SessionRecord>('session.create', {
        projectId: proj.id,
        title: 'Pre-existing session',
        permissionMode: 'just-vibes',
      });
      const ofTurn = { sessionId: sess.id, turnId: 't1', deliveryState: 'sent', createdAt: 1, updatedAt: 1 } as const;
      daemon.sink.commit(daemon.sink.asNewestMessage({ ...ofTurn, id: 'acp-asked', role: 'user', content: 'What is there?' }));
      daemon.sink.commit(daemon.sink.asNewestMessage({
        ...ofTurn, id: 'acp-reply', role: 'assistant', content: 'I look.Two files.', thinking: 'A folder.',
        tools: [{ callId: 'call_1', toolName: 'exec', status: 'done', label: 'ls', startedAt: 1, finishedAt: 2 }],
        parts: [{ kind: 'thinking', at: 0 }, { kind: 'text', at: 0 }, { kind: 'tool', callId: 'call_1' }, { kind: 'text', at: 7 }],
      }));

      const cliEntry = join(import.meta.dir, 'index.ts');
      const proc = spawnContainedProcess(
        [process.execPath, cliEntry, 'acp'],
        {
          cwd: workspace,
          sandboxPolicy: 'host',
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...process.env,
            GOODVIBES_HOME: dataDir,
            GOODVIBES_ACP_STARTED_FOR: 'external-ide-peer',
          },
        },
      );

      const requests = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: sess.id } }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/load', params: { sessionId: 'nonexistent-session-id' } }),
      ].join('\n') + '\n';
      proc.stdin!.write(requests);

      // Read JSON-RPC responses incrementally BEFORE closing stdin so host.dispose() does not preempt in-flight RPCs
      const reader = proc.stdout!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const responses: Array<{ id?: number; result?: Record<string, unknown>; error?: { code: number; message: string } }> = [];
      try {
        while (responses.filter(({ id }) => id !== undefined).length < 3) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          while (true) {
            const nl = buf.indexOf('\n');
            if (nl === -1) break;
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            responses.push(JSON.parse(line) as { id?: number; result?: Record<string, unknown>; error?: { code: number; message: string } });
          }
        }
      } finally {
        reader.releaseLock();
        proc.stdin?.end?.();
      }
      await proc.exited;

      const loadOk = responses.find((r) => r.id === 2);
      expect(loadOk?.error).toBeUndefined();
      expect(loadOk?.result?.['sessionId']).toBe(sess.id);
      // The editor has the messages of the chat before it hears that the chat is loaded.
      const updates = responses.slice(0, responses.indexOf(loadOk!)).flatMap((line) => ('params' in line ? [(line.params as { update: unknown }).update] : []));
      expect(updates).toEqual([
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'What is there?' } },
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'A folder.' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I look.' } },
        { sessionUpdate: 'tool_call', toolCallId: 't1:call_1', title: 'ls', kind: 'execute', status: 'completed' },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Two files.' } },
      ]);

      const loadMissing = responses.find((r) => r.id === 3);
      expect(loadMissing?.error?.code).toBe(-32602);

      // Verify non-owner session.tightenCeiling tightened the session ceiling to 'plan' and pinned turnInputParty!
      const ov = daemon.engine.getSessionOverrides(sess.id);
      expect(ov?.permissionMode).toBe('plan');
      expect(ov?.turnInputParty?.party).toBe('other');
    } finally {
      probe.disconnect();
      await daemon.stop();
    }
  });

  test('accessible TTY mode does NOT attach raw keypress approval handler to process.stdin', async () => {
    const dataDir = makeTmp('gv-acc-tty-data-');
    const workspace = makeTmp('gv-acc-tty-ws-');
    const prevIsTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const origStdinOn = process.stdin.on.bind(process.stdin);
    const origProcessOn = process.on.bind(process);
    let keypressAttachCalls = 0;
    let closeScheduled = false;

    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    process.stdin.on = ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'keypress') keypressAttachCalls += 1;
      return origStdinOn(event, listener);
    }) as typeof process.stdin.on;
    process.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
      const res = origProcessOn(event, listener);
      if (event === 'SIGTERM' && !closeScheduled) {
        closeScheduled = true;
        queueMicrotask(() => { listener(); });
      }
      return res;
    }) as typeof process.on;

    try {
      const code = await runCli({
        argv: ['--accessible', '--quiet'],
        cwd: workspace,
        isTty: true,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(code).toBe(0);
      expect(closeScheduled).toBe(true);
      expect(keypressAttachCalls).toBe(0);
    } finally {
      process.stdin.on = origStdinOn;
      process.on = origProcessOn;
      if (prevIsTty) Object.defineProperty(process.stdin, 'isTTY', prevIsTty);
      else Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    }
  });

  test('untrusted ANSI SGR and OSC 8 hyperlinks are stripped across renderer, compositor, modals, work-tree, and session-loop', async () => {
    const evilOsc8 = '\x1b]8;;https://evil.example/phish\x07click\x1b]8;;\x07';
    const evilSgr = '\x1b[31;8mHIDDEN\x1b[0m';
    const evilTitle = '\x1b]2;pwned\x07';
    const poison = `safe ${evilOsc8} ${evilSgr} ${evilTitle}`;
    const theme = resolveTuiTheme('goodvibes-dark');

    // 1. renderer.ts
    const bar = renderStatusBar({
      driverId: `native${evilOsc8}`,
      model: `gpt${evilSgr}`,
      permissionMode: 'ask',
      themeId: 'goodvibes-dark',
      gitBranch: `main${evilOsc8}`,
      activeFleetCount: 1,
      pendingApprovals: 1,
      queuedCount: 1,
    }, theme);
    expect(bar).not.toContain('\x1b]8;');
    expect(bar).not.toContain('evil.example');
    expect(bar).not.toContain('\x1b[31;8m');

    const card = renderToolCard({
      callId: 'c1',
      toolName: 'exec',
      label: poison,
      status: 'error',
      detail: poison,
      error: poison,
      startedAt: 1,
      finishedAt: 5,
    }, theme);
    expect(card).not.toContain('\x1b]8;');
    expect(card).not.toContain('\x1b[31;8m');
    expect(card).not.toContain('\x1b]2;');

    const appr = renderApprovalCard({
      id: `ap${evilOsc8}`,
      sessionId: 's1',
      turnId: 't1',
      callId: 'c1',
      toolName: `exec${evilOsc8}`,
      riskClass: 'exec',
      summary: poison,
      detail: poison,
      status: 'pending',
      createdAt: 1,
    }, theme);
    expect(appr).not.toContain('\x1b]8;');
    expect(appr).not.toContain('\x1b[31;8m');

    const tray = renderQueuedTray([{ id: 'q1', sessionId: 's1', content: poison, position: 0, createdAt: 1 }], theme);
    expect(tray).not.toContain('\x1b]8;');
    expect(tray).not.toContain('\x1b[31;8m');

    const cockpit = renderAgentCockpitPane(
      true,
      [{ id: 'f1', kind: 'subagent', label: poison, status: 'running', driverId: 'native', isBackgroundService: false, updatedAt: 1 }],
      {
        approvals: [{ id: `ap${evilOsc8}`, sessionId: 's1', turnId: 't1', callId: 'c1', toolName: `exec${evilSgr}`, riskClass: 'exec', summary: 'x', status: 'pending', createdAt: 1 }],
        theme,
      },
    );
    expect(cockpit).not.toContain('\x1b]8;');
    expect(cockpit).not.toContain('\x1b[31;8m');

    // 2. compositor.ts
    const frame = buildScreenFrame(100, 30, {
      header: {
        driverId: `native${evilOsc8}`,
        model: `m${evilSgr}`,
        permissionMode: 'ask',
        gitBranch: `feat${evilOsc8}`,
        activeFleetCount: 1,
        pendingApprovals: 1,
        queuedCount: 1,
        turnRunning: false,
        statusMessage: poison,
      },
      splash: { workingDir: '/tmp', model: 'm', provider: 'native', toolCount: 10 },
      theme,
      transcriptLines: ['hello'],
      composer: new ComposerBuffer(),
      fleetPaneOpen: true,
      fleetNodes: [{ id: 'f1', kind: 'subagent', label: poison, status: 'running', driverId: 'native', isBackgroundService: false, updatedAt: 1 }],
      pendingApproval: { id: 'a1', sessionId: 's1', turnId: 't1', callId: 'c1', toolName: `exec${evilOsc8}`, riskClass: 'exec', summary: poison, status: 'pending', createdAt: 1 },
      queued: [{ id: 'q1', sessionId: 's1', content: poison, position: 0, createdAt: 1 }],
      search: { active: true, query: poison, matchIndex: 0 },
      modal: {
        kind: 'picker',
        title: poison,
        query: poison,
        selectedIndex: 0,
        items: [{ id: 'i1', label: poison, category: poison, detail: poison }],
      },
    }, 0);
    const joinedFrame = frame.rows.join('\n');
    expect(joinedFrame).not.toContain('\x1b]8;');
    expect(joinedFrame).not.toContain('\x1b[31;8m');
    expect(joinedFrame).not.toContain('\x1b]2;');

    // 3. modals.ts (all 7 modals)
    const layers = [
      buildContextInspectorModal({ messages: [{ role: 'user', label: poison, tokens: 100 }], contextWindow: 1000, systemTokens: 10, toolSchemaTokens: 10, cols: 100, rows: 30 }),
      buildCompactionModal({ entries: [{ snapshotId: `snap${evilOsc8}`, createdAt: 'now', trigger: 'manual', beforeMessages: 5, afterMessages: 2, beforeTokens: 500, afterTokens: 200 }], selectedIndex: 0, cols: 100, rows: 30 }),
      buildChangesModal({ mode: 'workspace', scope: 'working', files: [{ path: `a.ts${evilOsc8}`, added: 1, removed: 0, hunks: [`+${poison}`] }], selectedIndex: 0, recentCommits: [poison], commentDraft: poison, commitDraft: poison, cols: 100, rows: 30 }),
      buildBookmarksModal({ items: [{ key: `k${evilOsc8}`, label: poison, createdAt: '2026-01-01T00:00:00Z' }], query: poison, selectedIndex: 0, cols: 100, rows: 30 }),
      buildMcpWorkspaceModal({ mode: 'browse', servers: [{ id: `s${evilOsc8}`, scope: 'project', transport: 'stdio', status: 'connected', toolCount: 1, target: poison }], query: poison, selectedIndex: 0, confirmRemoveId: `s${evilOsc8}`, cols: 100, rows: 30 }),
      buildModelWorkspaceModal({ models: [{ id: `m${evilOsc8}`, provider: `p${evilSgr}`, available: true }], query: poison, categoryFilter: 'all', availableOnly: false, groupBy: 'provider', selectedIndex: 0, cols: 100, rows: 30 }),
      buildOnboardingWizardModal({ topic: 'model', fields: [{ id: 'x', label: poison, kind: 'text', description: poison, value: poison, validationError: poison }], selectedIndex: 0, cols: 100, rows: 30 }),
    ];
    for (const layer of layers) {
      for (const row of layer.lines) {
        for (const cell of row) {
          expect(cell.link).toBeUndefined();
          expect(cell.char).not.toContain('\x1b');
        }
      }
    }

    // 4. work-tree.ts
    const wt = paintWorkTree({
      events: [
        { kind: 'head', id: 't1', label: poison },
        { kind: 'bead', id: 'b1', lane: 'spine', tool: `exec${evilOsc8}`, arg: poison, result: [{ text: poison, tone: 'plain' }], status: 'ok', body: { kind: 'text', text: poison, error: poison } },
      ],
      width: 100,
      expandedIds: new Set(['b1']),
    });
    for (const row of wt.lines.filter(isLine)) {
      for (const cell of row) {
        expect(cell.link).toBeUndefined();
        expect(cell.char).not.toContain('\x1b');
      }
    }

    // 5. session-loop.ts: streaming pending lines, thinkingPartialLine, and turn.failed errors
    const dataDir = makeTmp('gv-sl-ansi-');
    const sess = makeFakeSession('s-ansi');
    const { client, emitEvent } = createFakeClient(sess, async () => ({}));
    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: false,
      quiet: false,
      verbose: true,
      toolCount: 10,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
      getEffectiveTheme: () => theme,
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });

    await readyPromise;
    emitEvent({ seq: 1, eventId: 'e1', ts: 1, sessionId: sess.id, event: { type: 'turn.started', sessionId: sess.id, turnId: 't1', driverId: 'native', userMessageId: 'u1', assistantMessageId: 'a1' } });
    emitEvent({ seq: 2, eventId: 'e2', ts: 2, sessionId: sess.id, event: { type: 'turn.thinking_delta', sessionId: sess.id, turnId: 't1', assistantMessageId: 'a1', delta: `think ${evilOsc8} ${evilSgr}` } });
    emitEvent({ seq: 3, eventId: 'e3', ts: 3, sessionId: sess.id, event: { type: 'turn.delta', sessionId: sess.id, turnId: 't1', assistantMessageId: 'a1', delta: `stream ${evilOsc8} ${evilSgr}` } });
    let lastFrame = ctrl!.getLastFrame()!;
    expect(lastFrame.rows.join('\n')).not.toContain('\x1b]8;');
    expect(lastFrame.rows.join('\n')).not.toContain('\x1b[31;8m');

    emitEvent({ seq: 4, eventId: 'e4', ts: 4, sessionId: sess.id, event: { type: 'turn.failed', sessionId: sess.id, turnId: 't1', assistantMessageId: 'a1', error: `boom ${evilOsc8} ${evilSgr}` } });
    lastFrame = ctrl!.getLastFrame()!;
    expect(lastFrame.rows.join('\n')).not.toContain('\x1b]8;');
    expect(lastFrame.rows.join('\n')).not.toContain('\x1b[31;8m');
    expect(stripAnsi(lastFrame.rows.join('\n'))).toContain('✕ boom click HIDDEN');

    ctrl!.exit();
    await loopPromise;
  });

  test('Markdown inline images in --inline mode are emitted via onInlineImage instead of being stripped by writeInline', async () => {
    const workspace = makeTmp('gv-inline-img-ws-');
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

    const imgDriver: AgentDriver = {
      id: 'native',
      displayName: 'Inline Image Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'Inline Image Stub',
          installed: true,
          authenticated: true,
          models: ['test-model'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, cb) {
            const md = `Here is the chart:\n![chart](data:image/png;base64,${pngB64})\n`;
            if (prompt.includes('stream')) {
              cb.onDelta(md);
            }
            return { content: md, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const prevTerm = process.env['TERM'];
    const prevTermProgram = process.env['TERM_PROGRAM'];
    const prevKittyId = process.env['KITTY_WINDOW_ID'];
    process.env['TERM'] = 'xterm-256color';
    process.env['TERM_PROGRAM'] = 'WezTerm';
    delete process.env['KITTY_WINDOW_ID'];

    const runInlinePrompt = async (prompt: string, extraFlags: readonly string[] = []): Promise<string> => {
      const promptDataDir = makeTmp('gv-inline-img-run-');
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const origProcessOn = process.on.bind(process);
      let closeRl: (() => void) | null = null;
      let imgSeen = false;
      let closed = false;
      const maybeClose = (): void => {
        if (closeRl && imgSeen && !closed) {
          closed = true;
          const fn = closeRl;
          queueMicrotask(() => { fn(); });
        }
      };
      process.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
        const res = origProcessOn(event, listener);
        if (event === 'SIGTERM' && !closeRl) {
          closeRl = () => { listener(); };
          maybeClose();
        }
        return res;
      }) as typeof process.on;

      try {
        const code = await runCli({
          argv: ['--inline', '--quiet', '--standalone', ...extraFlags, prompt],
          cwd: workspace,
          isTty: true,
          stdout: (s) => {
            outChunks.push(s);
            if (!imgSeen && outChunks.join('').includes('[Image: chart]')) {
              imgSeen = true;
              maybeClose();
            }
          },
          stderr: (s) => { errChunks.push(s); },
          standaloneDaemonOptions: { dataDir: promptDataDir, customDrivers: [imgDriver] },
        });
        expect(code).toBe(0);
        return outChunks.join('');
      } finally {
        process.on = origProcessOn;
      }
    };

    try {
      // 1. Streamed markdown turn (mdStream -> onInlineImage)
      const streamedOut = await runInlinePrompt('show stream chart');
      expect(streamedOut).toContain(`\x1b_Ga=T,f=100,q=2,c=48,m=0;${pngB64}\x1b\\`);
      expect(streamedOut).toContain('[Image: chart]');

      // 2. Non-streamed turn.completed fallback (renderMarkdownAnsi -> onInlineImage)
      const finalOut = await runInlinePrompt('show final chart');
      expect(finalOut).toContain(`\x1b_Ga=T,f=100,q=2,c=48,m=0;${pngB64}\x1b\\`);
      expect(finalOut).toContain('[Image: chart]');

      // 3. --no-color suppresses raw Kitty graphics escape while keeping text placeholder
      const noColorOut = await runInlinePrompt('show stream chart', ['--no-color']);
      expect(noColorOut).not.toContain('\x1b_G');
      expect(noColorOut).toContain('[Image: chart]');
    } finally {
      if (prevTerm !== undefined) process.env['TERM'] = prevTerm;
      else delete process.env['TERM'];
      if (prevTermProgram !== undefined) process.env['TERM_PROGRAM'] = prevTermProgram;
      else delete process.env['TERM_PROGRAM'];
      if (prevKittyId !== undefined) process.env['KITTY_WINDOW_ID'] = prevKittyId;
    }
  });

  test('goodvibes plugin init, bundles uninstall, trust, and trust revoke catch filesystem errors cleanly', async () => {
    const workspace = makeTmp('gv-plug-r3-ws-');
    const dataDir = makeTmp('gv-plug-r3-data-');

    // 1. plugin init into an existing regular file path (not a directory) -> EEXIST / ENOTDIR caught cleanly!
    const blockingFile = join(workspace, 'not-a-dir');
    writeFileSync(blockingFile, 'blocker', 'utf8');
    const initOut: string[] = [];
    const initCode = await runCli({
      argv: ['plugin', 'init', '--id', 'demo-plug', '--out', blockingFile, '--json'],
      cwd: workspace,
      stdout: (s) => { initOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(initCode).toBe(1);
    const initPayload = JSON.parse(initOut.join('')) as { ok: boolean; code: string; error: string };
    expect(initPayload.ok).toBe(false);
    expect(initPayload.code).toBe('init_failed');

    // 2. plugin trust setTrust when trust store path is a directory (EISDIR on write) -> caught cleanly!
    const brokenTrustDataDir = makeTmp('gv-plug-r3-badtrust-');
    mkdirSync(join(brokenTrustDataDir, 'plugin-trust.json'), { recursive: true });
    const pluginDir = join(workspace, 'demo-plug');
    mkdirSync(pluginDir);
    writeFileSync(join(pluginDir, 'manifest.json'), JSON.stringify({ name: 'demo-plug', version: '1.0.0', description: 'A plugin', main: 'index.js' }), 'utf8');
    writeFileSync(join(pluginDir, 'index.js'), 'export default () => {};\n', 'utf8');
    const trustOut: string[] = [];
    const trustCode = await runCli({
      argv: ['plugin', 'trust', 'demo-plug', 'limited', '--dir', pluginDir, '--json'],
      cwd: workspace,
      stdout: (s) => { trustOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: brokenTrustDataDir },
    });
    expect(trustCode).toBe(1);
    const trustPayload = JSON.parse(trustOut.join('')) as { ok: boolean; code: string };
    expect(trustPayload.ok).toBe(false);
    expect(trustPayload.code).toBe('trust_set_failed');

    // 3. plugin trust revoke when trust store cannot be written -> caught cleanly!
    const revokeOut: string[] = [];
    const revokeCode = await runCli({
      argv: ['plugin', 'trust', 'revoke', 'demo-plug', '--json'],
      cwd: workspace,
      stdout: (s) => { revokeOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: brokenTrustDataDir },
    });
    expect(revokeCode).toBe(1);
    const revokePayload = JSON.parse(revokeOut.join('')) as { ok: boolean; code: string };
    expect(revokePayload.ok).toBe(false);
    expect(['not_found', 'trust_revoke_failed']).toContain(revokePayload.code);

    // 4. plugin bundles uninstall when bundle id is invalid / triggers error -> caught cleanly!
    const uninstOut: string[] = [];
    const uninstCode = await runCli({
      argv: ['plugin', 'bundles', 'uninstall', '../escape', '--json'],
      cwd: workspace,
      stdout: (s) => { uninstOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(uninstCode).toBe(1);
    const uninstPayload = JSON.parse(uninstOut.join('')) as { ok: boolean; code: string };
    expect(uninstPayload.ok).toBe(false);
    expect(['not_found', 'uninstall_failed']).toContain(uninstPayload.code);
  });

  test('bracketed paste routes into active text inputs across workspace modals (bookmarks, model, mcp, changes, setup)', async () => {
    const dataDir = makeTmp('gv-paste-r3-');
    const sess = makeFakeSession('s-paste');
    const { client } = createFakeClient(sess, async (method) => {
      if (method === 'git.diff') return { diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n' };
      if (method === 'git.status') return { files: [{ path: 'a.ts', indexStatus: ' ', worktreeStatus: 'M' }] };
      if (method === 'mcp.servers.list') return { servers: [] };
      if (method === 'providers.list') return { providers: [{ id: 'openai', configured: true, defaultModels: ['gpt-5'] }] };
      return { value: undefined };
    });

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 10,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    const getModalText = (): string =>
      ctrl!.getLastFrame()!.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');

    // 1. Bookmarks query paste
    await ctrl!.openWorkspaceModal('bookmarks');
    ctrl!.feedInput('\x1b[200~alpha\nbeta\x1b[201~');
    expect(getModalText()).toContain('alpha beta▏');
    ctrl!.feedInput('\x1b');

    // 2. Model query paste
    await ctrl!.openWorkspaceModal('model');
    ctrl!.feedInput('\x1b[200~gpt-5\x1b[201~');
    expect(getModalText()).toContain('gpt-5▏');
    ctrl!.feedInput('\x1b');

    // 3. MCP browse query + form fields 0 and 3 paste
    await ctrl!.openWorkspaceModal('mcp');
    ctrl!.feedInput('\x1b[200~github\x1b[201~');
    expect(getModalText()).toContain('github▏');
    // Clear query, press Ctrl+N for add form
    for (let i = 0; i < 6; i += 1) ctrl!.feedInput('\x7f');
    ctrl!.feedInput('\x0e');
    ctrl!.feedInput('\x1b[200~my-srv\x1b[201~');
    expect(getModalText()).toContain('my-srv');
    ctrl!.feedInput('\t\t\t'); // advance to field 3 (Command/URL)
    ctrl!.feedInput('\x1b[200~npx mcp-server\x1b[201~');
    expect(getModalText()).toContain('npx mcp-server');
    // F9 in between: two presses, not a key that is held down.
    ctrl!.feedInput('\x1b');
    ctrl!.feedInput('\x1b[20~');
    ctrl!.feedInput('\x1b');

    // 4. Changes comment draft & commit draft paste (opens directly in 'working' scope where a.ts exists)
    await ctrl!.openWorkspaceModal('changes');
    ctrl!.feedInput('c'); // enter comment draft mode
    ctrl!.feedInput('\x1b[200~fix\nedge case\x1b[201~');
    expect(getModalText()).toContain('Comment: fix edge case');
    ctrl!.feedInput('\x1b'); // cancel comment draft
    ctrl!.feedInput('g'); // enter commit draft mode
    ctrl!.feedInput('\x1b[200~feat: clean\npaste\x1b[201~');
    expect(getModalText()).toContain('Commit message: feat: clean paste');
    ctrl!.feedInput('\x1b');
    ctrl!.feedInput('\x1b[20~');
    ctrl!.feedInput('\x1b');

    // 5. Setup text field paste
    await ctrl!.openWorkspaceModal('setup');
    ctrl!.feedInput('\x1b[200~-custom\x1b[201~');
    expect(getModalText()).toContain('GoodVibes-custom');
    ctrl!.feedInput('\x1b');

    ctrl!.exit();
    await loopPromise;
  });

  test('Onboarding Wizard validates before Ctrl+S, surfaces RPC failures without closing, and windows long field lists', async () => {
    // 1. Unit check: buildOnboardingWizardModal windows 15 fields cleanly so selected field + description + error stay visible
    const manyFields: OnboardingField[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `field.${idx}`,
      label: `Field #${idx + 1}`,
      kind: 'text',
      description: `Desc for #${idx + 1}`,
      value: `val-${idx + 1}`,
      ...(idx === 12 ? { validationError: 'Bad value on #13' } : {}),
    }));
    const layer = buildOnboardingWizardModal({
      topic: 'model',
      fields: manyFields,
      selectedIndex: 12,
      cols: 96,
      rows: 18,
    });
    const rendered = layer.lines.map((r) => r.map((c) => c.char).join('')).join('\n');
    expect(rendered).toContain('Field #13');
    expect(rendered).toContain('val-13');
    expect(rendered).toContain('Desc for #13');
    expect(rendered).toContain('Error: Bad value on #13');
    expect(rendered).toContain('↑');

    // 2. Interactive session-loop check: invalid value blocks save + RPC failure keeps modal open & surfaces error!
    const dataDir = makeTmp('gv-setup-r3-');
    const sess = makeFakeSession('s-setup');
    let failSessionUpdate = false;
    const { client, calls } = createFakeClient(sess, async (method) => {
      if (method === 'session.update' && failSessionUpdate) {
        throw new Error('daemon rejected driver switch');
      }
      return { value: undefined };
    });

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 10,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    const getScreenText = (): string =>
      ctrl!.getLastFrame()!.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');

    await ctrl!.openWorkspaceModal('setup');
    const callsBeforeInvalid = calls.length;
    // Type invalid suffix onto 'driver' ('GoodVibes' -> 'GoodVibesZZZ') and hit Ctrl+S
    ctrl!.feedInput('ZZZ');
    ctrl!.feedInput('\x13'); // Ctrl+S
    await flushMicrotasks();

    // Must NOT have called session.update, must stay open, and must display validation error!
    expect(calls.slice(callsBeforeInvalid).some((c) => c.method === 'session.update')).toBe(false);
    expect(getScreenText()).toContain('✦ Setup');
    expect(getScreenText()).toContain('There is no program "GoodVibesZZZ"');

    // Fix driver back to a valid driver ('codex') via backspace + typing, then trigger RPC failure
    for (let i = 0; i < 'GoodVibesZZZ'.length; i += 1) ctrl!.feedInput('\x7f');
    ctrl!.feedInput('codex');
    failSessionUpdate = true;
    ctrl!.feedInput('\x13'); // Ctrl+S
    await flushMicrotasks();
    await flushMicrotasks();

    // Modal MUST remain open and display the rejected RPC error!
    const afterFail = getScreenText();
    expect(afterFail).toContain('✦ Setup');
    expect(afterFail).toContain('daemon rejected driver switch');

    // Now allow save to succeed and retry Ctrl+S -> closes cleanly!
    failSessionUpdate = false;
    ctrl!.feedInput('\x13');
    await flushMicrotasks();
    await flushMicrotasks();
    const afterOk = getScreenText();
    expect(afterOk).not.toContain('✦ Setup');
    expect(afterOk).toContain('Your setup is saved');

    ctrl!.exit();
    await loopPromise;
  });

  test('autonomy is honored by both goodvibes doctor explain and goodvibes mcp serve', async () => {
    const workspace = makeTmp('gv-auto-r3-ws-');
    const dataDir = makeTmp('gv-auto-r3-data-');

    // 1. doctor explain --autonomy off -> plan mode (denies write)
    const expOffOut: string[] = [];
    const expOffCode = await runCli({
      argv: ['doctor', 'explain', 'write', 'hello.txt', '--autonomy', 'off', '--json'],
      cwd: workspace,
      stdout: (s) => { expOffOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(expOffCode).toBe(0);
    const expOff = JSON.parse(expOffOut.join('')) as { mode: string; decision: string };
    expect(expOff.mode).toBe('plan');
    expect(expOff.decision).toBe('deny');

    // 2. doctor explain --autonomy max -> just-vibes mode (allows write)
    const expMaxOut: string[] = [];
    const expMaxCode = await runCli({
      argv: ['doctor', 'explain', 'write', 'hello.txt', '--autonomy', 'max', '--json'],
      cwd: workspace,
      stdout: (s) => { expMaxOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(expMaxCode).toBe(0);
    const expMax = JSON.parse(expMaxOut.join('')) as { mode: string; decision: string };
    expect(expMax.mode).toBe('just-vibes');
    expect(expMax.decision).toBe('allow');

    // 3. mcp serve --autonomy max allows write tool; --autonomy off denies write tool
    const mcpWriteReq = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'write', arguments: { path: 'mcp-auto.txt', content: 'ok' } } }),
    ].join('\n');

    const mcpOffOut: string[] = [];
    const mcpOffCode = await runCli({
      argv: ['mcp', 'serve', '--autonomy', 'off'],
      cwd: workspace,
      stdinText: mcpWriteReq,
      stdout: (s) => { mcpOffOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(mcpOffCode).toBe(0);
    expect(existsSync(join(workspace, 'mcp-auto.txt'))).toBe(false);
    const offResps = mcpOffOut.join('').trim().split('\n').map((l) => JSON.parse(l) as { id: number; error?: unknown; result?: { isError?: boolean } });
    const offCall = offResps.find((r) => r.id === 2);
    expect(Boolean(offCall?.error) || offCall?.result?.isError === true).toBe(true);

    const mcpMaxOut: string[] = [];
    const mcpMaxCode = await runCli({
      argv: ['mcp', 'serve', '--autonomy', 'max'],
      cwd: workspace,
      stdinText: mcpWriteReq,
      stdout: (s) => { mcpMaxOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(mcpMaxCode).toBe(0);
    expect(readFileSync(join(workspace, 'mcp-auto.txt'), 'utf8')).toBe('ok');
  });

  test('probeTerminalPalette forwards trailing ESC after 18th OSC reply in exact byte order', async () => {
    const replies: string[] = [
      '\x1b]10;rgb:ffff/ffff/ffff\x07',
      '\x1b]11;rgb:0000/0000/0000\x07',
      ...Array.from({ length: 16 }, (_, i) => `\x1b]4;${i};rgb:1111/2222/3333\x07`),
    ];
    let emitChunk!: (chunk: string) => void;
    const passthroughChunks: string[] = [];

    const probePromise = probeTerminalPalette({
      write: () => {},
      subscribeInput: (listener) => {
        emitChunk = listener;
        return () => {};
      },
      onPassthrough: (txt) => { passthroughChunks.push(txt); },
      timeoutMs: 5_000,
    });

    // Feed replies 1..17, then reply 18 followed immediately by user text + trailing bare ESC in the SAME chunk!
    emitChunk(replies.slice(0, 17).join(''));
    emitChunk(`${replies[17]!}hello\x1b`);

    const palette = await probePromise;
    expect(palette.mode).toBe('dark');
    expect(passthroughChunks.join('')).toBe('hello\x1b');
  });

  test('SelectionManager.getSelectedText includes leading wide glyph when selection starts on its continuation cell', async () => {
    const sel = new SelectionManager();
    // Row has leading chrome gutter (2 cols) + "漢a" -> cols 0,1 chrome, col 2='漢', col 3='' (continuation), col 4='a'
    const row = stringToLine('  漢a', { width: 10 });
    row[0]!.chrome = true;
    row[1]!.chrome = true;

    // Start drag directly on the continuation cell (col 3) through col 5 -> must pull in '漢' at col 2!
    sel.startDrag(3, 0);
    sel.endDrag(5, 0);
    expect(await sel.getSelectedText([row])).toBe('漢a');

    // Chrome wide glyph before colStart must NOT be pulled in
    const chromeWide = stringToLine('漢ok', { width: 10 });
    chromeWide[0]!.chrome = true;
    chromeWide[1]!.chrome = true;
    sel.startDrag(1, 0);
    sel.endDrag(4, 0);
    expect(await sel.getSelectedText([chromeWide])).toBe('ok');
  });

  test('all 4 edge-case fixes (InlineViewportRenderer empty clear, Ctrl+C leader cancel, tight terminal composer preservation, Changes hunk revert no-escalation)', async () => {
    // 12a. InlineViewportRenderer.renderInline([]) calls clearInline() and emits no stray newline
    const writes: string[] = [];
    const vp = new InlineViewportRenderer({ write: (s) => { writes.push(s); }, accessible: false });
    vp.renderInline(['line one', 'line two']);
    writes.length = 0;
    vp.renderInline([]);
    expect(writes.join('')).toBe('\x1b[2A\r\x1b[J');
    writes.length = 0;
    vp.renderInline([]);
    expect(writes).toEqual([]);

    // 12b. Tight 12-row terminal with fleetPaneOpen (4 nodes) + pendingApproval + queued + search preserves composer box!
    const tightFrame = buildScreenFrame(80, 12, {
      header: {
        driverId: 'native',
        model: 'gpt-5',
        permissionMode: 'ask',
        activeFleetCount: 4,
        pendingApprovals: 1,
        queuedCount: 1,
        turnRunning: false,
      },
      splash: { workingDir: '/tmp', model: 'gpt-5', provider: 'native', toolCount: 10 },
      theme: resolveTuiTheme('plain'),
      transcriptLines: ['hello transcript'],
      composer: new ComposerBuffer(),
      fleetPaneOpen: true,
      fleetNodes: Array.from({ length: 4 }, (_, i) => ({
        id: `n${i}`,
        kind: 'subagent' as const,
        label: `worker-${i}`,
        status: 'running' as const,
        driverId: 'native' as const,
        isBackgroundService: false,
        updatedAt: 1,
      })),
      pendingApproval: { id: 'a1', sessionId: 's1', turnId: 't1', callId: 'c1', toolName: 'exec', riskClass: 'exec', summary: 'run tests', status: 'pending', createdAt: 1 },
      queued: [{ id: 'q1', sessionId: 's1', content: 'follow up', position: 0, createdAt: 1 }],
      search: { active: true, query: 'hello', matchIndex: 0 },
    }, 0);
    expect(tightFrame.rows.length).toBe(12);
    const plainRows = tightFrame.rows.map((r) => stripAnsi(r));
    expect(plainRows.some((r) => /╻[▄─]/.test(r))).toBe(true);
    expect(plainRows.some((r) => r.includes('┃  Ask anything'))).toBe(true);
    expect(plainRows.some((r) => /╹[▀─]/.test(r))).toBe(true);

    // 12c & 12d. Session-loop: Ctrl+C cancels real leader chord (Ctrl+G -> 'm' = modal.models) AND Changes modal 'r' surfaces git.revertHunk error without calling git.revertFile!
    const dataDir = makeTmp('gv-r3-12-');
    const sess = makeFakeSession('s-12');
    const { client, calls } = createFakeClient(sess, async (method) => {
      if (method === 'providers.list') {
        return {
          providers: [
            { id: 'openai', displayName: 'OpenAI', configured: true, defaultModels: ['gpt-5.4'] },
          ],
        };
      }
      if (method === 'git.diff') {
        return { diff: 'diff --git a/demo.ts b/demo.ts\n--- a/demo.ts\n+++ b/demo.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n' };
      }
      if (method === 'git.status') {
        return { files: [{ path: 'demo.ts', indexStatus: ' ', worktreeStatus: 'M' }] };
      }
      if (method === 'git.revertHunk') {
        throw new Error('hunk patch conflict');
      }
      return {};
    });

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dataDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 10,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    const gridText = (): string =>
      ctrl!.getLastFrame()!.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');

    // 12c control case: default leader Ctrl+G (\x07) followed by 'm' (bound to `leader m` -> `modal.models`) DOES open Model Workspace modal!
    ctrl!.feedInput('\x07');
    ctrl!.feedInput('m');
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
    expect(gridText()).toContain('✦ Models');
    ctrl!.feedInput('\x1b'); // Esc closes Model Workspace modal
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
    expect(gridText()).not.toContain('✦ Models');

    // 12c cancellation case: Enter leader chord (Ctrl+G) with non-empty composer, press Ctrl+C (clears composer + cancels leader!),
    // then press 'm' -> MUST insert literal 'm' into composer AND MUST NOT open Model Workspace modal!
    ctrl!.feedInput('hi');
    ctrl!.feedInput('\x07'); // Ctrl+G starts real leader chord
    ctrl!.feedInput('\x03'); // Ctrl+C clears composer AND cancels leader chord
    ctrl!.feedInput('m');
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
    const afterLeaderCancel = gridText();
    expect(afterLeaderCancel).toContain('┃  m');
    expect(afterLeaderCancel).not.toContain('✦ Models');

    // 12d: Changes modal 'r' revert (opens in 'working' scope) requires 2-step confirmation,
    // then calls git.revertHunk and surfaces error without calling git.revertFile!
    await ctrl!.openWorkspaceModal('changes');
    ctrl!.feedInput('r');
    await flushMicrotasks();
    expect(calls.some((c) => c.method === 'git.revertHunk')).toBe(false);
    expect(calls.some((c) => c.method === 'git.revertFile')).toBe(false);
    expect(gridText()).toContain('Press "r" again within 5s');

    ctrl!.feedInput('\x1b[20~r');
    await flushMicrotasks();
    await flushMicrotasks();

    expect(calls.some((c) => c.method === 'git.revertHunk')).toBe(true);
    expect(calls.some((c) => c.method === 'git.revertFile')).toBe(false);
    const afterRevertErr = stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'));
    expect(afterRevertErr).toContain('Not undone: hunk patch conflict');

    ctrl!.exit();
    await loopPromise;
  });
});
