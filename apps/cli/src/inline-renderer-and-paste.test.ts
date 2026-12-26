import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInitialClientState,
  type ClientRuntimeState,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { startDaemon } from '@goodvibes/daemon';
import { runContained, spawnContainedProcess } from '@goodvibes/sandbox';
import { runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import { installSshToolOverrides, sshToolProgram, SshToolShimClient, parseSshTarget } from './ssh-remote.ts';
import { CURSOR_MARKER, InlineViewportRenderer } from './tui/accessible.ts';
import { safeTerminalLink as sanitizeSafeTerminalLink } from './tui/ansi-sanitize.ts';
import {
  dimGrid,
  mixHex,
  safeTerminalLink as gridSafeTerminalLink,
  stringToLine,
  TerminalBuffer,
} from './tui/cell-grid.ts';
import { ComposerBuffer, wordWrapLine } from './tui/composer.ts';
import { buildScreenFrame } from './tui/compositor.ts';
import { renderMermaidBlock } from './tui/mermaid.ts';
import { buildSurfaceModalLayer } from './tui/modals.ts';
import { copyToClipboard, SelectionManager } from './tui/selection-clipboard.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { roleLinesToCells } from './tui/syntax-highlighter.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import {
  charDisplayWidth,
  getDisplayWidth,
  stripAnsi,
  TAB_WIDTH,
  truncateDisplay,
  wrapAnsiLineDetailed,
} from './tui/width.ts';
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

function makeFakeSession(id = 's-r4', model?: string): SessionRecord {
  return {
    id,
    projectId: 'p-r4',
    title: 'R4 Test Session',
    driverId: 'native',
    ...(model !== undefined ? { model } : {}),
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
  const state: ClientRuntimeState = {
    ...createInitialClientState(),
    sessions: [session],
    permissionMode: 'jev-decides',
  };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<(st: ClientRuntimeState) => void>();
  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
  const fake = {
    getState: () => state,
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
      for (const fn of eventListeners) fn(env);
    },
    calls,
    state,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => { queueMicrotask(resolve); });
}

async function flushTicks(count = 8): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await flushMicrotasks();
  }
}

