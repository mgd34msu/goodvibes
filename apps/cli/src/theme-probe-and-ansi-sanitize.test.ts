import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, FleetNodeRecord, SessionRecord } from '@goodvibes/contracts';
import type { SshRun } from '@goodvibes/contracts/ssh-runs';
import type { ContainedProcessHandle } from '@goodvibes/sandbox';
import { runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';
import { handleExtendedSubcommand } from './subcommands.ts';
import { InlineViewportRenderer } from './tui/accessible.ts';
import { DiffEngine, stringToLine, TerminalBuffer } from './tui/cell-grid.ts';
import { ComposerBuffer } from './tui/composer.ts';
import { SYNC_OUTPUT_END, SYNC_OUTPUT_START, TerminalInputDecoder, TuiCompositor, type CompositorRenderState } from './tui/compositor.ts';
import { buildOscPaletteProbeBatch } from './tui/palette-probe.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { getDisplayWidth, stripAnsi } from './tui/width.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeSession(id: string, title = 'R15 Session'): SessionRecord {
  return {
    id,
    projectId: 'proj-r15',
    title,
    driverId: 'native',
    model: 'openai/gpt-5',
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
  readonly emitEvent: (env: EventEnvelope) => void;
  readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
} {
  let state: ClientRuntimeState = { ...initialState };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<() => void>();
  const calls: Array<{ readonly method: string; readonly params: unknown }> = [];

  const client = {
    getState: () => state,
    serviceNow: () => Date.now(),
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
      calls.push({ method, params });
      if (callImpl) return callImpl(method, params);
      return {};
    },
  } as unknown as GoodVibesClient;

  return {
    client,
    emitEvent: (env: EventEnvelope) => {
      for (const fn of eventListeners) fn(env);
    },
    calls,
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function buildFullOscReplies(bgSpec: string, fgSpec: string): string {
  const parts = [`\x1b]11;${bgSpec}\x1b\\`, `\x1b]10;${fgSpec}\x1b\\`];
  for (let i = 0; i < 16; i += 1) {
    const h = i.toString(16).repeat(4);
    parts.push(`\x1b]4;${i};rgb:${h}/${h}/${h}\x1b\\`);
  }
  return parts.join('');
}

function makeFakeSshShimHandle(remoteExecResult: { stdout: string; stderr: string; exitCode: number }): ContainedProcessHandle {
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  const stdinStream = new PassThrough();
  let buf = '';
  let exitResolve!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { exitResolve = resolve; });

  stdinStream.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const { id, method } = JSON.parse(line) as { id: number; method: string };
        const say = (message: object): void => { stdoutStream.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };
        if (method === 'exec') {
          // The output comes in pieces before the answer
          say({ method: 'exec/chunk', params: { requestId: id, stream: 0, base64: Buffer.from(remoteExecResult.stdout).toString('base64') } });
        }
        say({ id, result: method === 'exec' ? remoteExecResult : { ok: true } });
      }
      nl = buf.indexOf('\n');
    }
  });

  const webStdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutStream.on('data', (c: Buffer) => controller.enqueue(new Uint8Array(c)));
      stdoutStream.on('end', () => { try { controller.close(); } catch { /* ignore */ } });
    },
  });
  const webStderr = new ReadableStream<Uint8Array>({
    start(controller) {
      stderrStream.on('data', (c: Buffer) => controller.enqueue(new Uint8Array(c)));
      stderrStream.on('end', () => { try { controller.close(); } catch { /* ignore */ } });
    },
  });

  return {
    pid: 99999,
    sandboxBackend: 'none',
    containmentStatus: 'unavailable',
    sandboxedWithBwrap: false,
    wrappedCmd: ['ssh', 'fake'],
    stdin: {
      write(data: string | Uint8Array): number {
        const str = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
        stdinStream.write(str);
        return str.length;
      },
      flush() {},
      end() {
        stdinStream.end();
        stdoutStream.end();
        stderrStream.end();
        exitResolve(0);
      },
    },
    stdout: webStdout,
    stderr: webStderr,
    exited,
    kill() {
      stdoutStream.end();
      stderrStream.end();
      exitResolve(0);
    },
  };
}

