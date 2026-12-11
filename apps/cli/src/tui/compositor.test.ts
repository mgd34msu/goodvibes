import { describe, expect, test } from 'bun:test';
import {
  ComposerBuffer,
  createPasteBurstGuard,
  PASTE_FLOOD_WINDOW_MS,
  trackPasteFloodGuard,
  wordWrapLine,
} from './composer.ts';
import {
  ALT_SCREEN_ENTER,
  ALT_SCREEN_LEAVE,
  buildScreenFrame,
  diffFramesToAnsi,
  SYNC_OUTPUT_END,
  SYNC_OUTPUT_START,
  TerminalInputDecoder,
  TuiCompositor,
  type CompositorRenderState,
} from './compositor.ts';
import { ART_LINES, interpolateHexRgb, renderSplashAnsi, SPLASH_GRADIENT, TAGLINE } from './splash.ts';
import { StreamingMarkdownRenderer } from './renderer.ts';
import { resolveTuiTheme } from './themes.ts';
import { fitDisplayWidth, getDisplayWidth, stripAnsi, truncateDisplay, wrapAnsiLine } from './width.ts';

describe('TUI display width & vaporwave splash', () => {
  test('computes accurate display widths for ANSI text and full-width vaporwave glyphs', () => {
    expect(getDisplayWidth('hello')).toBe(5);
    expect(getDisplayWidth('\x1b[1;36mhello\x1b[0m')).toBe(5);
    expect(getDisplayWidth('ｇｏｏｄ')).toBe(8);
    expect(getDisplayWidth('いい雰囲気')).toBe(10);
    expect(stripAnsi(truncateDisplay('\x1b[36mabcdefghij\x1b[0m', 6))).toBe('abcde…');
    const wrapped = wrapAnsiLine('\x1b[36mhello world from goodvibes\x1b[0m', 10);
    expect(wrapped.length).toBeGreaterThanOrEqual(3);
    expect(wrapped[1]!.startsWith('\x1b[36m')).toBe(true);
  });

  test('renders protected cyan-to-purple RGB gradient splash with exact block wordmark and NO_COLOR fallback', () => {
    expect(SPLASH_GRADIENT).toEqual({ start: '#00ffff', end: '#d000ff' });
    expect(interpolateHexRgb('#00ffff', '#d000ff', 0)).toEqual({ r: 0, g: 255, b: 255 });
    expect(interpolateHexRgb('#00ffff', '#d000ff', 1)).toEqual({ r: 208, g: 0, b: 255 });

    const colorLines = renderSplashAnsi(100, {
      model: 'openai/gpt-5',
      provider: 'native',
      toolCount: 16,
      workingDir: '/tmp/workspace',
      lastSessionId: 'sess_prev',
      version: '4.0.0-alpha.1',
    }, {});
    const joinedColor = colorLines.join('\n');
    expect(joinedColor).toContain('\x1b[1;38;2;0;255;255m');
    expect(joinedColor).toContain('\x1b[1;38;2;208;0;255m');
    const plain = stripAnsi(joinedColor);
    expect(plain).toContain(ART_LINES[0]!);
    expect(plain).toContain(TAGLINE);
    expect(plain).toContain('openai/gpt-5 (native)  ·  16 tools');
    expect(plain).toContain('/tmp/workspace');
    expect(plain).toContain('/resume sess_prev');

    const plainLines = renderSplashAnsi(100, { noColor: true, version: '4.0.0-alpha.1' }, {});
    expect(plainLines.join('\n')).not.toContain('\x1b[');
    expect(plainLines.join('\n')).toContain(ART_LINES[0]!);

    // Narrow pane switches cleanly to compact header without overflowing
    const narrowLines = renderSplashAnsi(50, { noColor: true, version: '4.0.0-alpha.1' }, {});
    expect(narrowLines.join('\n')).toContain('G O O D V I B E S');

    // Sibling path sharing HOME prefix is NOT collapsed, exact HOME/subdir IS collapsed
    const homeEdge = renderSplashAnsi(100, { noColor: true, workingDir: '/home/alice-project' }, { HOME: '/home/alice' });
    expect(homeEdge.join('\n')).toContain('/home/alice-project');
    expect(homeEdge.join('\n')).not.toContain('~-project');

    // fitDisplayWidth pads to exact column width even when truncating 2-col wide characters
    expect(getDisplayWidth(fitDisplayWidth('いい雰囲気', 6))).toBe(6);
  });
});