describe('inline renderer and paste', () => {
  test('bracketed paste, $EDITOR output, submitted user prompt, and compositor composer strip ANSI & OSC 8', async () => {
    const dataDir = makeTmp('gv-r4-1-');
    const sess = makeFakeSession('s-r4-1');
    const executedLines: string[] = [];
    const { client } = createFakeClient(sess, async () => ({}));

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
      verbose: false,
      toolCount: 10,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
      getEffectiveTheme: () => resolveTuiTheme('goodvibes-dark', { COLORTERM: 'truecolor' }),
      executeLine: async (line) => { executedLines.push(line); },
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    // 1a. Bracketed paste with SGR red + OSC 8 hyperlink into composer
    const payload = 'hello \x1b[31mred\x1b[0m \x1b]8;;https://evil.example\x07click\x1b]8;;\x07';
    ctrl!.feedInput(`\x1b[200~${payload}\x1b[201~`);
    const frameAfterPaste = ctrl!.getLastFrame()!;
    const composerRowText = frameAfterPaste.rows.find((r) => stripAnsi(r).includes('hello red click')) ?? '';
    expect(composerRowText).toContain('hello red click');
    expect(composerRowText).not.toContain('\x1b[31m');
    expect(composerRowText).not.toContain('https://evil.example');
    const pastedLinks = frameAfterPaste.grid.cells.flatMap((row) => row.map((c) => c.link).filter(Boolean));
    expect(pastedLinks).toEqual([]);

    // 1b. Submit composer -> echoed user transcript lines must also have zero ANSI/OSC 8 injection
    ctrl!.feedInput('\r');
    await flushTicks();
    expect(executedLines[0]).toBe('hello red click');
    const frameAfterSubmit = ctrl!.getLastFrame()!;
    const transcriptRow = frameAfterSubmit.rows.find((r) => stripAnsi(r).includes('┃  hello red click')) ?? '';
    expect(transcriptRow).toContain('hello red click');
    expect(transcriptRow).not.toContain('\x1b[31m');
    expect(transcriptRow).not.toContain('https://evil.example');

    // 1c. $EDITOR returning ANSI/OSC 8 text must be stripped before composer.setValue
    const editorScript = join(dataDir, 'fake-editor.sh');
    writeFileSync(
      editorScript,
      `#!/bin/sh\nprintf 'from-ed \\033[31mred\\033[0m \\033]8;;https://evil.example\\007link\\033]8;;\\007' > "$1"\n`,
      'utf8',
    );
    chmodSync(editorScript, 0o700);
    const prevEditor = process.env['EDITOR'];
    const prevVisual = process.env['VISUAL'];
    try {
      process.env['EDITOR'] = editorScript;
      delete process.env['VISUAL'];
      ctrl!.feedInput('\x1be'); // Alt+E -> openExternalEditorNow
      await flushTicks();
      const frameAfterEditor = ctrl!.getLastFrame()!;
      const edRow = frameAfterEditor.rows.find((r) => stripAnsi(r).includes('from-ed red link')) ?? '';
      expect(edRow).toContain('from-ed red link');
      expect(edRow).not.toContain('\x1b[31m');
      expect(edRow).not.toContain('https://evil.example');
      const edLinks = frameAfterEditor.grid.cells.flatMap((row) => row.map((c) => c.link).filter(Boolean));
      expect(edLinks).toEqual([]);
    } finally {
      if (prevEditor === undefined) delete process.env['EDITOR'];
      else process.env['EDITOR'] = prevEditor;
      if (prevVisual === undefined) delete process.env['VISUAL'];
      else process.env['VISUAL'] = prevVisual;
    }

    ctrl!.exit();
    await loopPromise;

    // 1d. Defense-in-depth in compositor.buildScreenFrame: raw ANSI/OSC 8 already inside ComposerBuffer is stripped on render while placeholder keeps styling
    const rawBuf = new ComposerBuffer();
    rawBuf.setValue('typed \x1b[31mred\x1b[0m \x1b]8;;https://evil.example\x07click\x1b]8;;\x07');
    const directFrame = buildScreenFrame(80, 18, {
      header: { driverId: 'native', permissionMode: 'jev-decides', activeFleetCount: 0, pendingApprovals: 0, queuedCount: 0, turnRunning: false },
      splash: { workingDir: dataDir, model: 'auto', provider: 'native', toolCount: 5, version: '4.0.0-test', noColor: false },
      transcriptLines: [],
      composer: rawBuf,
      queued: [],
      fleetPaneOpen: false,
      fleetNodes: [],
      theme: resolveTuiTheme('goodvibes-dark', { COLORTERM: 'truecolor' }),
      noColor: false,
    }, 0);
    const directRow = directFrame.rows.find((r) => stripAnsi(r).includes('typed red click')) ?? '';
    expect(directRow).toContain('typed red click');
    expect(directRow).not.toContain('\x1b[31m');
    expect(directRow).not.toContain('https://evil.example');
    expect(directFrame.grid.cells.flatMap((r) => r.map((c) => c.link).filter(Boolean))).toEqual([]);

    // Empty composer still renders styled placeholder
    const emptyFrame = buildScreenFrame(80, 18, {
      header: { driverId: 'native', permissionMode: 'jev-decides', activeFleetCount: 0, pendingApprovals: 0, queuedCount: 0, turnRunning: false },
      splash: { workingDir: dataDir, model: 'auto', provider: 'native', toolCount: 5, version: '4.0.0-test', noColor: false },
      transcriptLines: [],
      composer: new ComposerBuffer(),
      queued: [],
      fleetPaneOpen: false,
      fleetNodes: [],
      theme: resolveTuiTheme('goodvibes-dark', { COLORTERM: 'truecolor' }),
      noColor: false,
    }, 0);
    const placeholderRow = emptyFrame.rows.find((r) => stripAnsi(r).includes('Ask anything, or type / for commands')) ?? '';
    expect(placeholderRow).toContain('\x1b[');
  });

  test('autonomyLevel high is preserved in session.setOverrides and restored on CLI exit', async () => {
    // 2a. Full-screen TUI Shift+Tab cycling medium -> high passes autonomyLevel: 'high' alongside permissionMode: 'jev-decides'
    const dataDir = makeTmp('gv-r4-2-tui-');
    const sess = makeFakeSession('s-r4-2');
    const { client, calls } = createFakeClient(sess, async (method) => {
      if (method === 'autonomy.get') return { level: 'medium' };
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
      initialModeOverride: 'jev-decides',
      initialAutonomyLevel: 'medium',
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
      getSize: () => ({ cols: 100, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    ctrl!.feedInput('\x1b[Z'); // Shift+Tab cycles medium -> high
    await flushTicks();
    const overrideCall = calls.find((c) => c.method === 'session.setOverrides');
    expect(overrideCall).toBeDefined();
    expect(overrideCall?.params).toEqual({
      sessionId: 's-r4-2',
      permissionMode: 'jev-decides',
      autonomyLevel: 'high',
    });

    // 2b. Onboarding Wizard autonomy change to 'high' ALSO passes autonomyLevel: 'high'
    calls.length = 0;
    await ctrl!.openWorkspaceModal('setup');
    // Navigate from topic 0 (model) to topic 4 (safety) via 4 Right Arrows
    for (let i = 0; i < 4; i += 1) ctrl!.feedInput('\x1b[C');
    // Field 0 on safety is `autonomy` (currently `high`); 6 spaces cycle full AUTONOMY_LEVELS ring back to `high` and mark dirty
    for (let k = 0; k < 6; k += 1) ctrl!.feedInput(' ');
    ctrl!.feedInput('\x13'); // Ctrl+S save
    await flushTicks();
    const wizardOv = calls.find((c) => c.method === 'session.setOverrides');
    expect(wizardOv).toBeDefined();
    expect(wizardOv?.params).toEqual({
      sessionId: 's-r4-2',
      permissionMode: 'jev-decides',
      autonomyLevel: 'high',
    });

    ctrl!.exit();
    await loopPromise;

    // 2c. Real daemon round-trip: pre-existing session override `autonomyLevel: 'high'` MUST be restored intact on CLI exit!
    const daemonDir = makeTmp('gv-r4-2-daemon-');
    const daemon = await startDaemon({
      port: 0,
      dataDir: daemonDir,
      writeDiscoveryFile: true,
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'r4-2', path: daemonDir });
      const created = daemon.engine.createSession({ projectId: proj.id, title: 'High Autonomy Session' });
      daemon.engine.setSessionOverrides(created.id, { permissionMode: 'jev-decides', autonomyLevel: 'high' });

      // Run a quick headless command with `--resume <id> --autonomy low` against this live daemon
      await runCli({
        argv: ['run', '--resume', created.id, '--autonomy', 'low', '--output', 'json', 'hello'],
        cwd: daemonDir,
        standaloneDaemonOptions: { dataDir: daemonDir },
        stdout: () => {},
        stderr: () => {},
      });

      const restored = daemon.engine.getSessionOverrides(created.id);
      expect(restored?.permissionMode).toBe('jev-decides');
      expect(restored?.autonomyLevel).toBe('high');
    } finally {
      await daemon.stop();
    }
  });

  test('InlineViewportRenderer.commitLines clears active inline region, re-renders prevLines, resets cursor offset, and wraps in DEC 2026', () => {
    const out: string[] = [];
    const renderer = new InlineViewportRenderer({ accessible: false, syncedOutput: true, write: (c) => { out.push(c); } });
    renderer.renderInline(['\x1b[32mstatus\x1b[0m', `> ${CURSOR_MARKER}abc`, 'footer']);
    expect(out.length).toBe(1);
    expect(out[0]).toStartWith('\x1b[?2026h');
    expect(out[0]).toEndWith('\x1b[?2026l');

    renderer.commitLines(['committed\x1b[2Jline\nwith newline']);
    expect(out.length).toBe(2);
    const committed = out[1]!;
    expect(committed).toStartWith('\x1b[?2026h');
    expect(committed).toEndWith('\x1b[?2026l');
    // Cleared active inline block from cursor row 1 of 3 -> move up 1 row
    expect(committed).toContain('\x1b[1A\r\x1b[J');
    // Dangerous CSI stripped and embedded newline flattened to space
    expect(committed).toContain('committedline with newline\n');
    expect(committed).not.toContain('\x1b[2J');
    // Active prevLines re-rendered right below committed line
    expect(committed).toContain('\x1b[32mstatus\x1b[0m\n> abc\nfooter\n');

    // Subsequent renderInline moves up all 3 rows (prevCursorUpRows reset to 0), never overwriting committed scrollback
    renderer.renderInline(['\x1b[32mstatus2\x1b[0m', `> ${CURSOR_MARKER}abcd`, 'footer']);
    expect(out[2]).toContain('\x1b[3A\r\x1b[J');

    // Accessible mode remains strictly plain-text linear with zero DEC 2026 or ANSI
    const accOut: string[] = [];
    const acc = new InlineViewportRenderer({ accessible: true, write: (c) => { accOut.push(c); } });
    acc.renderInline(['status']);
    acc.commitLines(['\x1b[31mplain\x1b[0m\nline']);
    expect(accOut[1]).toBe('plain line\n');
    expect(accOut[1]).not.toContain('\x1b');
  });

  test('dimGrid does not double-dim wide-glyph continuation cells', () => {
    const buf = new TerminalBuffer(6, 1);
    const line = stringToLine('\x1b[38;2;200;100;50m\x1b[48;2;40;60;80m中A\x1b[0m', { width: 6 });
    buf.blitLine(0, line);
    dimGrid(buf, { isLight: false, scrimColor: '#000000', amount: 0.62 });

    const expectedFg = mixHex('#c86432', '#000000', 0.62);
    const expectedBg = mixHex('#283c50', '#000000', 0.62);
    const lead = buf.getCell(0, 0)!;
    const cont = buf.getCell(1, 0)!;
    const ascii = buf.getCell(2, 0)!;

    expect(lead.char).toBe('中');
    expect(cont.char).toBe('');
    expect(lead.fg).toBe(expectedFg);
    expect(lead.bg).toBe(expectedBg);
    expect(cont.fg).toBe(expectedFg);
    expect(cont.bg).toBe(expectedBg);
    expect(ascii.fg).toBe(expectedFg);
    expect(ascii.bg).toBe(expectedBg);
  });

  test('tab characters expand consistently across width, cell-grid, syntax-highlighter, and composer', () => {
    expect(TAB_WIDTH).toBe(2);
    expect(charDisplayWidth(0x09)).toBe(2);
    expect(getDisplayWidth('\tfoo')).toBe(5);

    // truncateDisplay & wrapAnsiLineDetailed expand tabs to spaces with zero raw \t
    const trunc = truncateDisplay('a\tbcdef', 5);
    expect(trunc).not.toContain('\t');
    expect(trunc).toBe('a  b…');
    expect(getDisplayWidth(trunc)).toBe(5);

    const wrapped = wrapAnsiLineDetailed('\t\tabcdef', 6);
    expect(wrapped.map((s) => s.text).join('')).not.toContain('\t');
    expect(wrapped[0]?.text).toBe('    ab');
    expect(wrapped[1]?.text).toBe('cdef');

    // stringToLine preserves TAB_WIDTH spaces (not deleting \t)
    const cells = stringToLine('\x1b[31m\tX\x1b[0m', { width: 5 });
    expect(cells.map((c) => c.char)).toEqual([' ', ' ', 'X', ' ', ' ']);
    expect(cells[0]?.fg).toBe('1');
    expect(cells[1]?.fg).toBe('1');
    expect(cells[2]?.fg).toBe('1');

    // roleLinesToCells preserves TAB_WIDTH spaces
    const codeCells = roleLinesToCells([[{ text: '\tconst', role: 'keyword' }]]);
    expect(codeCells[0]!.map((c) => c.char).join('')).toBe('  const');

    // wordWrapLine & ComposerBuffer expand tabs and align cursor accurately
    expect(wordWrapLine('\tabc', 10)[0]?.text).toBe('  abc');
    const comp = new ComposerBuffer();
    comp.setValue('\tabc', 1); // cursor immediately after '\t', before 'a'
    const view = comp.renderWrappedLines(10);
    expect(view.lines).toEqual(['  abc']);
    expect(view.cursorRow).toBe(0);
    expect(view.cursorCol).toBe(2);
  });

  test('SelectionManager.applyHighlight with anchor=bottom skips empty top padding rows', () => {
    const grid = new TerminalBuffer(10, 6);
    for (let y = 0; y < 6; y += 1) {
      grid.blitLine(y, stringToLine(y < 4 ? '          ' : `row-${y - 4}     `, { width: 10 }));
    }
    const sel = new SelectionManager();
    sel.startDrag(0, 0);
    sel.endDrag(5, 0);

    sel.applyHighlight(grid, 0, 6, 0, 2, '#264f78', '#ffffff', 'bottom');
    // Padding rows 0..3 must NOT be highlighted
    for (let y = 0; y < 4; y += 1) {
      expect(grid.getCell(0, y)?.bg).toBe('');
      expect(grid.getCell(4, y)?.bg).toBe('');
    }
    // Viewport row 4 maps to history row 0 -> highlighted cols 0..4
    for (let x = 0; x < 5; x += 1) {
      expect(grid.getCell(x, 4)?.bg).toBe('#264f78');
    }
    expect(grid.getCell(5, 4)?.bg).toBe('');
    // Viewport row 5 maps to history row 1 -> not highlighted
    expect(grid.getCell(0, 5)?.bg).toBe('');
  });

  test('Mermaid flowchart RL points left and flowchart BT emits upward arrows with labels', () => {
    const rl = renderMermaidBlock(['flowchart RL', 'A -->|go| B', 'B -.-> C'], 80);
    expect(rl).not.toBeNull();
    const rlText = rl!.map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(rlText).toContain('[C] ◀┄┄ [B] ◀─(go)─ [A]');
    expect(rlText).not.toContain('──▶');

    const bt = renderMermaidBlock(['flowchart BT', 'A -->|up| B', 'B -.->|dash| C'], 80);
    expect(bt).not.toBeNull();
    const btLines = bt!.map((row) => row.map((c) => c.char).join('').trimEnd());
    const btJoined = btLines.join('\n');
    expect(btJoined).toContain('   ▲');
    expect(btJoined).toContain('   ┆ dash');
    expect(btJoined).toContain('   │ up');
    expect(btJoined).not.toContain('▼');
    // Upward arrow appears ABOVE its stem
    expect(btLines.findIndex((l) => l.includes('   ▲'))).toBeLessThan(btLines.findIndex((l) => l.includes('   ┆ dash')));
  });

  test('Onboarding Wizard resets model to auto (null), edits numeric context.autoCompactThreshold, and persists it as a number', async () => {
    const dataDir = makeTmp('gv-r4-8-');
    const sess = makeFakeSession('s-r4-8', 'gpt-5.4');
    const { client, calls } = createFakeClient(sess, async (method, params) => {
      if (method === 'settings.get' && params['key'] === 'context.autoCompactThreshold') {
        return { value: 80 }; // Numeric value from daemon settings!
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

    await ctrl!.openWorkspaceModal('setup');
    const gridText = (): string =>
      ctrl!.getLastFrame()!.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');

    // Topic 0 (`model`), move down to field 1 (`model`, currently `gpt-5.4`), backspace 7 chars and type `auto`
    ctrl!.feedInput('\x1b[B'); // Down
    for (let i = 0; i < 7; i += 1) ctrl!.feedInput('\x7f');
    ctrl!.feedInput('auto');

    // Navigate to topic 10 (`advanced`) via 10 Right Arrows
    for (let i = 0; i < 10; i += 1) ctrl!.feedInput('\x1b[C');
    // Numeric `80` MUST have been coerced to `'80'` so backspace + typing works!
    expect(gridText()).toContain('80');
    ctrl!.feedInput('\x7f'); // delete '0' -> '8'
    ctrl!.feedInput('5'); // -> '85'
    expect(gridText()).toContain('85');

    // Save with Ctrl+S
    ctrl!.feedInput('\x13');
    await flushTicks();

    const modelUpdate = calls.find((c) => c.method === 'session.update');
    expect(modelUpdate?.params).toEqual({ sessionId: 's-r4-8', model: null });
    const compactSave = calls.find((c) => c.method === 'settings.set' && c.params['key'] === 'context.autoCompactThreshold');
    expect(compactSave?.params).toEqual({ key: 'context.autoCompactThreshold', value: 85 });

    ctrl!.exit();
    await loopPromise;
  });

  test('MCP Workspace modal remove surfaces RPC errors without deleting and clamps selectedIndex on success', async () => {
    const dataDir = makeTmp('gv-r4-9-');
    const sess = makeFakeSession('s-r4-9');
    let failRemove = true;
    const { client } = createFakeClient(sess, async (method) => {
      if (method === 'mcp.servers.list') {
        return {
          servers: [
            { id: 'alpha', transport: 'stdio', status: 'connected', toolCount: 2, target: 'node a.js' },
            { id: 'beta', transport: 'http', status: 'connected', toolCount: 1, target: 'http://127.0.0.1:9001' },
          ],
        };
      }
      if (method === 'mcp.servers.remove') {
        if (failRemove) throw new Error('remove boom');
        return { ok: true };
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

    await ctrl!.openWorkspaceModal('mcp');
    ctrl!.feedInput('\x1b[B'); // Select index 1 (`beta`)
    ctrl!.feedInput('\x04'); // Ctrl+D prompts remove confirmation
    ctrl!.feedInput('y'); // Confirm -> RPC fails!
    await flushTicks();

    // `beta` MUST remain in the list and error MUST be surfaced!
    expect(gridText()).toContain('beta');
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'))).toContain('"beta" could not be removed: remove boom');

    // Now allow remove to succeed
    failRemove = false;
    ctrl!.feedInput('\x04');
    ctrl!.feedInput('y');
    await flushTicks();

    expect(gridText()).not.toContain('● beta');
    expect(gridText()).toContain('● alpha');
    expect(stripAnsi(ctrl!.getLastFrame()!.rows.join('\n'))).toContain('Removed the MCP server "beta"');

    ctrl!.exit();
    await loopPromise;
  });

  test('unified safeTerminalLink, parameterized OSC 8 close, and ITU T.416 colon-SGR parsing', () => {
    // 11a. Unified safeTerminalLink re-exported from cell-grid
    expect(gridSafeTerminalLink).toBe(sanitizeSafeTerminalLink);
    expect(sanitizeSafeTerminalLink('/abs/path/file.ts')).toBe('file:///abs/path/file.ts');
    expect(sanitizeSafeTerminalLink('//evil.example/path')).toBeUndefined();
    expect(sanitizeSafeTerminalLink('https://example.com/\x07bad')).toBeUndefined();
    expect(sanitizeSafeTerminalLink('https://example.com/has space')).toBeUndefined();
    expect(sanitizeSafeTerminalLink('https://example.com/\u202ebidi')).toBeUndefined();
    expect(sanitizeSafeTerminalLink(`https://example.com/${'a'.repeat(2040)}`)).toBeUndefined();

    // 11b. Parameterized OSC 8 close `\x1b]8;id=abc;\x1b\\` clears activeOsc8 in truncateDisplay & wrapAnsiLineDetailed
    const linked = '\x1b]8;id=abc;https://example.com\x1b\\hi\x1b]8;id=abc;\x1b\\ plain-tail-text';
    const trunc = truncateDisplay(linked, 10);
    // Should NOT emit an extra `\x1b]8;;\x1b\\` before `…` because `id=abc;` already closed the hyperlink!
    expect(trunc).not.toContain('\x1b]8;;\x1b\\…');
    expect(trunc).toContain('\x1b]8;id=abc;\x1b\\');

    const wrapped = wrapAnsiLineDetailed(linked, 8);
    expect(wrapped.length).toBeGreaterThan(1);
    // Second wrapped segment MUST NOT re-open the already-closed OSC 8 link!
    expect(wrapped[1]!.text).not.toContain('https://example.com');

    // 11c. Colon-SGR parsing (`38:2::r:g:b`, `48:2:r:g:b`, `38:5:n`, `48:5:n`, `4:3`, `4:0`)
    const sgrLine = stringToLine('\x1b[38:2::255:128:0;48:2:10:20:30;4:3mX\x1b[4:0;38:5:196;48:5:21mY\x1b[0m');
    expect(sgrLine[0]?.char).toBe('X');
    expect(sgrLine[0]?.fg).toBe('#ff8000');
    expect(sgrLine[0]?.bg).toBe('#0a141e');
    expect(sgrLine[0]?.underline).toBe(true);
    expect(sgrLine[1]?.char).toBe('Y');
    expect(sgrLine[1]?.fg).toBe('196');
    expect(sgrLine[1]?.bg).toBe('21');
    expect(sgrLine[1]?.underline).toBe(false);
  });

  test('write over SSH refuses FIFOs (O_NONBLOCK+S_ISREG) and symlinks without hanging', async () => {
    const remoteDir = makeTmp('gv-r4-12-ssh-');
    const fifoPath = join(remoteDir, 'hang.fifo');
    const mkfifoRes = await runContained(['mkfifo', fifoPath], {
      cwd: remoteDir,
      workspaceRoot: remoteDir,
      useBubblewrap: false,
    });
    expect(mkfifoRes.exitCode).toBe(0);

    const outsideDir = makeTmp('gv-r4-12-outside-');
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'outside', 'utf8');
    symlinkSync(outsideFile, join(remoteDir, 'escape-link.txt'));

    const client = new SshToolShimClient(
      parseSshTarget(`dev@example.com:${remoteDir}`),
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
    await client.start();
    try {
      const registry = new ToolRegistry();
      registry.registerAll(createBuiltinCoreTools());
      installSshToolOverrides(registry, client);
      const run = (tool: string, input: unknown) =>
        registry.get(tool)!.execute(input, { sessionId: 's-ssh', workspaceRoot: remoteDir, signal: new AbortController().signal });
      // Writing to a FIFO with no reader MUST reject immediately (never hang!)
      expect((await run('write', { path: 'hang.fifo', content: 'boom' })).error).toBe('"hang.fifo" is not a regular file.');
      // Writing to a symlink out of the workspace MUST reject
      expect((await run('write', { path: 'escape-link.txt', content: 'boom' })).ok).toBe(false);
      expect(readFileSync(outsideFile, 'utf8')).toBe('outside');
      // Normal files are written and edited
      expect((await run('write', { path: 'normal.txt', content: 'safe content' })).ok).toBe(true);
      expect(readFileSync(join(remoteDir, 'normal.txt'), 'utf8')).toBe('safe content');
      expect((await run('edit', { path: 'normal.txt', target: 'safe', replacement: 'verified' })).ok).toBe(true);
      expect(readFileSync(join(remoteDir, 'normal.txt'), 'utf8')).toBe('verified content');
    } finally {
      await client.close();
    }
  });

  test('narrow modal width clamp, work-tree wide-glyph right-clip repair, bounded transcriptBlocks, and clipboard timer cleanup', async () => {
    // 13a. Narrow terminal (cols = 30) modal never exceeds opts.cols
    const narrowLayer = buildSurfaceModalLayer({
      title: 'Narrow Modal Test',
      cols: 30,
      rows: 16,
      bodyLines: ['line one', 'line two'],
    });
    expect(narrowLayer.x).toBeGreaterThanOrEqual(0);
    for (const row of narrowLayer.lines) {
      expect(row.length).toBeLessThanOrEqual(30);
    }

    // 13b. paintWorkTree never leaves an orphan 2-col wide lead glyph at rightmost cell when clipped
    const wideTree = paintWorkTree({
      events: [
        { kind: 'head', id: 'h1', label: '中'.repeat(40) },
        { kind: 'spawn', id: 's1', parent: 'spine', lane: 'sub1', label: '漢'.repeat(40) },
      ],
      width: 33,
      expandedIds: new Set(),
      foldedIds: new Set(),
    });
    for (const row of wideTree.lines.filter(isLine)) {
      expect(row.length).toBe(33);
      const last = row[32]!;
      if (last.char !== '') {
        expect(getDisplayWidth(last.char)).toBeLessThanOrEqual(1);
      }
    }

    // 13c. transcriptBlocks pruning keeps history bounded on overflow even across rebuildTranscriptLines
    const dataDir = makeTmp('gv-r4-13-');
    const sess = makeFakeSession('s-r4-13');
    const { client, state } = createFakeClient(sess, async () => ({}));
    // Hydrate > 10,000 lines of messages
    const hydratedState: ClientRuntimeState = {
      ...state,
      messagesBySession: {
        [sess.id]: Array.from({ length: 5_200 }, (_, i) => ({
          id: `m-${i}`,
          sessionId: sess.id,
          role: 'user' as const,
          content: `msg-line-${i}`,
          deliveryState: 'sent' as const,
          createdAt: i + 1,
          updatedAt: i + 1,
        })),
      },
    };
    const origGetState = client.getState.bind(client);
    (client as unknown as { getState: () => ClientRuntimeState }).getState = () => ({
      ...origGetState(),
      messagesBySession: hydratedState.messagesBySession,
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
      getSize: () => ({ cols: 80, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    const frame = ctrl!.getLastFrame()!;
    expect(frame.historyLines.length).toBeLessThanOrEqual(10_000);
    // Earliest pruned messages must be gone while newest messages remain
    const historyText = frame.historyLines.map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(historyText).not.toContain('msg-line-0\n');
    expect(historyText).toContain('msg-line-5199');
    ctrl!.exit();
    await loopPromise;

    // 13d. copyToClipboard spawns resolved binary path from whichImpl and cleans up its timeout cleanly
    const oscOut: string[] = [];
    // Takes all it is given. One that ends before that has copied nothing.
    const catBin = Bun.which('cat') ?? '/usr/bin/cat';
    const outcome = await copyToClipboard('clipboard-ok', {
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      whichImpl: () => catBin,
      cwd: dataDir,
      writeTerminal: (s) => { oscOut.push(s); },
    });
    expect(outcome).toBe('copied');
    expect(oscOut).toEqual([]);
  });
});
