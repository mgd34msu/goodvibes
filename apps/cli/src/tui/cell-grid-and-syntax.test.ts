import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { diffText, type AttachmentRecord, type EventEnvelope, type SessionRecord } from '@goodvibes/contracts';
import {
  composeLayers,
  createEmptyCell,
  DiffEngine,
  dimGrid,
  stampLayer,
  stringToLine,
  TerminalBuffer,
  type SurfaceLayer,
} from './cell-grid.ts';
import { ComposerBuffer } from './composer.ts';
import { buildScreenFrame } from './compositor.ts';
import { createBuiltinSlashCommands, buildSlashCommandMap } from '../commands.ts';
import { FilesBeside } from '../async-file-writer.ts';
import { followEvent } from '../test-live-state.ts';
import { runFullScreenTuiSession, sanitizeTranscriptAnsi, type FullScreenTuiController } from './session-loop.ts';
import {
  detectInlineImageProtocol,
  encodeITerm2Image,
  encodeKittyGraphics,
  renderInlineImage,
} from './inline-images.ts';
import {
  formatKeyCombo,
  KeybindingsManager,
  KillRing,
  parseKeyText,
  wordBoundaryBack,
  wordBoundaryForward,
} from './keybindings.ts';
import { renderMermaidBlock } from './mermaid.ts';
import {
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildOnboardingWizardModal,
  filterBookmarks,
  groupModelCatalog,
  withReviewComment,
} from './modals.ts';
import {
  buildOscPaletteProbeBatch,
  classifyLuminance,
  OscPaletteFilter,
  parseOscColorToHex,
} from './palette-probe.ts';
import { renderMarkdownAnsi } from './renderer.ts';
import {
  BookmarkStore,
  clipboardWritePrograms,
  copyToClipboard,
  createTerminalLifecycle,
  detectImageMimeFromBytes,
  encodeOsc52Copy,
  SelectionManager,
  TERM_KEYBOARD_EXT_DISABLE,
  TERM_KEYBOARD_EXT_ENABLE,
  TERM_MOUSE_DISABLE,
} from './selection-clipboard.ts';
import { computeSemanticDiff, formatSemanticDiffChip } from './semantic-diff.ts';
import { highlightCodeLinesRegex, SyntaxHighlighter } from './syntax-highlighter.ts';
import { isLightTuiTheme, resolveTuiTheme } from './themes.ts';
import {
  gutterWidthForSlots,
  layoutLaneGraph,
  paintWorkTree,
  WorkTreeFocusController,
  WorkTreeFoldStore,
  type LaneEvent,
} from './work-tree.ts';
import { isLine } from './wrap-cache.ts';

describe('2D Cell-grid, COW buffers, modal dimming, and DiffEngine', () => {
  test('TerminalBuffer COW aliasing clones lazily on mutation and keeps idempotent writes clean', () => {
    const front = new TerminalBuffer(20, 4);
    front.blitLine(0, stringToLine('Hello world', { width: 20 }));
    front.blitLine(1, stringToLine('Second row', { width: 20 }));
    front.clearDirty();

    const back = new TerminalBuffer(20, 4);
    back.reset(20, 4, front);
    expect(back.cells[0]).toBe(front.cells[0]);
    expect(back.dirtyRows[0]).toBe(false);

    // Idempotent write does not clone or mark dirty
    const origCell = back.getCell(0, 0)!;
    back.setCell(0, 0, { ...origCell });
    expect(back.cells[0]).toBe(front.cells[0]);
    expect(back.dirtyRows[0]).toBe(false);

    // Actual mutation clones only row 0 and marks row 0 dirty
    back.setCell(0, 0, { ...origCell, char: 'X' });
    expect(back.cells[0]).not.toBe(front.cells[0]);
    expect(back.dirtyRows[0]).toBe(true);
    expect(back.cells[1]).toBe(front.cells[1]);
    expect(front.getCell(0, 0)?.char).toBe('H');
  });

  test('wide glyphs create continuation cells and stampLayer repairs split wide-glyph edges', () => {
    const base = new TerminalBuffer(12, 2);
    // '界' occupies columns 0 (lead) and 1 (continuation '')
    base.blitLine(0, stringToLine('界abc', { width: 12 }));
    expect(base.getCell(0, 0)?.char).toBe('界');
    expect(base.getCell(1, 0)?.char).toBe('');
    expect(base.getCell(2, 0)?.char).toBe('a');

    // Stamp a layer starting at col 1 (splitting the wide glyph!)
    const overlay: SurfaceLayer = {
      x: 1,
      y: 0,
      dim: false,
      lines: [stringToLine('Z', { width: 1 })],
    };
    stampLayer(base, overlay);
    // Left half at col 0 must be repaired to space so no orphan half-glyph corrupts terminal alignment
    expect(base.getCell(0, 0)?.char).toBe(' ');
    expect(base.getCell(1, 0)?.char).toBe('Z');
  });

  test('dimGrid applies dark/light scrims, strips bold, and stampLayer preserves half-block cap bg', () => {
    const base = new TerminalBuffer(16, 4);
    base.blitLine(0, stringToLine('\x1b[1;38;2;255;255;255;48;2;32;64;96mHello\x1b[0m', { width: 16 }));
    dimGrid(base, { isLight: false, terminalBg: '#0d1117', terminalFg: '#e6edf3' });
    expect(base.getCell(0, 0)?.bold).toBe(false);
    expect(base.getCell(0, 0)?.fg).not.toBe('#ffffff');
    const dimmedBg = base.getCell(0, 0)!.bg;

    // Half-block cap with bg: '' must keep dimmedBg underneath
    const capLayer: SurfaceLayer = {
      x: 0,
      y: 0,
      dim: false,
      lines: [[{ ...createEmptyCell(), char: '▄', fg: '#161b22', bg: '', chrome: true }]],
    };
    stampLayer(base, capLayer);
    expect(base.getCell(0, 0)?.char).toBe('▄');
    expect(base.getCell(0, 0)?.bg).toBe(dimmedBg);
  });

  test('composeLayers dims background for dim:true modals and DiffEngine handles OSC 8 + color downsampling', () => {
    const base = new TerminalBuffer(30, 6);
    base.blitLine(0, stringToLine('\x1b]8;;https://example.com\x1b\\Click\x1b]8;;\x1b\\', { width: 30 }));
    // Unsafe OSC 8 URL must be rejected at parse time
    base.blitLine(1, stringToLine('\x1b]8;;javascript:alert(1)\x1b\\Safe\x1b]8;;\x1b\\', { width: 30 }));
    expect(base.getCell(0, 0)?.link).toBe('https://example.com');
    expect(base.getCell(0, 1)?.link).toBeUndefined();

    const engineTrue = new DiffEngine({ capability: 'truecolor', syncedOutput: true });
    const outTrue = engineTrue.diff(null, base, { row: 1, col: 1, visible: false });
    expect(outTrue).toContain('\x1b]8;;https://example.com\x1b\\');
    expect(outTrue).toContain('\x1b]8;;\x1b\\');

    const engineNone = new DiffEngine({ capability: 'none', syncedOutput: false });
    const outNone = engineNone.diff(null, base, { row: 1, col: 1, visible: false });
    expect(outNone).not.toContain('\x1b[38;2;');

    const modalLayer: SurfaceLayer = {
      x: 4,
      y: 2,
      dim: true,
      lines: [stringToLine('Modal', { width: 10, chrome: true })],
    };
    composeLayers(base, [modalLayer], { isLight: false });
    expect(base.getCell(4, 2)?.char).toBe('M');
  });
});