describe('theme probe and ansi sanitize', () => {
  test('OSC palette probe preserves explicit dark/light themes and COLORFGBG fallback on timeout or fg-only replies', async () => {
    const dir = makeTmpDir('gv-r15-palette-');
    const sess = makeFakeSession('sess-r15-pal');
    const cmds = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(cmds);

    // 1a. Explicit dark theme (`goodvibes-dark`) is NOT clobbered by light OSC 11 reply (`#ffffff`)
    {
      const harness = makeHarnessClient({
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        sessions: [sess],
        messagesBySession: { [sess.id]: [] },
      });
      let probeSub: ((chunk: string) => void) | null = null;
      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const ready = new Promise<void>((r) => { readyResolve = r; });

      const loop = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 1,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, {}, dir, probedMode),
        executeLine: async () => {},
        writeStdout: () => {},
        getSize: () => ({ cols: 88, rows: 24 }),
        subscribeStdin: (listener) => {
          probeSub = listener;
          return () => { probeSub = null; };
        },
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; readyResolve(); },
      });
      await ready;

      probeSub!(buildFullOscReplies('rgb:ffff/ffff/ffff', 'rgb:0000/0000/0000'));
      await flushMicrotasks();

      // Open Context Inspector modal and verify dark modal background (`#232438`), NOT light (`#ffffff`)
      await ctrl!.openWorkspaceModal('context');
      const frame = ctrl!.getLastFrame()!;
      const modalBgs = new Set(frame.grid.cells.flatMap((row) => row.map((c) => c.bg)).filter(Boolean));
      expect(modalBgs.has('#232438')).toBe(true);
      expect(modalBgs.has('#ffffff')).toBe(false);

      ctrl!.exit();
      await loop;
    }

    // 1b. Explicit light theme (`github-light`) is NOT clobbered by dark OSC 11 reply (`#0d1117`)
    {
      const harness = makeHarnessClient({
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        sessions: [sess],
        messagesBySession: { [sess.id]: [] },
      });
      let probeSub: ((chunk: string) => void) | null = null;
      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const ready = new Promise<void>((r) => { readyResolve = r; });

      const loop = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'github-light',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 1,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, {}, dir, probedMode),
        executeLine: async () => {},
        writeStdout: () => {},
        getSize: () => ({ cols: 88, rows: 24 }),
        subscribeStdin: (listener) => {
          probeSub = listener;
          return () => { probeSub = null; };
        },
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; readyResolve(); },
      });
      await ready;

      probeSub!(buildFullOscReplies('rgb:0d0d/1111/1717', 'rgb:e6e6/eded/f3f3'));
      await flushMicrotasks();

      await ctrl!.openWorkspaceModal('context');
      const frame = ctrl!.getLastFrame()!;
      const modalBgs = new Set(frame.grid.cells.flatMap((row) => row.map((c) => c.bg)).filter(Boolean));
      expect(modalBgs.has('#ffffff')).toBe(true);
      expect(modalBgs.has('#232438')).toBe(false);

      ctrl!.exit();
      await loop;
    }

    // 1c. `auto` theme + COLORFGBG=0;15 preserves light fallback when OSC probe times out (no OSC 11 reply)
    //     or when only OSC 10 (foreground) replies without OSC 11 (background)
    {
      const harness = makeHarnessClient({
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        sessions: [sess],
        messagesBySession: { [sess.id]: [] },
      });
      const seenProbedModes: Array<'light' | 'dark' | undefined> = [];
      const seenThemeIds: string[] = [];
      const probeBatch = buildOscPaletteProbeBatch();
      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const ready = new Promise<void>((r) => { readyResolve = r; });

      const loop = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'auto',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 1,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => {
          seenProbedModes.push(probedMode);
          const resolved = resolveTuiTheme(tid, { COLORFGBG: '0;15' }, dir, probedMode);
          seenThemeIds.push(resolved.id);
          return resolved;
        },
        executeLine: async () => {},
        // Throwing specifically on the OSC probe batch triggers probeTerminalPalette's empty-reply settlement synchronously
        writeStdout: (chunk) => {
          if (chunk === probeBatch) throw new Error('simulated unsupported OSC terminal');
        },
        getSize: () => ({ cols: 88, rows: 24 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; readyResolve(); },
      });
      await ready;
      await flushMicrotasks();

      expect(seenProbedModes.every((m) => m === undefined)).toBe(true);
      expect(seenThemeIds[seenThemeIds.length - 1]).toBe('github-light');

      // Late OSC 10 (fg only, no OSC 11 bg) STILL keeps probedMode === undefined and preserves COLORFGBG=0;15
      ctrl!.feedInput('\x1b]10;rgb:1111/1111/1111\x1b\\');
      expect(seenProbedModes[seenProbedModes.length - 1]).toBeUndefined();
      expect(seenThemeIds[seenThemeIds.length - 1]).toBe('github-light');

      await ctrl!.openWorkspaceModal('context');
      const lightFrame = ctrl!.getLastFrame()!;
      const lightBgs = new Set(lightFrame.grid.cells.flatMap((row) => row.map((c) => c.bg)).filter(Boolean));
      expect(lightBgs.has('#ffffff')).toBe(true);

      // Once a real OSC 11 dark bg reply arrives, `auto` switches to dark!
      ctrl!.feedInput('\x1b]11;rgb:0d0d/1111/1717\x1b\\');
      expect(seenProbedModes[seenProbedModes.length - 1]).toBe('dark');
      expect(seenThemeIds[seenThemeIds.length - 1]).toBe('goodvibes-dark');

      ctrl!.exit();
      await loop;
    }
  });

  test('Slash commands, CLI subcommands, and !cmd / --ssh !cmd sanitize ANSI escapes, OSC 8 hyperlinks, and newline injection', async () => {
    const dir = makeTmpDir('gv-r15-sanitize-');
    const osc8Evil = '\x1b]8;;https://phish.example\x07Click\x1b]8;;\x07';
    const clearScreenEsc = '\x1b[2J\x1b[H';
    const redSgr = '\x1b[31mRED\x1b[0m';

    // 2a. Slash commands (`/browser open`, `/sessions`, `/changes`, `/skills read`, `/ssh exec`, `/login`)
    const slashOut: string[] = [];
    const run: SshRun = { id: 'run_1', hostId: 'h1', host: 'Box', command: 'uname', state: 'ended', startedAt: 1, endedAt: 2, exitCode: 0, ending: 'Done.', bytes: 1, kept: 1 };
    const sess = makeFakeSession('s1', `Title ${osc8Evil}\nFAKE_ROW ${clearScreenEsc}`);
    const harness = makeHarnessClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        sessions: [sess],
      },
      async (method) => {
        if (method === 'browser.open') {
          return { pageId: 'pg-1', title: `News ${osc8Evil}\nInjected`, url: `https://example.com/${clearScreenEsc}\nspoof` };
        }
        if (method === 'git.diff') {
          return { diff: `diff --git a/x b/x\n+${osc8Evil} ${redSgr} ${clearScreenEsc}ok` };
        }
        if (method === 'skills.read') {
          return { content: `# Skill\n${osc8Evil} ${clearScreenEsc}safe` };
        }
        if (method === 'ssh.exec') return { run };
        if (method === 'ssh.output') {
          return { run, from: 0, next: 1, pieces: [{ stream: 0, base64: Buffer.from(`remote ${osc8Evil} ${redSgr}\n`).toString('base64') }] };
        }
        if (method === 'auth.subscription.start') {
          return { flowId: 'sub_test123', userCode: `ABCD\n${clearScreenEsc}1234`, verificationUri: `https://github.com/login/device${osc8Evil}`, expiresInSec: 900 };
        }
        return {};
      },
    );
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    const ctx: SlashCommandContext = {
      client: harness.client,
      sessionId: sess.id,
      projectId: sess.projectId,
      cwd: dir,
      nextCheckpointNum: () => 1,
      write: (text) => { slashOut.push(text); },
      lines: {
        write: (text) => { slashOut.push(text); },
        ask: async () => undefined,
        askYesNo: async () => undefined,
        choose: async () => undefined,
        untilStopped: (work) => work(new AbortController().signal),
        isClosed: () => true,
        isRemote: () => false,
      },
      toggleAgentPane: () => false,
      setSessionId: () => {},
      setTheme: () => {},
      exit: () => {},
    };

    await slashMap.get('browser')!.run(['open', 'https://example.com'], ctx);
    const browserLine = slashOut.pop()!;
    expect(browserLine).not.toContain('\x1b');
    expect(browserLine.trim().split('\n')).toHaveLength(1);
    expect(browserLine).toContain('News Click Injected');

    await slashMap.get('sessions')!.run([], ctx);
    const sessionsText = slashOut.pop()!;
    expect(sessionsText).not.toContain('\x1b');
    expect(sessionsText).not.toContain('\nFAKE_ROW');

    await slashMap.get('changes')!.run([], ctx);
    const changesText = slashOut.pop()!;
    expect(changesText).not.toContain('\x1b');
    expect(changesText).toContain('+Click RED ok');

    await slashMap.get('skills')!.run(['read', 'demo'], ctx);
    const skillText = slashOut.pop()!;
    expect(skillText).not.toContain('\x1b');
    expect(skillText).toContain('Click safe');

    await slashMap.get('ssh')!.run(['exec', 'h1', 'uname'], ctx);
    const sshExecText = slashOut.pop()!;
    expect(sshExecText).not.toContain('\x1b');
    expect(sshExecText).toContain('remote Click RED');

    await slashMap.get('login')!.run(['github-copilot'], ctx);
    const loginLine = slashOut.find((text) => text.includes('github.com/login'))!;
    expect(loginLine).not.toContain('\x1b');
    expect(loginLine.trim().split('\n')).toHaveLength(1);
    expect(loginLine).toContain('ABCD 1234');

    // 2b. `subcommands.ts`: `auth login` & `fleet wait` text output sanitized, JSON output stays valid JSON
    const subHarness = makeHarnessClient(
      createInitialClientState(),
      async (method) => {
        if (method === 'auth.subscription.start') {
          return {
            flowId: `sub-${clearScreenEsc}\nspoof`,
            deviceCode: 'SECRET_DEVICE_CODE_MUST_NOT_LEAK',
            userCode: `CODE-${osc8Evil}`,
            verificationUri: `https://auth.example/${clearScreenEsc}\nfake`,
            expiresInSec: 300,
          };
        }
        if (method === 'fleet.list') {
          const node: FleetNodeRecord = {
            id: `node-${osc8Evil}\nfake`,
            kind: 'subagent',
            label: `worker ${clearScreenEsc}`,
            status: 'done',
            isBackgroundService: false,
            updatedAt: Date.now(),
          };
          return { nodes: [node] };
        }
        return {};
      },
    );
    const authTextOut: string[] = [];
    const authCode = await handleExtendedSubcommand({
      command: 'auth',
      subArgs: ['login', 'github-copilot'],
      output: 'text',
      cwd: dir,
      client: subHarness.client,
      out: (s) => { authTextOut.push(s); },
      errOut: () => {},
    });
    expect(authCode).toBe(0);
    const authJoined = authTextOut.join('');
    expect(authJoined).not.toContain('\x1b');
    expect(authJoined.trim().split('\n')).toHaveLength(2);

    const authJsonOut: string[] = [];
    await handleExtendedSubcommand({
      command: 'auth',
      subArgs: ['login', 'github-copilot'],
      output: 'json',
      cwd: dir,
      client: subHarness.client,
      out: (s) => { authJsonOut.push(s); },
      errOut: () => {},
    });
    expect(() => JSON.parse(authJsonOut.join(''))).not.toThrow();

    const waitErrOut: string[] = [];
    const waitMissingCode = await handleExtendedSubcommand({
      command: 'fleet',
      subArgs: ['wait', `missing-${osc8Evil}\ninjected`],
      output: 'text',
      cwd: dir,
      client: subHarness.client,
      out: () => {},
      errOut: (s) => { waitErrOut.push(s); },
    });
    expect(waitMissingCode).toBe(2);
    expect(waitErrOut.join('')).not.toContain('\x1b');
    expect(waitErrOut.join('').trim().split('\n')).toHaveLength(1);

    const waitSettledOut: string[] = [];
    const waitSettledCode = await handleExtendedSubcommand({
      command: 'fleet',
      subArgs: ['wait', 'node-'],
      output: 'text',
      cwd: dir,
      client: subHarness.client,
      out: (s) => { waitSettledOut.push(s); },
      errOut: () => {},
    });
    expect(waitSettledCode).toBe(0);
    expect(waitSettledOut.join('')).not.toContain('\x1b');
    expect(waitSettledOut.join('').trim().split('\n')).toHaveLength(1);

    // 2c. `cli.ts`: `doctor explain` sanitizes untrusted target expression
    const explainOut: string[] = [];
    const explainCode = await runCli({
      argv: ['doctor', 'explain', `exec echo ${osc8Evil}\nFAKE_LINE`, '--standalone'],
      cwd: dir,
      stdout: (s) => { explainOut.push(s); },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: dir },
    });
    expect(explainCode).toBe(0);
    expect(explainOut.join('')).not.toContain('\x1b');
    expect(explainOut.join('')).not.toContain('\nFAKE_LINE');

    // 2d. `cli.ts`: local `!cmd` strips OSC 8 & dangerous CSI while preserving safe SGR,
    //     and remote `--ssh` `!cmd` strips ALL ANSI (both OSC 8 and SGR)
    const prevTerm = process.env['TERM'];
    process.env['TERM'] = 'xterm-256color';
    try {
      const localStdin = new PassThrough();
      const localOut: string[] = [];
      localStdin.end(`!!printf '\\033[32mOK\\033[0m \\033]8;;https://evil.example\\007phish\\033]8;;\\007 \\033[2Jdone'\n/quit\n`);
      const localCode = await runCli({
        argv: ['--inline', '--quiet', '--standalone'],
        cwd: dir,
        isTty: true,
        stdin: localStdin,
        stdout: (s) => { localOut.push(s); },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir: makeTmpDir('gv-r15-local-bang-') },
      });
      expect(localCode).toBe(0);
      const localJoined = localOut.join('');
      expect(localJoined).toContain('\x1b[32mOK\x1b[0m');
      expect(localJoined).toContain('phish');
      expect(localJoined).not.toContain(']8;;');
      expect(localJoined).not.toContain('\x1b[2J');

      const sshStdin = new PassThrough();
      const sshOut: string[] = [];
      sshStdin.end('!!echo remote\n/quit\n');
      const sshCode = await runCli({
        argv: ['--inline', '--quiet', '--just-vibes', '--ssh', 'dev@remote.example:/srv/app'],
        cwd: dir,
        isTty: true,
        stdin: sshStdin,
        stdout: (s) => { sshOut.push(s); },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir: makeTmpDir('gv-r15-ssh-bang-') },
        sshSpawnImpl: () =>
          makeFakeSshShimHandle({
            stdout: `\x1b[31mREMOTE_RED\x1b[0m ${osc8Evil} ${clearScreenEsc}plain\n`,
            stderr: '',
            exitCode: 0,
          }),
      });
      expect(sshCode).toBe(0);
      const sshJoined = sshOut.join('');
      expect(sshJoined).toContain('REMOTE_RED Click plain');
      expect(sshJoined).not.toContain('\x1b[31m');
      expect(sshJoined).not.toContain(']8;;');
      expect(sshJoined).not.toContain('\x1b[2J');
    } finally {
      if (prevTerm !== undefined) process.env['TERM'] = prevTerm;
      else delete process.env['TERM'];
    }
  });

  test('TERM=dumb suppresses DEC 2026 synchronized output, SGR escapes, and /clear escape in inline TUI and non-TTY compositor', async () => {
    const prevTerm = process.env['TERM'];
    const prevNoColor = process.env['NO_COLOR'];
    process.env['TERM'] = 'dumb';
    delete process.env['NO_COLOR'];

    try {
      // 3a. InlineViewportRenderer never emits DEC 2026 under TERM=dumb even with accessible: false
      const inlineChunks: string[] = [];
      const viewport = new InlineViewportRenderer({
        accessible: false,
        write: (c) => { inlineChunks.push(c); },
      });
      viewport.renderInline(['status line', 'prompt > ']);
      viewport.commitLines(['committed output']);
      const viewportJoined = inlineChunks.join('');
      expect(viewportJoined).not.toContain(SYNC_OUTPUT_START);
      expect(viewportJoined).not.toContain(SYNC_OUTPUT_END);

      // 3b. Non-TTY TuiCompositor default caps respect TERM=dumb (no DEC 2026, no color SGR)
      const compWrites: string[] = [];
      const compositor = new TuiCompositor(
        (ansi) => { compWrites.push(ansi); },
        () => ({ cols: 80, rows: 20 }),
      );
      const theme = resolveTuiTheme('goodvibes-dark', {});
      const state: CompositorRenderState = {
        header: {
          driverId: 'native',
          model: 'openai/gpt-5',
          permissionMode: 'jev-decides',
          activeFleetCount: 0,
          pendingApprovals: 0,
          queuedCount: 0,
          turnRunning: false,
        },
        splash: {
          workingDir: '/tmp/repo',
          model: 'openai/gpt-5',
          provider: 'native',
          toolCount: 4,
          version: '4.0.0-test',
        },
        transcriptLines: ['\x1b[31mcolored line\x1b[0m'],
        composer: new ComposerBuffer(),
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme,
      };
      compositor.enter();
      compositor.render(state);
      const frameOut = compWrites[1] ?? '';
      expect(frameOut).not.toContain(SYNC_OUTPUT_START);
      expect(frameOut).not.toContain(SYNC_OUTPUT_END);
      expect(frameOut).not.toMatch(/\x1b\[(?:3[0-9]|4[0-9]|38;|48;)/);

      // 3c. Inline CLI session under TERM=dumb suppresses DEC 2026, SGR, and `/clear` screen-clear escape
      const dir = makeTmpDir('gv-r15-dumb-');
      const stdin = new PassThrough();
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      stdin.end('/status\n/clear\n/quit\n');
      const code = await runCli({
        argv: ['--inline', '--standalone'],
        cwd: dir,
        isTty: true,
        stdin,
        stdout: (s) => { outChunks.push(s); },
        stderr: (s) => { errChunks.push(s); },
        standaloneDaemonOptions: { dataDir: dir },
      });
      expect(code).toBe(0);
      const joined = outChunks.join('') + errChunks.join('');
      expect(joined).toContain('This is a new chat.');
      expect(joined).not.toContain(SYNC_OUTPUT_START);
      expect(joined).not.toContain(SYNC_OUTPUT_END);
      expect(joined).not.toContain('\x1b[2J');
      expect(joined).not.toContain('\x1b[');
    } finally {
      if (prevTerm !== undefined) process.env['TERM'] = prevTerm;
      else delete process.env['TERM'];
      if (prevNoColor !== undefined) process.env['NO_COLOR'] = prevNoColor;
      else delete process.env['NO_COLOR'];
    }
  });

  test('DiffEngine.diff(oldBuf, newBuf, cursor, clearScreen = true) redraws unchanged rows after wiping the screen', () => {
    const engine = new DiffEngine({ capability: 'truecolor', syncedOutput: false });
    const oldBuf = new TerminalBuffer(24, 3);
    const newBuf = new TerminalBuffer(24, 3);

    oldBuf.blitLine(0, stringToLine('HEADER ROW ONE', { width: 24 }));
    oldBuf.blitLine(1, stringToLine('BODY ROW TWO', { width: 24 }));
    oldBuf.blitLine(2, stringToLine('FOOTER ROW THREE', { width: 24 }));
    oldBuf.clearDirty();

    newBuf.blitLine(0, stringToLine('HEADER ROW ONE', { width: 24 }));
    newBuf.blitLine(1, stringToLine('BODY ROW TWO', { width: 24 }));
    newBuf.blitLine(2, stringToLine('FOOTER ROW THREE', { width: 24 }));
    newBuf.clearDirty();

    // Without clearScreen, identical clean buffers emit nothing
    expect(engine.diff(oldBuf, newBuf, undefined, false)).toBe('');

    // With clearScreen = true, the diff wipes the screen AND redraws all unchanged rows
    const cleared = engine.diff(oldBuf, newBuf, undefined, true);
    expect(cleared).toStartWith('\x1b[H\x1b[2J');
    const plain = stripAnsi(cleared);
    expect(plain).toContain('HEADER ROW ONE');
    expect(plain).toContain('BODY ROW TWO');
    expect(plain).toContain('FOOTER ROW THREE');
  });

  test('TerminalInputDecoder handles \\x00, drops bare C0/C1 controls, recovers Alt+P/_/^/X + key on flushEscape, and protects live Model Workspace modal', async () => {
    const dec = new TerminalInputDecoder();

    // 5a. \x00 maps to Ctrl+Space with no printable `char`
    const nulEvents = dec.feed('\x00');
    expect(nulEvents).toEqual([{ kind: 'key', name: 'space', ctrl: true }]);
    expect(nulEvents[0]?.kind === 'key' ? nulEvents[0].char : 'bad').toBeUndefined();

    // 5b. Bare C0 (0x1c-0x1f) and C1 (0x80-0x9f) controls are never emitted as printable `char`
    expect(dec.feed('\x1c\x1d\x1e\x1f\x80\x85\x90\x9b\x9f')).toEqual([]);
    // Subsequent printable typing works normally
    expect(dec.feed('ok')).toEqual([
      { kind: 'key', name: 'o', char: 'o' },
      { kind: 'key', name: 'k', char: 'k' },
    ]);

    // 5c. Unterminated Alt+P / Alt+_ / Alt+^ / Alt+X + printable typing recovers BOTH keys on flushEscape()
    const altCases: Array<{ readonly raw: string; readonly first: { readonly name: string; readonly shift?: boolean }; readonly ch: string }> = [
      { raw: '\x1bPa', first: { name: 'p', shift: true }, ch: 'a' },
      { raw: '\x1b_b', first: { name: '_' }, ch: 'b' },
      { raw: '\x1b^c', first: { name: '^' }, ch: 'c' },
      { raw: '\x1bXd', first: { name: 'x', shift: true }, ch: 'd' },
    ];
    for (const tc of altCases) {
      const d = new TerminalInputDecoder();
      expect(d.feed(tc.raw)).toEqual([]);
      expect(d.hasPendingEscape()).toBe(true);
      expect(d.flushEscape()).toEqual([
        { kind: 'key', name: tc.first.name, alt: true, ...(tc.first.shift ? { shift: true } : {}) },
        { kind: 'key', name: tc.ch, char: tc.ch },
      ]);
      expect(d.hasPendingEscape()).toBe(false);
    }

    // Real truncated terminal control-string responses still discard cleanly on flushEscape()
    const dcsDec = new TerminalInputDecoder();
    expect(dcsDec.feed('\x1bP>|kitty')).toEqual([]);
    expect(dcsDec.flushEscape()).toEqual([]);
    const apcDec = new TerminalInputDecoder();
    expect(apcDec.feed('\x1b_Gi=1;OK')).toEqual([]);
    expect(apcDec.flushEscape()).toEqual([]);

    // 5d. Live Model Workspace modal: Ctrl+Space (\x00) and \x1c do NOT corrupt filter query
    const dir = makeTmpDir('gv-r15-model-modal-');
    const sess = makeFakeSession('sess-r15-mod');
    const harness = makeHarnessClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        sessions: [sess],
        messagesBySession: { [sess.id]: [] },
      },
      async (method) => {
        if (method === 'providers.list') {
          return {
            providers: [
              { id: 'openai', displayName: 'OpenAI', configured: true, defaultModels: ['openai/gpt-5'] },
              { id: 'anthropic', displayName: 'Anthropic', configured: true, defaultModels: ['anthropic/claude-sonnet-4'] },
            ],
          };
        }
        return {};
      },
    );
    const cmds = createBuiltinSlashCommands();
    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const ready = new Promise<void>((r) => { readyResolve = r; });

    const loop = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 90, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await ready;

    const gridText = (): string =>
      ctrl!.getLastFrame()!.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');

    await ctrl!.openWorkspaceModal('model');
    expect(gridText()).toContain('✦ Models');
    expect(gridText()).toContain('openai');
    expect(gridText()).toContain('anthropic');

    // Feed Ctrl+Space (\x00), FS (\x1c), and C1 (\x85) while Model Workspace modal is focused
    ctrl!.feedInput('\x00\x1c\x85');
    const afterFrame = gridText();
    expect(afterFrame).toContain('✦ Models');
    expect(afterFrame).toContain('openai');
    expect(afterFrame).toContain('anthropic');
    expect(afterFrame).not.toContain('No provider and no model has');

    ctrl!.exit();
    await loop;
  });

  test('Terminal resize (onResize) rebuilds width-dependent transcript Markdown fenced code blocks', async () => {
    const dir = makeTmpDir('gv-r15-resize-');
    const sess = makeFakeSession('sess-r15-resize');
    const codeMd = '```ts\nconst greeting = "hello world";\n```';
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [sess],
      messagesBySession: {
        [sess.id]: [
          {
            id: 'm-code',
            sessionId: sess.id,
            role: 'assistant',
            content: codeMd,
            deliveryState: 'sent',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      },
    });
    const cmds = createBuiltinSlashCommands();
    let cols = 100;
    let rows = 24;
    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const ready = new Promise<void>((r) => { readyResolve = r; });

    const loop = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols, rows }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await ready;

    // The language stands at the right edge of the code's first row.
    const findCodeEdge = (): number => {
      const lines = ctrl!.getLastFrame()!.historyLines.map((line) => line.map((c) => c.char).join('').trimEnd());
      const first = lines.find((l) => /^ {3} +1 .* ts$/.test(l));
      expect(first).toBeDefined();
      return getDisplayWidth(first!);
    };

    const wideEdge = findCodeEdge();
    expect(wideEdge).toBeGreaterThan(80);

    // Shrink terminal width and trigger stdout `resize`
    cols = 54;
    process.stdout.emit('resize');

    const narrowEdge = findCodeEdge();
    expect(narrowEdge).toBeLessThanOrEqual(52);
    expect(narrowEdge).toBeLessThan(wideEdge);

    ctrl!.exit();
    await loop;
  });
});