describe('TUI multiline composer & paste flood guard', () => {
  test('supports multiline editing, word wrap cursor mapping, coalesced undo/redo, and collapsed bracketed pastes', () => {
    const buf = new ComposerBuffer(['previous prompt']);
    buf.insert('hello', 1000);
    buf.insert(' world', 1200); // within 500ms coalesce window
    expect(buf.getDisplayText()).toBe('hello world');

    buf.insertNewline(2000);
    buf.insert('line two', 2100);
    expect(buf.getDisplayText()).toBe('hello world\nline two');

    const wrapped = buf.renderWrappedLines(20);
    expect(wrapped.lines).toEqual(['hello world', 'line two']);
    expect(wrapped.cursorRow).toBe(1);
    expect(wrapped.cursorCol).toBe(8);

    // Undo / redo
    expect(buf.undo()).toBe(true);
    expect(buf.getDisplayText()).toBe('hello world\n');
    expect(buf.redo()).toBe(true);
    expect(buf.getDisplayText()).toBe('hello world\nline two');

    // Collapsed large paste expands back on submit, deletes atomically, and Ctrl+Z restores expandable content
    buf.clear();
    const bigPaste = 'a\nb\nc\nd\ne';
    buf.insertPaste(bigPaste, 3000);
    expect(buf.getDisplayText()).toBe('[Pasted 5 lines #1]');
    expect(buf.getExpandedText()).toBe(bigPaste);
    buf.backspace(3100);
    expect(buf.getDisplayText()).toBe('');
    expect(buf.undo()).toBe(true);
    expect(buf.getDisplayText()).toBe('[Pasted 5 lines #1]');
    expect(buf.getExpandedText()).toBe(bigPaste);

    // Leading newline edge cases at cursor 0
    buf.clear();
    buf.setValue('\nsecond', 0, 4000);
    buf.moveLineStart();
    expect(buf.getCursor()).toBe(0);
    buf.killToLineStart(4100);
    expect(buf.getDisplayText()).toBe('\nsecond');
    buf.moveDownOrHistory();
    expect(buf.getCursor()).toBe(1);

    // Surrogate-pair emoji steps by code point without splitting
    buf.clear();
    buf.insert('a😀b', 5000);
    buf.moveLeft(); // before 'b'
    buf.backspace(5100); // removes entire '😀'
    expect(buf.getDisplayText()).toBe('ab');

    // Word wrap helper
    expect(wordWrapLine('alpha beta gamma delta', 10).map((r) => r.text)).toEqual(['alpha ', 'beta ', 'gamma ', 'delta']);
    // StreamingMarkdownRenderer peekPendingLines never contains raw newlines
    const md = new StreamingMarkdownRenderer(() => resolveTuiTheme('goodvibes-dark', {}));
    md.push('| a | b |\n| - | - |\npartial');
    const pending = md.peekPendingLines();
    expect(pending.length).toBe(3);
    expect(pending.every((l) => !l.includes('\n'))).toBe(true);
  });

  test('trackPasteFloodGuard holds back rapid Enter bursts and resets after quiet gap', () => {
    const guard = createPasteBurstGuard();
    expect(trackPasteFloodGuard(guard, 1000)).toEqual({ dispatch: true, showHintNow: false });
    expect(trackPasteFloodGuard(guard, 1020)).toEqual({ dispatch: false, showHintNow: true });
    expect(trackPasteFloodGuard(guard, 1040)).toEqual({ dispatch: false, showHintNow: false });
    // After quiet gap > PASTE_FLOOD_WINDOW_MS, guard un-suspends cleanly
    expect(trackPasteFloodGuard(guard, 1040 + PASTE_FLOOD_WINDOW_MS + 10)).toEqual({ dispatch: true, showHintNow: false });
  });
});