describe('web-tree-sitter SyntaxHighlighter, ASCII Mermaid, and Inline Images', () => {
  test('SyntaxHighlighter parses real TypeScript via web-tree-sitter WASM, caches RoleLines, and falls back for unknown langs', async () => {
    const hl = new SyntaxHighlighter();
    let readyCount = 0;
    const unsub = hl.onReady(() => { readyCount += 1; });

    const code = 'const answer: number = 42;\n// greeting\nexport function hi() { return "ok"; }';
    // Initial call returns null while async WASM loads, regex fallback works synchronously
    const fallback = hl.highlightOrFallback(code, 'ts');
    expect(fallback.length).toBe(3);
    expect(fallback[0]!.some((t) => t.role === 'keyword' && t.text === 'const')).toBe(true);

    await hl.settle();
    const cached = hl.highlight(code, 'ts');
    expect(cached).not.toBeNull();
    expect(cached!.length).toBe(3);
    expect(cached![1]!.some((t) => t.role === 'comment')).toBe(true);
    expect(cached![2]!.some((t) => t.role === 'string')).toBe(true);
    expect(readyCount).toBeGreaterThanOrEqual(1);

    // Unsupported grammar falls back cleanly without throwing
    const rustFallback = highlightCodeLinesRegex('pub fn main() { let x = 7; }', 'rust');
    expect(rustFallback[0]!.some((t) => t.role === 'keyword' && t.text === 'fn')).toBe(true);
    unsub();
  });

  test('renderMermaidBlock renders flowchart + OSC 8 click links, sequence, state, and pie diagrams', () => {
    const flow = renderMermaidBlock(
      [
        'flowchart TD',
        'A[Start] --> B[Run Tests]',
        'B --> C[Ship]',
        'click B "https://docs.goodvibes.dev/tests"',
      ],
      60,
    );
    expect(flow).not.toBeNull();
    const hasLink = flow!.some((line) => line.some((c) => c.link === 'https://docs.goodvibes.dev/tests'));
    expect(hasLink).toBe(true);

    const seq = renderMermaidBlock(['sequenceDiagram', 'Alice->>Bob: Hello', 'Bob-->>Alice: Hi'], 60);
    expect(seq).not.toBeNull();
    expect(seq!.map((l) => l.map((c) => c.char).join('')).join('\n')).toContain('Alice');

    const state = renderMermaidBlock(['stateDiagram-v2', '[*] --> Idle', 'Idle --> Running'], 60);
    expect(state).not.toBeNull();

    const pie = renderMermaidBlock(['pie title Share', '"TypeScript" : 80', '"Rust" : 20'], 60);
    expect(pie).not.toBeNull();

    expect(renderMermaidBlock(['gantt', 'title Unsupported'], 60)).toBeNull();
    expect(renderMermaidBlock(['flowchart TD', 'A --> B'], 12)).toBeNull();

    // An arrow is drawn only where the chart has one, and a line that isn't understood never goes missing without a word.
    const split = renderMermaidBlock(['flowchart TD', 'A[Start] --> B[Left] & C[Right]', 'B --> D[Finish]', 'C --> D'], 60)!
      .map((line) => line.map((c) => c.char).join('').trimEnd());
    expect(split.filter((row) => /[▼▶]/.test(row)).map((row) => row.trim())).toEqual(['├──▶ Right', '▼', '└──▶ Finish', '▼']);
    expect(renderMermaidBlock(['flowchart TD', 'A --> B', 'B ==?? C'], 60)).toBeNull();

    const md = renderMarkdownAnsi('```mermaid\nflowchart LR\nA[In] --> B[Out]\n```', resolveTuiTheme('goodvibes-dark'), 72);
    expect(md).toContain('mermaid');
    expect(md).toContain('In');
  });

  test('inline images enforce Kitty chunking, WezTerm non-PNG fallback, breakout stripping, and --accessible suppression', () => {
    expect(detectInlineImageProtocol({ KITTY_WINDOW_ID: '1' })).toBe('kitty');
    expect(detectInlineImageProtocol({ TERM_PROGRAM: 'iTerm.app' })).toBe('iterm2');
    expect(detectInlineImageProtocol({ TERM: 'xterm-256color' })).toBe('none');

    // Large payload (> 4096 base64 chars) chunks into m=1 ... m=0 frames and strips breakout escapes
    const bigB64 = `${'A'.repeat(5000)}\x1b\\BREAKOUT`;
    const kittySeq = encodeKittyGraphics(bigB64, { columns: 40 });
    expect(kittySeq).toContain('\x1b_Ga=T,f=100,q=2,c=40,m=1;');
    expect(kittySeq).toContain('\x1b_Gm=0;');
    // The injected early ST (`\x1b\\`) before `BREAKOUT` must have been stripped so only two APC frames exist
    expect(kittySeq.split('\x1b_G').length - 1).toBe(2);
    expect(kittySeq.includes('\x1b\\BREAKOUT')).toBe(false);

    // Non-PNG on WezTerm falls back to iTerm2 OSC 1337
    const wezJpeg = renderInlineImage(
      { base64: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==', mediaType: 'image/jpeg', alt: 'photo' },
      { env: { TERM_PROGRAM: 'WezTerm' } },
    );
    expect(wezJpeg).toContain('\x1b]1337;File=inline=1');

    // Accessible mode suppresses escape sequences entirely
    const acc = renderInlineImage(
      { base64: 'AAAA', mediaType: 'image/png', alt: 'diagram' },
      { protocol: 'kitty', accessible: true },
    );
    expect(acc).toBe('[Image: diagram]');
    expect(encodeITerm2Image('AAAA', { columns: 20 })).toContain('width=20');
  });
});

describe('Work Tree, Focus Controller, Fold Store, and Semantic Diffs', () => {
  test('layoutLaneGraph handles parallel lanes, crossings, merges, and paintWorkTree enforces caps & focus controller', () => {
    const events: LaneEvent[] = [
      { kind: 'head', id: 'h1', label: 'Session' },
      { kind: 'spawn', id: 's1', parent: 'spine', lane: 'sub1', label: 'research', agentId: 'ag-1' },
      {
        kind: 'bead',
        id: 'b1',
        lane: 'spine',
        tool: 'read',
        arg: 'src/auth.ts',
        status: 'ok',
        body: { kind: 'code', path: 'src/auth.ts', firstLine: 40, text: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') },
      },
      { kind: 'bead', id: 'b2', lane: 'sub1', tool: 'grep', arg: 'token', status: 'ok' },
      { kind: 'merge', id: 'm1', lanes: ['sub1'] },
      { kind: 'answer', id: 'a1', label: 'Fixed' },
    ];
    const layout = layoutLaneGraph(events);
    expect(layout.maxSlots).toBe(2);
    expect(layout.gutterWidth).toBe(gutterWidthForSlots(2));

    const ctrl = new WorkTreeFocusController();
    const paintedCollapsed = paintWorkTree({ events, width: 80 });
    expect(paintedCollapsed.blocks.length).toBeGreaterThanOrEqual(2);

    // Alt+Up enters focus on latest bead
    const enterAct = ctrl.handleKey({ name: 'up', alt: true }, paintedCollapsed.blocks);
    expect(enterAct.handled).toBe(true);
    expect(ctrl.isFocused()).toBe(true);

    // Right opens a long read at its first lines, second Right shows the rest
    ctrl.handleKey({ name: 'up' }, paintedCollapsed.blocks); // move to b1
    ctrl.handleKey({ name: 'right' }, paintedCollapsed.blocks);
    expect(ctrl.getExpandedIds().size).toBe(1);
    const paintedExpanded = paintWorkTree({
      events,
      width: 80,
      expandedIds: ctrl.getExpandedIds(),
      focusedId: ctrl.getFocusedId(),
    });
    const shown = (lines: typeof paintedExpanded.lines): string => lines.filter(isLine).map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(shown(paintedExpanded.lines)).toContain('51   line 12');
    expect(shown(paintedExpanded.lines)).toContain('8 more lines');
    ctrl.handleKey({ name: 'right' }, paintedExpanded.blocks);
    const paintedWhole = paintWorkTree({ events, width: 80, expandedIds: ctrl.getExpandedIds(), uncappedIds: ctrl.getUncappedIds() });
    expect(shown(paintedWhole.lines)).toContain('59   line 20');
    expect(shown(paintedWhole.lines)).not.toContain('more lines');

    // `y` copies focused block; typing regular char exits focus with passThrough
    const copyAct = ctrl.handleKey({ name: 'y' }, paintedExpanded.blocks);
    expect(copyAct.copyBlock).toBeDefined();
    const passAct = ctrl.handleKey({ name: 'a' }, paintedExpanded.blocks);
    expect(passAct.passThrough).toBe(true);
    expect(ctrl.isFocused()).toBe(false);
  });

  test('WorkTreeFoldStore persists folds atomically with 0o600 and computeSemanticDiff detects symbols & imports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mf-fold-'));
    try {
      const store = new WorkTreeFoldStore(join(dir, 'folds.json'));
      const files = new FilesBeside();
      files.order(store.saveForSession('s', { 'bead-1': true, 'bead-2': false }));
      files.finish();
      expect(new WorkTreeFoldStore(store.filePath).loadForSession('s')).toEqual({ 'bead-1': true, 'bead-2': false });
      expect(statSync(store.filePath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const before = [
      'import { a } from "./a";',
      'export function alpha() { return 1; }',
      'export function legacy() { return 0; }',
    ].join('\n');
    const after = [
      'import { a } from "./a";',
      'import { b } from "./b";',
      'export function alpha() { return 2; }',
      'export class Beta {}',
    ].join('\n');
    const diff = computeSemanticDiff(before, after);
    expect(diff.symbols.some((s) => s.name === 'Beta' && s.change === 'added')).toBe(true);
    expect(diff.symbols.some((s) => s.name === 'legacy' && s.change === 'removed')).toBe(true);
    expect(diff.symbols.some((s) => s.name === 'alpha' && s.change === 'modified')).toBe(true);
    expect(diff.imports.some((i) => i.specifier === './b' && i.change === 'added')).toBe(true);
    const chip = formatSemanticDiffChip(diff);
    expect(chip).toContain('Beta');
    expect(chip).toContain('legacy');
    expect(chip).toContain('alpha');
  });
});

describe('Selection, Clipboard, Bookmarks, Palette Probe, Keybindings, KillRing & Modals', () => {
  test('SelectionManager strips chrome, rejoins soft-wrapped rows, and copyToClipboard falls back to OSC 52 over SSH', async () => {
    const grid = new TerminalBuffer(20, 3);
    const l0 = stringToLine('│ hello ', { width: 20 });
    l0[0]!.chrome = true;
    l0[1]!.chrome = true;
    const l1 = stringToLine('│ world', { width: 20 });
    l1[0]!.chrome = true;
    l1[1]!.chrome = true;
    l1[0]!.wrapJoin = ' '; // soft-wrapped continuation of row 0 with space join
    grid.blitLine(0, l0);
    grid.blitLine(1, l1);

    const sel = new SelectionManager();
    sel.startDrag(0, 0);
    sel.updateDrag(10, 1);
    sel.endDrag(10, 1);
    expect(sel.hasSelection()).toBe(true);
    const extracted = await sel.getSelectedText(grid.cells);
    expect(extracted).toBe('hello world');

    // SSH guard forces empty local clipboard programs and uses bare OSC 52
    expect(clipboardWritePrograms('linux', { SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 50000', DISPLAY: ':0' })).toEqual([]);
    const sent: string[] = [];
    const outcome = await copyToClipboard('copied text', {
      env: { SSH_TTY: '/dev/pts/0' },
      writeTerminal: (s) => { sent.push(s); },
    });
    expect(outcome).toBe('sent');
    expect(sent[0]).toBe(encodeOsc52Copy('copied text'));

    expect(detectImageMimeFromBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(detectImageMimeFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectImageMimeFromBytes(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBeNull();
  });

  test('BookmarkStore keys strictly by collapseKey and createTerminalLifecycle restores idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mf-bm-'));
    try {
      const store = new BookmarkStore(join(dir, 'bookmarks.json'), join(dir, 'saved'));
      const added = store.toggle('bead:1', 'Read auth.ts');
      expect(added.bookmarked).toBe(true);
      const savedPath = store.saveToFile('export const x = 1;\n', 'ts', 'bead:1');
      expect(store.savedFileFor('bead:1')).toBe(savedPath);
      expect(readFileSync(savedPath, 'utf8')).toContain('export const x = 1;');
      expect(filterBookmarks(store.list(), 'auth').length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const writes: string[] = [];
    const lc = createTerminalLifecycle({
      write: (s) => { writes.push(s); },
      inlineMode: false,
      mouseCapture: true,
    });
    lc.enter();
    expect(writes.join('')).toContain(TERM_KEYBOARD_EXT_ENABLE);
    lc.restore();
    const afterFirst = writes.join('');
    expect(afterFirst).toContain(TERM_MOUSE_DISABLE);
    expect(afterFirst).toContain(TERM_KEYBOARD_EXT_DISABLE);
    // Idempotent second restore emits nothing
    const lenBefore = writes.length;
    lc.restore();
    expect(writes.length).toBe(lenBefore);
  });

  test('OscPaletteFilter parses split OSC 11/10/4 chunks and preserves user keystrokes', () => {
    expect(buildOscPaletteProbeBatch()).toContain('\x1b]11;?\x1b\\');
    expect(parseOscColorToHex('rgb:ffff/ffff/ffff')).toBe('#ffffff');
    expect(parseOscColorToHex('rgb:0d0d/1111/1717')).toBe('#0d1117');
    expect(classifyLuminance('#ffffff')).toBe('light');
    expect(classifyLuminance('#0d1117')).toBe('dark');

    const filter = new OscPaletteFilter();
    // Split OSC 11 reply across chunks with real user input before and after
    const p1 = filter.feed('hi\x1b]11;rgb:f0');
    const p2 = filter.feed('f0/f0f0/f0f0\x1b\\!');
    expect(p1 + p2).toBe('hi!');
    const pal = filter.getPalette();
    expect(pal.mode).toBe('light');
    expect(pal.background).toBe('#f0f0f0');

    const autoLight = resolveTuiTheme('auto', {}, undefined, 'light');
    expect(isLightTuiTheme(autoLight)).toBe(true);
  });

  test('KeybindingsManager, KillRing, ComposerBuffer Emacs editing, and all 7 dedicated workspace modals work', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mf-kb-'));
    try {
      expect(parseKeyText('leader m')?.leader).toBe(true);
      expect(formatKeyCombo({ key: 'k', ctrl: true })).toBe('Ctrl+K');

      const kb = new KeybindingsManager(join(dir, 'keybindings.json'));
      kb.registerContext({
        id: 'chat',
        title: 'Chat',
        actions: [
          { id: 'chat.palette', label: 'Command Palette', defaultBindings: ['ctrl+k'] },
          { id: 'chat.models', label: 'Models', defaultBindings: ['leader m'] },
        ],
      });
      expect(kb.translateNavigation({ name: 'escape' })).toBe('back');
      kb.setBinding('chat.models', ['ctrl+k']);
      expect(kb.getConflicts().length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Emacs KillRing + ComposerBuffer + Unicode boundaries
    expect(wordBoundaryBack('hello café world', 10)).toBe(6);
    expect(wordBoundaryForward('hello café world', 0)).toBe(5);
    const ring = new KillRing();
    ring.push('first');
    ring.push('second');
    expect(ring.yank(0)).toBe('second');
    expect(ring.yankPop()?.text).toBe('first');

    const comp = new ComposerBuffer();
    comp.setValue('alpha beta gamma');
    expect(comp.killWordBackward()).toBe('gamma');
    expect(comp.getDisplayText()).toBe('alpha beta ');
    expect(comp.killToLineStart()).toBe('alpha beta ');
    expect(comp.yank()).toBe(true);
    expect(comp.getDisplayText()).toBe('alpha beta ');
    expect(comp.yankPop()).toBe(true);
    expect(comp.getDisplayText()).toBe('gamma');

    // All 7 dedicated workspace modals render valid SurfaceLayers
    const ctxLayer = buildContextInspectorModal({
      cols: 100,
      rows: 30,
      contextWindow: 100_000,
      systemTokens: 1_000,
      toolSchemaTokens: 500,
      messages: [{ role: 'user', label: 'hello', tokens: 20 }],
    });
    expect(ctxLayer.dim).toBe(true);

    const cmpLayer = buildCompactionModal({
      cols: 100,
      rows: 30,
      entries: [{ snapshotId: 'snap-1', createdAt: '2026-01-01', trigger: 'auto', beforeMessages: 20, afterMessages: 4, beforeTokens: 50_000, afterTokens: 10_000, qualityGrade: 'A', qualityScore: 0.95 }],
      selectedIndex: 0,
    });
    expect(cmpLayer.lines.length).toBeGreaterThan(4);

    const chgLayer = buildChangesModal({
      mode: 'workspace',
      scope: 'working',
      files: [{ path: 'src/a.ts', added: 5, removed: 2 }],
      selectedIndex: 0,
      cols: 100,
      rows: 30,
    });
    expect(chgLayer.lines.length).toBeGreaterThan(4);
    const commented = withReviewComment(withReviewComment('What I typed', 'src/a.ts', 'Rename'), 'b.ts', 'Drop it');
    expect(commented).toBe('What I typed\n\nPlease address these diff review comments:\n1. src/a.ts — Rename\n2. b.ts — Drop it');

    const bmLayer = buildBookmarksModal({ items: [], query: '', selectedIndex: 0, cols: 100, rows: 30 });
    expect(bmLayer.dim).toBe(true);

    const mcpLayer = buildMcpWorkspaceModal({
      mode: 'browse',
      servers: [{ id: 'github', scope: 'project', transport: 'http', status: 'connected', toolCount: 5, target: 'https://mcp.example.com' }],
      query: '',
      selectedIndex: 0,
      cols: 100,
      rows: 30,
    });
    expect(mcpLayer.lines.length).toBeGreaterThan(4);

    const sections = groupModelCatalog(
      [
        { id: 'claude-sonnet-4', provider: 'anthropic', family: 'claude', pricingTier: 'standard', qualityTier: 'frontier', available: true, pinRank: 0 },
        { id: 'llama3', provider: 'ollama', family: 'llama', pricingTier: 'free', qualityTier: 'fast', available: true },
      ],
      { groupBy: 'pricingTier', categoryFilter: 'all', availableOnly: true },
    );
    expect(sections[0]?.title).toBe('Pinned');
    const modLayer = buildModelWorkspaceModal({
      models: [{ id: 'llama3', provider: 'ollama', pricingTier: 'free', available: true }],
      query: '',
      categoryFilter: 'all',
      availableOnly: true,
      groupBy: 'provider',
      selectedIndex: 0,
      cols: 100,
      rows: 30,
    });
    expect(modLayer.dim).toBe(true);

    const setupLayer = buildOnboardingWizardModal({
      topic: 'model',
      fields: [{ id: 'm', label: 'Model', kind: 'modelPicker', description: 'Pick default model', value: 'claude-sonnet-4' }],
      selectedIndex: 0,
      cols: 100,
      rows: 30,
    });
    expect(setupLayer.dim).toBe(true);

    // Compositor renders Autonomy Level dial (`YOLO!`) cleanly in header
    const frame = buildScreenFrame(
      100,
      24,
      {
        header: {
          driverId: 'native',
          model: 'test',
          permissionMode: 'yolo',
          autonomyLevel: 'yolo',
          activeFleetCount: 0,
          pendingApprovals: 0,
          queuedCount: 0,
          turnRunning: false,
        },
        splash: { workingDir: '/tmp', model: 'test', provider: 'native', toolCount: 10, version: '4.0.0' },
        transcriptLines: [],
        composer: new ComposerBuffer(),
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme: resolveTuiTheme('goodvibes-dark'),
      },
      0,
    );
    expect(frame.rows.at(-1) ?? '').toContain('YOLO!');
  });

  test('cell-grid & width hardening: resize clear inside DEC 2026, combining marks on wide glyphs, APC skip, OSC 8 wrap preservation', () => {
    // 1. Resize clear emitted INSIDE DEC 2026 sync frame
    const buf = new TerminalBuffer(20, 4);
    buf.blitLine(0, stringToLine('hello', { width: 20 }));
    const engine = new DiffEngine({ capability: 'truecolor', syncedOutput: true });
    const out = engine.diff(null, buf, { row: 1, col: 1, visible: false }, true);
    expect(out.startsWith('\x1b[?2026h\x1b[H\x1b[2J')).toBe(true);
    expect(out.endsWith('\x1b[?2026l')).toBe(true);

    // 2. Kitty APC payload passed to stringToLine is skipped cleanly (never leaks raw base64 text)
    const cleanFromApc = stringToLine('A\x1b_Ga=T,f=100,q=2;AAAA\x1b\\B', { width: 10 });
    expect(cleanFromApc.map((c) => c.char).join('').trim()).toBe('AB');

    // 3. Combining mark following a wide glyph attaches to the lead cell (not dropped)
    const wideComb = stringToLine('界\u0301x', { width: 10 });
    expect(wideComb[0]?.char).toBe('界\u0301');
    expect(wideComb[1]?.char).toBe('');
    expect(wideComb[2]?.char).toBe('x');

    // 4. Wide glyph at exact right edge of TerminalBuffer is clamped to space (never orphan wrap)
    const edgeBuf = new TerminalBuffer(3, 1);
    edgeBuf.blitLine(0, [
      { ...createEmptyCell(), char: 'a' },
      { ...createEmptyCell(), char: 'b' },
      { ...createEmptyCell(), char: '界' },
    ]);
    expect(edgeBuf.getCell(2, 0)?.char).toBe(' ');

    // 5. sanitizeTranscriptAnsi preserves validated OSC 8 hyperlinks while stripping unsafe OSC/APC
    const kept = sanitizeTranscriptAnsi('\x1b]8;;https://docs.example.com\x1b\\Link\x1b]8;;\x1b\\\x1b]52;c;YQ==\x07\x1b_Gfoo\x1b\\');
    expect(kept).toContain('\x1b]8;;https://docs.example.com\x1b\\');
    expect(kept).not.toContain('52;c;');
    expect(kept).not.toContain('_Gfoo');

    // 6. stampLayer preserves unstyled wide-glyph continuation cells and clamps left-clipped continuations at x=0
    const wideBg = new TerminalBuffer(6, 1);
    wideBg.blitLine(0, stringToLine('abcdef', { width: 6 }));
    stampLayer(wideBg, { x: 0, y: 0, dim: false, lines: [stringToLine('界x', { width: 3 })] });
    expect(wideBg.getCell(0, 0)?.char).toBe('界');
    expect(wideBg.getCell(1, 0)?.char).toBe('');
    expect(wideBg.getCell(2, 0)?.char).toBe('x');

    const leftClip = new TerminalBuffer(4, 1);
    leftClip.blitLine(0, stringToLine('abcd', { width: 4 }));
    stampLayer(leftClip, { x: -1, y: 0, dim: false, lines: [stringToLine('界x', { width: 3 })] });
    expect(leftClip.getCell(0, 0)?.char).toBe(' ');
    expect(leftClip.getCell(1, 0)?.char).toBe('x');

    // 7. stringToLine strips C0/C1 control chars and bidi overrides from w===0 branch
    const strippedBidi = stringToLine('a\x07\u202eb', { width: 6 });
    expect(strippedBidi.map((c) => c.char).join('').trim()).toBe('ab');
  });

  test('runFullScreenTuiSession end-to-end: standalone Esc works, 7 workspace modals interactive, Work Tree renders & folds visibly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mf-tui-e2e-'));
    try {
      const listeners = new Set<(env: EventEnvelope) => void>();
      const stateListeners = new Set<(st: ClientRuntimeState) => void>();
      const session: SessionRecord = {
        id: 'sess-1',
        projectId: 'proj-1',
        title: 'Demo session',
        driverId: 'native',
        model: 'claude-sonnet-4',
        status: 'idle',
        activeTurnId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const fetched: unknown[] = [];
      let state: ClientRuntimeState = {
        ...createInitialClientState(),
        connection: 'connected',
        permissionMode: 'jev-decides',
        sessions: [session],
        messagesBySession: { 'sess-1': [{ id: 'm1', sessionId: 'sess-1', role: 'user', content: 'Inspect repo', createdAt: 1, updatedAt: 1, deliveryState: 'sent' }] },
      };
      const emit = (seq: number, event: EventEnvelope['event']): void => {
        const env: EventEnvelope = { seq, eventId: `ev-${seq}`, ts: Date.now(), sessionId: 'sess-1', event };
        state = followEvent(state, env);
        for (const fn of stateListeners) fn(state);
        for (const fn of listeners) fn(env);
      };
      const fakeClient = {
        getState: () => state,
        serviceNow: () => Date.now(),
        subscribeEvents: (fn: (env: EventEnvelope) => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        subscribeState: (fn: (st: ClientRuntimeState) => void) => {
          stateListeners.add(fn);
          return () => stateListeners.delete(fn);
        },
        call: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'session.toolOutputs') {
            fetched.push(params);
            const text = diffText('one\nconst limit = 100;\nthree\n', 'one\nconst limit = 250;\nthree\n', 41);
            return { outputs: [{ callId: 'c2', text }] };
          }
          if (method === 'providers.list') {
            return { providers: [{ id: 'anthropic', configured: true, defaultModels: ['claude-sonnet-4'] }] };
          }
          if (method === 'mcp.servers.list') {
            return { servers: [{ id: 'gh', transport: 'http', toolCount: 3, status: 'connected', target: 'https://mcp.example.com' }] };
          }
          if (method === 'git.status') {
            return { files: [{ path: 'src/a.ts', indexStatus: ' ', worktreeStatus: 'M' }] };
          }
          if (method === 'git.diff') {
            return {
              diff: [
                'diff --git a/src/a.ts b/src/a.ts',
                '@@ -1,1 +1,2 @@',
                ' function a(){}',
                '+function b(){}',
              ].join('\n'),
            };
          }
          if (method === 'git.stage' || method === 'git.unstage') {
            return { ok: true };
          }
          return {};
        },
        loadSessionDetail: async () => {},
      } as unknown as GoodVibesClient;

      const stdinSubscribers = new Set<(chunk: string) => void>();
      const stdoutChunks: string[] = [];
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const sent = Promise.withResolvers<[string, readonly AttachmentRecord[] | undefined]>();
      let controller: FullScreenTuiController | undefined;
      const cmds = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(cmds);

      const sessionPromise = runFullScreenTuiSession({
        client: fakeClient,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: session,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 12,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probed) => resolveTuiTheme(tid, {}, dir, probed),
        executeLine: async (line, _io, attachments) => sent.resolve([line, attachments]),
        readClipboard: async () => ({ kind: 'image', mimeType: 'image/png', bytes: png }),
        writeStdout: (ansi) => stdoutChunks.push(ansi),
        getSize: () => ({ cols: 100, rows: 30 }),
        subscribeStdin: (fn) => {
          stdinSubscribers.add(fn);
          return () => stdinSubscribers.delete(fn);
        },
        onReadyController: (ctrl) => {
          controller = ctrl;
        },
      });

      expect(controller).toBeDefined();

      // 1. Open interactive Model Workspace, press `Ctrl+G` to switch groupBy, then standalone `Esc` to close!
      await controller!.openWorkspaceModal('model');
      const modelFrame1 = controller!.getLastFrame()!;
      const gridText1 = modelFrame1.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');
      expect(gridText1).toContain('✦ Models');
      expect(gridText1).toContain('group: provider');

      controller!.feedInput('\x07'); // Ctrl+G cycles groupBy (bare 'g' types into search bar!)
      const gridText2 = controller!.getLastFrame()!.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');
      expect(gridText2).toContain('group: family');

      // Standalone Esc MUST close modal immediately (never swallowed)
      controller!.feedInput('\x1b');
      const afterEscText = controller!.getLastFrame()!.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');
      expect(afterEscText).not.toContain('✦ Models');

      // 2. Open Changes modal with real computeSemanticDiff chip and cycle scope with `v`
      await controller!.openWorkspaceModal('changes');
      const chg1Frame = controller!.getLastFrame()!;
      const chg1 = chg1Frame.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');
      expect(chg1).toContain('Unstaged');
      expect(chg1).toContain('Staged');
      expect(chg1).toContain('+function b');
      // The open view has bold selected ink; `v` leads to the next one
      const findTabBold = (frame: typeof chg1Frame, label: string): boolean => {
        for (const row of frame.grid.cells) {
          const text = row.map((c) => c.char || ' ').join('');
          const idx = text.indexOf(label);
          if (idx >= 0 && row[idx]?.bold) return true;
        }
        return false;
      };
      expect(findTabBold(chg1Frame, 'Unstaged')).toBe(true);
      expect(findTabBold(chg1Frame, 'Staged')).toBe(false);
      controller!.feedInput('v');
      const chg2Frame = controller!.getLastFrame()!;
      expect(findTabBold(chg2Frame, 'Staged')).toBe(true);
      expect(findTabBold(chg2Frame, 'Unstaged')).toBe(false);
      controller!.feedInput('\x1b');

      // 3. Emit streamed delta + usage + completed and verify `[usage: ...]` is NOT wiped by stream commit!
      emit(1, { type: 'turn.delta', sessionId: 'sess-1', turnId: 't0', assistantMessageId: 'am-1', delta: 'Streamed reply\n' });
      emit(2, { type: 'turn.usage', sessionId: 'sess-1', turnId: 't0', usage: { inputTokens: 12, outputTokens: 8 } });
      emit(3, { type: 'turn.completed', sessionId: 'sess-1', turnId: 't0', assistantMessageId: 'am-1', content: 'Streamed reply' });
      const afterStream = controller!.getLastFrame()!.historyLines.map((l) => l.map((c) => c.char).join('')).join('\n');
      expect(afterStream).toContain('Streamed reply');
      expect(afterStream).toContain('[usage: 12 in / 8 out]');

      // 4. Emit real tool_call + tool_result events and verify Work Tree renders visibly & updates bead in-place
      emit(4, { type: 'turn.started', sessionId: 'sess-1', turnId: 't1', driverId: 'native', userMessageId: 'm2', assistantMessageId: 'am-2' });
      emit(5, { type: 'turn.tool_call', sessionId: 'sess-1', turnId: 't1', tool: { callId: 'c1', toolName: 'read', label: 'Read src/a.ts', status: 'running', startedAt: 100 } });
      emit(6, { type: 'turn.tool_result', sessionId: 'sess-1', turnId: 't1', callId: 'c1', status: 'done', detail: 'line 1\nline 2\nline 3', finishedAt: 150 });
      const wtFrame = controller!.getLastFrame()!;
      const wtJoined = wtFrame.historyLines.map((l) => l.map((c) => c.char).join('')).join('\n');
      expect(wtJoined).toContain('Read src/a.ts');

      // Alt+Up focuses the Work Tree bead, Right expands body lines visibly
      controller!.feedInput('\x1b[1;3A');
      controller!.feedInput('\x1b[C');
      const wtExpanded = controller!.getLastFrame()!.historyLines.map((l) => l.map((c) => c.char).join('')).join('\n');
      expect(wtExpanded).toContain('line 1');
      controller!.feedInput('\x1b');

      // 5. A finished turn closes its tree with the reply, and later replies come after it
      // An edit fetches what it changed and shows it unasked; dragging over it copies only the code
      emit(8, { type: 'turn.tool_call', sessionId: 'sess-1', turnId: 't1', tool: { callId: 'c2', toolName: 'edit', label: 'Editing src/a.ts', status: 'running', startedAt: 160 } });
      emit(9, {
        type: 'turn.tool_result', sessionId: 'sess-1', turnId: 't1', callId: 'c2', status: 'done', finishedAt: 170,
        output: { kind: 'diff', lines: 5, path: 'src/a.ts', added: 1, removed: 1 },
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(fetched).toEqual([{ sessionId: 'sess-1', turnId: 't1', callIds: ['c2'] }]);
      const history = controller!.getLastFrame()!.historyLines;
      const shownRows = history.map((l) => l.map((c) => c.char).join(''));
      const removedRow = shownRows.findIndex((row) => row.includes('42 − const limit = 100;'));
      expect(shownRows[removedRow + 1]).toContain('42 + const limit = 250;');
      const drag = new SelectionManager();
      drag.startDrag(0, removedRow - 1);
      drag.endDrag(100, removedRow + 2);
      expect(await drag.getSelectedText(history)).toBe('one\nconst limit = 100;\nconst limit = 250;\nthree');
      emit(10, { type: 'turn.delta', sessionId: 'sess-1', turnId: 't1', assistantMessageId: 'am-2', delta: 'The file is fine.' });
      emit(11, { type: 'turn.completed', sessionId: 'sess-1', turnId: 't1', assistantMessageId: 'am-2', content: 'The file is fine.' });
      emit(12, { type: 'turn.completed', sessionId: 'sess-1', turnId: 't2', assistantMessageId: 'am-3', content: 'A later reply' });
      const rows = controller!.getLastFrame()!.historyLines.map((l) => l.map((c) => c.char).join('').trimEnd());
      const rowOf = (text: string): number => rows.findIndex((r) => r.includes(text));
      expect(rows[rowOf('◆ claude-sonnet-4')]).toMatch(/^ {3}╭─.*2 tools · 1 file \+1 −1/);
      expect(rowOf('Read src/a.ts')).toBeGreaterThan(rowOf('◆ claude-sonnet-4'));
      expect(rows[rowOf('The file is fine.')]).toMatch(/^ {3}╰─/);
      expect(rowOf('A later reply')).toBeGreaterThan(rowOf('The file is fine.'));
      expect(rows.findLastIndex((r) => r.includes('Read src/a.ts'))).toBeLessThan(rowOf('The file is fine.'));

      // 6. Ctrl+V puts the clipboard's image in the message, and sending carries the image itself
      controller!.feedInput('\x16');
      await Promise.resolve();
      await Promise.resolve();
      controller!.feedInput(' what is this?');
      controller!.feedInput('\r');
      const [line, images] = await sent.promise;
      expect(line).toBe('[Image #1] what is this?');
      expect(images?.map((a) => [a.mimeType, a.dataBase64])).toEqual([['image/png', Buffer.from(png).toString('base64')]]);

      controller!.exit();
      await sessionPromise;
      // Terminal lifecycle emitted Kitty keyboard enable on enter and disable on exit
      const allOut = stdoutChunks.join('');
      expect(allOut).toContain(TERM_KEYBOARD_EXT_ENABLE);
      expect(allOut).toContain(TERM_KEYBOARD_EXT_DISABLE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