describe('TUI double-buffered full-screen compositor & input decoder', () => {
  test('TerminalInputDecoder parses split bracketed paste, SGR mouse wheel, and key chords', () => {
    const dec = new TerminalInputDecoder();
    expect(dec.feed('\x1b[200~hello\n')).toEqual([]);
    expect(dec.feed('world\x1b[201~')).toEqual([{ kind: 'paste', text: 'hello\nworld' }]);
    expect(dec.feed('\x1b[<64;10;12M\x1b[<65;10;12M')).toEqual([
      { kind: 'mouse_wheel', direction: 'up' },
      { kind: 'mouse_wheel', direction: 'down' },
    ]);
    expect(dec.feed('\x1b[Z\x1b[13;2u\x1bOQ\x0b')).toEqual([
      { kind: 'key', name: 'tab', shift: true },
      { kind: 'key', name: 'return', shift: true },
      { kind: 'key', name: 'f2' },
      { kind: 'key', name: 'k', ctrl: true },
    ]);
    // SS3 application arrows, split \x1bO, and private CSI responses
    expect(dec.feed('\x1bO')).toEqual([]);
    expect(dec.feed('A\x1b[?1;2c')).toEqual([{ kind: 'key', name: 'up' }]);
  });

  test('renders centered splash, scrollback pill, Ctrl+F search highlights, modal overlay, and row-level diff', () => {
    const writes: string[] = [];
    const compositor = new TuiCompositor(
      (ansi) => writes.push(ansi),
      () => ({ cols: 100, rows: 24 }),
    );
    const theme = resolveTuiTheme('goodvibes-dark', {});
    const composer = new ComposerBuffer();

    const baseState: CompositorRenderState = {
      header: {
        driverId: 'native',
        model: 'openai/gpt-5',
        permissionMode: 'jev-decides',
        gitBranch: 'goodvibes-next',
        activeFleetCount: 1,
        pendingApprovals: 0,
        queuedCount: 0,
        turnRunning: false,
      },
      splash: {
        workingDir: '/tmp/repo',
        model: 'openai/gpt-5',
        provider: 'native',
        toolCount: 16,
        version: '4.0.0-alpha.1',
      },
      transcriptLines: [],
      composer,
      queued: [],
      fleetPaneOpen: false,
      fleetNodes: [],
      theme,
    };

    compositor.enter();
    expect(writes[0]).toBe(ALT_SCREEN_ENTER);

    // 1. Empty transcript renders centered vaporwave gradient splash
    const splashFrame = compositor.render(baseState);
    expect(splashFrame.rows.length).toBe(24);
    expect(stripAnsi(splashFrame.rows.join('\n'))).toContain(ART_LINES[0]!);
    expect(writes[1]).toContain(SYNC_OUTPUT_START);
    expect(writes[1]).toContain(SYNC_OUTPUT_END);

    // 2. Re-rendering identical state produces minimal diff (no row redraws)
    const noopDiff = diffFramesToAnsi(splashFrame, splashFrame.rows);
    expect(noopDiff).not.toContain('\x1b[2K');

    // 3. Long transcript supports scrollback + floating Back-to-bottom pill + Ctrl+F search highlight
    const longTranscript = Array.from({ length: 40 }, (_, i) => (i === 12 ? 'target needle found here' : `Transcript line #${i}`));
    const scrolledFrame = buildScreenFrame(100, 24, { ...baseState, transcriptLines: longTranscript }, 8);
    expect(scrolledFrame.scrollOffset).toBe(8);
    expect(stripAnsi(scrolledFrame.rows.join('\n'))).toContain('Back to bottom (8 lines below');

    const searchedFrame = buildScreenFrame(
      100,
      24,
      { ...baseState, transcriptLines: longTranscript, search: { active: true, query: 'needle', matchIndex: 0 } },
      0,
    );
    expect(searchedFrame.searchMatchCount).toBe(1);
    expect(searchedFrame.rows.join('\n')).toContain('\x1b[1;30;43mneedle\x1b[0m');

    // 4. Centered Command Palette modal overlays cleanly and hides hardware cursor
    const modalFrame = buildScreenFrame(
      100,
      24,
      {
        ...baseState,
        modal: {
          kind: 'picker',
          title: 'GoodVibes Command Palette (Ctrl+K)',
          query: 'model',
          items: [
            { id: '1', label: 'Switch Model', category: 'Modal' },
            { id: '2', label: 'Switch Mode', category: 'Modal' },
          ],
          selectedIndex: 0,
        },
      },
      0,
    );
    expect(modalFrame.cursor.visible).toBe(false);
    expect(stripAnsi(modalFrame.rows.join('\n'))).toContain('GoodVibes Command Palette');
    expect(stripAnsi(modalFrame.rows.join('\n'))).toContain('Switch Model');

    compositor.leave();
    expect(writes[writes.length - 1]).toBe(ALT_SCREEN_LEAVE);
  });
});
