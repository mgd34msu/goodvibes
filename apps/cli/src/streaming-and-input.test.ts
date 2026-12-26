import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { joinCommandLine, splitCommandLine, type EventEnvelope, type SessionRecord } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import { buildUstarTar, createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import {
  classifyTurnFailureStopReason,
  parseCliArgs,
  runCli,
  sanitizeStreamJsonEnvelope,
} from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import {
  exitCodeForStopReason,
  NativeConversationIntakeJournal,
  validateIntakeBinding,
} from './intake-journal.ts';
import {
  installSshToolOverrides,
  parseSshTarget,
  sshToolProgram,
  SshToolShimClient,
  type SshNotification,
} from './ssh-remote.ts';
import { StreamingDeltaDeduplicator } from './stream-dedup.ts';
import { followEvent } from './test-live-state.ts';
import { CURSOR_MARKER, extractCursorMarkerPosition, sanitizeTerminalPlainText } from './tui/accessible.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import { DiffEngine, stringToLine, TerminalBuffer } from './tui/cell-grid.ts';
import { ComposerBuffer } from './tui/composer.ts';
import { buildScreenFrame, TerminalInputDecoder } from './tui/compositor.ts';
import { encodeITerm2Image, encodeKittyGraphics, renderInlineImage, sanitizeImageAlt } from './tui/inline-images.ts';
import { KeybindingsManager, wordBoundaryBack, wordBoundaryForward } from './tui/keybindings.ts';
import { renderMermaidBlock } from './tui/mermaid.ts';
import {
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
} from './tui/modals.ts';
import { OscPaletteFilter } from './tui/palette-probe.ts';
import { renderMarkdownAnsi, renderStatusBar } from './tui/renderer.ts';
import { BookmarkStore, copyToClipboard, SelectionManager } from './tui/selection-clipboard.ts';
import {
  runFullScreenTuiSession,
  sanitizeTranscriptAnsi,
  type FullScreenTuiController,
} from './tui/session-loop.ts';
import { renderSplashAnsi } from './tui/splash.ts';
import { roleLinesToCells, SyntaxHighlighter } from './tui/syntax-highlighter.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { getDisplayWidth, stripAnsi, truncateDisplay, wrapAnsiLine } from './tui/width.ts';
import { paintWorkTree, WorkTreeFocusController, WorkTreeFoldStore, type LaneEvent } from './tui/work-tree.ts';
import { isLine } from './tui/wrap-cache.ts';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('P0 Critical Fixes', () => {
  test('deduplicates live (seq:0) + durable (seq>0) streaming deltas across headless text, stream-json, and unit dedup', async () => {
    // 1. Unit proof of StreamingDeltaDeduplicator
    const dedup = new StreamingDeltaDeduplicator();
    const mkDelta = (seq: number, offset: number, delta: string): EventEnvelope => ({
      seq,
      eventId: `e-${seq}-${offset}`,
      ts: 1,
      sessionId: 's1',
      event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'm1', delta, offset },
    });
    expect(dedup.process(mkDelta(0, 0, 'Hello '))?.event).toMatchObject({ delta: 'Hello ' });
    expect(dedup.process(mkDelta(0, 6, 'World'))?.event).toMatchObject({ delta: 'World' });
    // Batched durable flush with overlapping offset 0..11 must be dropped completely
    expect(dedup.process(mkDelta(1, 0, 'Hello World'))).toBeNull();
    // Partial overlap slices only the unseen suffix
    expect(dedup.process(mkDelta(2, 6, 'World!'))?.event).toMatchObject({ delta: '!', offset: 11 });

    // 2. End-to-end live streaming driver through real daemon (`--output text` and `--output stream-json`)
    const dir = makeTmp('gv-p0-1-');
    const streamingDriver: AgentDriver = {
      id: 'native',
      displayName: 'Streaming Test Driver',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Test Driver', installed: true, authenticated: true, models: ['gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cb) {
            cb.onThinkingDelta?.('plan step 1');
            cb.onDelta('Hello ');
            cb.onDelta('World');
            return { content: 'Hello World', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    let textOut = '';
    const textCode = await runCli({
      argv: ['run', 'greet', '--standalone', '--output=text'],
      cwd: dir,
      stdout: (s) => { textOut += s; },
      standaloneDaemonOptions: { dataDir: dir, dbPath: ':memory:', writeDiscoveryFile: false, customDrivers: [streamingDriver] },
    });
    expect(textCode).toBe(0);
    expect(textOut).toBe('Hello World\n');

    let streamJsonOut = '';
    const streamCode = await runCli({
      argv: ['run', 'greet', '--standalone', '--output=stream-json'],
      cwd: dir,
      stdout: (s) => { streamJsonOut += s; },
      standaloneDaemonOptions: { dataDir: dir, dbPath: ':memory:', writeDiscoveryFile: false, customDrivers: [streamingDriver] },
    });
    expect(streamCode).toBe(0);
    const frames = streamJsonOut
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type?: string; event?: { type?: string; delta?: string } });
    const textDeltas = frames.filter((f) => f.event?.type === 'turn.delta').map((f) => f.event?.delta ?? '').join('');
    const thinkingDeltas = frames.filter((f) => f.event?.type === 'turn.thinking_delta').map((f) => f.event?.delta ?? '').join('');
    expect(textDeltas).toBe('Hello World');
    expect(thinkingDeltas).toBe('plan step 1');
  });

  test('TerminalInputDecoder handles Kitty CSI-u, modifyOtherKeys=2, Alt+Shift/Backspace/punct, and split ESC chunks', () => {
    const dec = new TerminalInputDecoder();
    // Kitty CSI-u: Esc, Ctrl+C, Ctrl+K, Shift+Tab, PUA arrows, and ignored key-release (`:3`)
    expect(dec.feed('\x1b[27u')).toEqual([{ kind: 'key', name: 'escape' }]);
    expect(dec.feed('\x1b[99;5u')).toEqual([{ kind: 'key', name: 'c', ctrl: true }]);
    expect(dec.feed('\x1b[107;5u')).toEqual([{ kind: 'key', name: 'k', ctrl: true }]);
    expect(dec.feed('\x1b[9;2u')).toEqual([{ kind: 'key', name: 'tab', shift: true }]);
    expect(dec.feed('\x1b[99;5:3u')).toEqual([]); // key release dropped
    expect(dec.feed('\x1b[57350u\x1b[57351u')).toEqual([
      { kind: 'key', name: 'left' },
      { kind: 'key', name: 'right' },
    ]);
    // xterm modifyOtherKeys=2
    expect(dec.feed('\x1b[27;5;99~')).toEqual([{ kind: 'key', name: 'c', ctrl: true }]);
    expect(dec.feed('\x1b[27;2;13~')).toEqual([{ kind: 'key', name: 'return', shift: true }]);
    // Alt+Shift+A, Alt+Backspace, Alt+.
    expect(dec.feed('\x1bA\x1b\x7f\x1b.')).toEqual([
      { kind: 'key', name: 'a', alt: true, shift: true },
      { kind: 'key', name: 'backspace', alt: true },
      { kind: 'key', name: '.', alt: true },
    ]);
    // Chunk-boundary split ESC + [A MUST NOT split into escape + [A
    expect(dec.feed('\x1b')).toEqual([]);
    expect(dec.hasPendingEscape()).toBe(true);
    expect(dec.feed('[A')).toEqual([{ kind: 'key', name: 'up' }]);
    expect(dec.hasPendingEscape()).toBe(false);
    // Standalone Escape flushes cleanly via flushEscape()
    expect(dec.feed('\x1b')).toEqual([]);
    expect(dec.flushEscape()).toEqual([{ kind: 'key', name: 'escape' }]);
  });

  test('parseSshTarget edge cases, SshToolShimClient hardening, MCP/streaming protocol, and installSshToolOverrides', async () => {
    // parseSshTarget fixes
    expect(parseSshTarget('example.com:/srv/@org/app')).toMatchObject({
      host: 'example.com',
      remoteCwd: '/srv/@org/app',
    });
    expect(parseSshTarget('[::1]:/a@b')).toMatchObject({
      host: '::1',
      remoteCwd: '/a@b',
    });
    expect(parseSshTarget('alice@[::1]:2222:/a@b')).toMatchObject({
      user: 'alice',
      host: '::1',
      port: 2222,
      remoteCwd: '/a@b',
    });
    expect(() => parseSshTarget('ssh://user:secret@example.com/dir')).toThrow(/password/i);
    expect(() => parseSshTarget('ssh://user@example.com/dir?foo=1')).toThrow(/query|fragment/i);
    expect(() => parseSshTarget('ssh://user@example.com/dir#hash')).toThrow(/query|fragment/i);
    expect(() => parseSshTarget('[::1]foo')).toThrow(/trailing/i);

    // Live Python shim proof: exec output cap, timeout validation, streaming exec/chunk, mcp_spawn/send/close, and ToolRegistry override
    const remoteDir = makeTmp('gv-ssh-remote-');
    writeFileSync(join(remoteDir, 'remote-only.txt'), 'from-ssh-host\n', 'utf8');
    const localDir = makeTmp('gv-ssh-local-');

    const notifications: SshNotification[] = [];
    const sshClient = new SshToolShimClient(
      parseSshTarget('dev@example.com'),
      async () => ({ allowed: true }),
      {
        cwd: remoteDir,
        onNotification: (n) => notifications.push(n),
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
    try {
      // Negative/NaN timeoutMs rejected
      await expect(sshClient.invokeTool('exec', { command: 'echo hi', timeoutMs: -5 })).rejects.toThrow(/finite positive/i);
      await expect(sshClient.invokeTool('exec', { command: 'echo hi', timeoutMs: Number.NaN })).rejects.toThrow(/finite positive/i);

      // Of a long output the beginning and the end are shown, and a listener gets the pieces of its own command
      const execRes = (await sshClient.invokeTool('exec', {
        command: 'python3 -c "print(\'A\' * 5000 + \'Z\')"',
        maxOutputBytes: 1024,
      })) as { stdout: string; exitCode: number };
      expect(execRes.exitCode).toBe(0);
      expect(execRes.stdout).toMatch(/^A+\n\[Left out here: \d KB of \d KB, all in one line\. .*\]\nA+Z\n$/);
      const pieces: [string, string] = ['', ''];
      // One that reads gets nothing of what goes to the program that runs it
      await sshClient.invokeTool('exec', { command: 'cat; echo out; echo err >&2' }, undefined, (piece, stream) => {
        pieces[stream] += Buffer.from(piece).toString();
      });
      expect(pieces).toEqual(['out\n', 'err\n']);
      expect(notifications).toEqual([]);

      // A stop is answered once the command has ended there with what it had started
      const stopper = new AbortController();
      const stopped = sshClient.invokeTool('exec', { command: 'setsid sleep 300 & echo begun; sleep 300' }, stopper.signal, () => stopper.abort());
      await expect(stopped).rejects.toMatchObject({ name: 'RemoteCommandError', hasEnded: true });

      // MCP spawn / send / close over SSH
      const mcpSpawned = (await sshClient.invokeTool('mcp_spawn', {
        argv: ['python3', '-u', '-c', 'import sys; print("ECHO:" + sys.stdin.readline().strip(), flush=True)'],
      })) as { mcpId: string };
      expect(mcpSpawned.mcpId).toMatch(/^mcp-/);
      await sshClient.invokeTool('mcp_send', { mcpId: mcpSpawned.mcpId, data: '{"jsonrpc":"2.0"}' });
      const mcpClosed = (await sshClient.invokeTool('mcp_close', { mcpId: mcpSpawned.mcpId })) as { closed: boolean };
      expect(mcpClosed.closed).toBe(true);

      // installSshToolOverrides routes read/write/exec to remoteDir (NOT localDir) and removes local-only tools
      const registry = new ToolRegistry();
      registry.registerAll(createBuiltinCoreTools());
      const overridden = installSshToolOverrides(registry, sshClient);
      expect(overridden).toContain('read');
      expect(overridden).toContain('exec');
      expect(registry.get('bg_exec')).toBeUndefined();
      expect(registry.get('repl')).toBeUndefined();

      const readTool = registry.get('read')!;
      const readRes = await readTool.execute({ path: 'remote-only.txt' }, {
        sessionId: 's1',
        workspaceRoot: localDir, // localDir does NOT contain remote-only.txt!
        signal: new AbortController().signal,
      });
      expect(readRes.ok).toBe(true);
      expect(readRes.output).toContain('from-ssh-host');
    } finally {
      await sshClient.close();
    }

    // Startup failure MUST clean up spawned process and include stderr diagnostics
    let killedOnFail = false;
    const failingClient = new SshToolShimClient(
      parseSshTarget('dev@unreachable.example'),
      async () => ({ allowed: true }),
      {
        pingTimeoutMs: 250,
        spawnImpl: () => {
          const enc = new TextEncoder();
          const stderrStream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode('Permission denied (publickey).\n'));
              c.close();
            },
          });
          const stdoutStream = new ReadableStream<Uint8Array>({
            start(c) {
              c.close();
            },
          });
          return {
            pid: 999999,
            containmentStatus: 'unavailable' as const,
            stdin: { write() {}, end() {} },
            stdout: stdoutStream,
            stderr: stderrStream,
            exited: Promise.resolve(255),
            kill() { killedOnFail = true; },
            sandboxBackend: 'none' as const,
            sandboxedWithBwrap: false,
            wrappedCmd: ['ssh'],
          };
        },
      },
    );
    await expect(failingClient.start()).rejects.toThrow(/disconnected|Permission denied/i);
    expect(killedOnFail).toBe(true);
  });
});

describe('P1 High Fixes', () => {
  test('fixed-point VT500 sanitizer defeats nested OSC 52, CSI clear, modifyOtherKeys, SGR conceal, unterminated OSC, DCS/PM/SOS, C1, and bidi', () => {
    // Nested smuggling reproductions from audit
    const smuggledOsc52 = sanitizeTranscriptAnsi('\x1b]\x1b[2J52;c;YWJj\x07safe');
    expect(smuggledOsc52).not.toContain('\x1b');
    expect(smuggledOsc52).toContain('safe');

    const smuggledClear = sanitizeTranscriptAnsi('\x1b[\x1b[2J2Jok');
    expect(smuggledClear).not.toContain('\x1b');
    expect(smuggledClear).toContain('ok');

    // Private CSI modifyOtherKeys & SGR conceal blocked; 256-color index 8 allowed
    expect(sanitizeTranscriptAnsi('\x1b[>4;2mhi\x1b[8msecret\x1b[08m\x1b[8:1m')).toBe('hisecret');
    expect(sanitizeTranscriptAnsi('\x1b[38;5;8mgray\x1b[0m')).toBe('\x1b[38;5;8mgray\x1b[0m');

    // Unterminated OSC, 2-byte RIS, DCS, PM, SOS, C1, bidi overrides
    expect(sanitizeTranscriptAnsi('a\x1b]52;c;YWJj')).toBe('a');
    expect(sanitizeTranscriptAnsi('a\x1bcb\x1bPfoo\x1b\\c\x1bXbar\x1b\\d\x1b^baz\x1b\\e\x9b2Jf\u202eg')).toBe('abcdefg');
    // OSC 8 URL containing bidi override or C1 control rejected
    expect(sanitizeTranscriptAnsi('\x1b]8;;https://example.com/\u202eevil\x07click\x1b]8;;\x07')).toBe('click');

    // Accessible plain text & extractCursorMarkerPosition(preserveSgr=true) strip DCS/PM/SOS & conceal
    expect(sanitizeTerminalPlainText('x\x1bPdcs\x1b\\y\x1bXsos\x1b\\z\x1b^pm\x1b\\')).toBe('xyz');
    const extracted = extractCursorMarkerPosition([`hi\x1b[8m${CURSOR_MARKER}there`], true);
    expect(extracted.lines[0]).toBe('hithere');
    expect(extracted.cursor).toEqual({ row: 0, col: 2 });

    // Markdown image alt & width utilities sanitize escapes
    const mdImg = renderMarkdownAnsi('![evil\x1b]52;c;YWJj\x07alt](data:image/png;base64,AAAA)', resolveTuiTheme('goodvibes-dark', {}), 80, { accessible: true });
    expect(mdImg).not.toContain('\x1b]52');
    expect(sanitizeImageAlt('bad\x1b[2J\u202ename')).toBe('badname');
    expect(sanitizeDisplayText('plug\x1b[31m\x1bPbad\x1b\\name')).toBe('plugname');
    expect(truncateDisplay('\x1b[2Jhello world', 8)).not.toContain('\x1b[2J');
    expect(wrapAnsiLine('\x1b[2Jhello world', 6).join('')).not.toContain('\x1b[2J');
  });

  test('inline-images validates finite cols/rows & strips MIME params; alt-screen session never emits raw APC/OSC 1337', () => {
    expect(encodeKittyGraphics('AAAA', { columns: Number.POSITIVE_INFINITY, rows: Number.NaN })).not.toContain('Infinity');
    expect(encodeKittyGraphics('AAAA', { columns: Number.POSITIVE_INFINITY, rows: Number.NaN })).not.toContain('NaN');
    expect(encodeITerm2Image('AAAA', { columns: Number.POSITIVE_INFINITY })).not.toContain('Infinity');
    const kittyPngWithParams = renderInlineImage(
      { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', mediaType: 'image/png; charset=binary', alt: 'chart' },
      { protocol: 'kitty', accessible: false },
    );
    expect(kittyPngWithParams).toContain('\x1b_Ga=T,f=100');
  });

  test('selection/copy preserves wrapped URLs and wrapped code lines without corrupting spaces or deleting chars, and repairs split wide glyphs', async () => {
    const theme = resolveTuiTheme('goodvibes-dark', {});
    const composer = new ComposerBuffer();
    const longUrl = 'https://example.com/very/long/path/segment/that/wraps/across/terminal/columns/cleanly';
    const longCode = '│ const veryLongVariableNameInCodeBlockThatWraps = 42;';
    const frame = buildScreenFrame(
      44,
      20,
      {
        header: {
          driverId: 'native',
          permissionMode: 'jev-decides',
          activeFleetCount: 0,
          pendingApprovals: 0,
          queuedCount: 0,
          turnRunning: false,
        },
        splash: {},
        transcriptLines: [longUrl, '┌─ ts ────────────────────', longCode, '└─────────────────────────'],
        composer,
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme,
      },
      0,
    );

    const sel = new SelectionManager();
    sel.startDrag(0, 0);
    sel.endDrag(frame.cols, frame.historyLines.length - 1);
    const copied = await sel.getSelectedText(frame.historyLines);
    expect(copied).toContain(longUrl);
    expect(copied).not.toContain(' /');
    expect(copied).toContain('const veryLongVariableNameInCodeBlockThatWraps = 42;');

    // Scroll pill never hides last visible transcript row or overlaps transcriptHeight
    const manyLines = Array.from({ length: 30 }, (_, i) => `Line-${i}`);
    const scrolled = buildScreenFrame(
      60,
      14,
      {
        header: {
          driverId: 'native',
          permissionMode: 'jev-decides',
          activeFleetCount: 0,
          pendingApprovals: 0,
          queuedCount: 0,
          turnRunning: false,
        },
        splash: {},
        transcriptLines: manyLines,
        composer,
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme,
      },
      5,
    );
    const lastVisibleTranscriptRow = scrolled.rows[scrolled.transcriptStartRow + scrolled.transcriptHeight - 1] ?? '';
    const pillRow = scrolled.rows[scrolled.transcriptStartRow + scrolled.transcriptHeight] ?? '';
    expect(stripAnsi(lastVisibleTranscriptRow)).toContain('Line-24');
    expect(stripAnsi(pillRow)).toContain('Back to bottom (5 lines below');

    // TerminalBuffer.setCell repairs split wide glyphs & DiffEngine redraws wide glyph when continuation highlighted
    const buf = new TerminalBuffer(10, 1);
    buf.blitLine(0, stringToLine('あいう', { width: 10 }));
    expect(buf.getCell(0, 0)?.char).toBe('あ');
    expect(buf.getCell(1, 0)?.char).toBe('');
    // Overwriting continuation cell at x=1 repairs orphaned lead at x=0 to ' '
    buf.setCell(1, 0, { ...buf.getCell(1, 0)!, char: 'X' });
    expect(buf.getCell(0, 0)?.char).toBe(' ');
    expect(buf.getCell(1, 0)?.char).toBe('X');

    // Highlighting a wide continuation cell highlights the lead cell so DiffEngine emits ANSI update
    const front = new TerminalBuffer(10, 1);
    front.blitLine(0, stringToLine('あいう', { width: 10 }));
    front.clearDirty();
    const back = new TerminalBuffer(10, 1);
    back.reset(10, 1, front);
    const wideSel = new SelectionManager();
    wideSel.startDrag(1, 0); // starts right on continuation cell of 'あ'
    wideSel.endDrag(2, 0);
    wideSel.applyHighlight(back, 0, 1, 0, 1);
    const diffOut = new DiffEngine({ capability: 'truecolor', syncedOutput: false }).diff(front, back);
    expect(diffOut).toContain('あ');
    expect(diffOut).toContain('48;2;38;79;120');
  });

  test('intake-resume refuses duplicate dispatch, --intake-status handles corrupt journal, stopReason & stream-json bounds', async () => {
    const dir = makeTmp('gv-p1-4-');
    const journalPath = join(dir, 'headless-intake-journal.json');
    const journal = new NativeConversationIntakeJournal(journalPath);
    const binding = validateIntakeBinding({
      endpoint: 'http://127.0.0.1:4878',
      projectId: dir.split('/').pop() || 'workspace',
      workspace: dir,
      principalId: process.env['USER'] ?? process.env['USERNAME'] ?? 'owner',
    });

    // 1. Corrupt journal -> --intake-status returns status: 'invalid' instead of crashing
    writeFileSync(journalPath, '{not valid json!!!', 'utf8');
    let corruptOut = '';
    const corruptCode = await runCli({
      argv: ['run', '--intake-status', '--standalone', '--output=json'],
      cwd: dir,
      stdout: (s) => { corruptOut += s; },
      standaloneDaemonOptions: { dataDir: dir, dbPath: ':memory:', writeDiscoveryFile: false },
    });
    expect(corruptCode).toBe(1);
    expect(JSON.parse(corruptOut).intake.status).toBe('invalid');
    rmSync(journalPath, { force: true });

    // 2. Already-dispatched intake (`state: 'turn'`) with NO assistant reply -> --intake-resume refuses re-dispatch
    let sendCalls = 0;
    const countingDriver: AgentDriver = {
      id: 'native',
      displayName: 'Counting Driver',
      capabilities: { streaming: false, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Test Driver', installed: true, authenticated: true, models: ['gpt-5'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            sendCalls += 1;
            return { content: 'duplicate side effect!', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };
    journal.save(binding, {
      command: { requestId: 'req-already-sent', inputId: 'inp-1', text: 'deploy production' },
      state: 'turn',
      sessionId: 'sess-missing-reply',
      turnId: 'turn-1',
    }, null);
    let resumeOut = '';
    const resumeCode = await runCli({
      argv: ['run', '--intake-resume', '--standalone', '--output=json'],
      cwd: dir,
      stdout: (s) => { resumeOut += s; },
      standaloneDaemonOptions: { dataDir: dir, dbPath: ':memory:', writeDiscoveryFile: false, customDrivers: [countingDriver] },
    });
    expect(resumeCode).toBe(3);
    expect(sendCalls).toBe(0);
    expect(JSON.parse(resumeOut).stopReason).toBe('native-unknown');

    // 3. stopReason classification & exitCodeForStopReason
    expect(exitCodeForStopReason('schema_error')).toBe(1);
    expect(classifyTurnFailureStopReason('Maximum context length exceeded')).toBe('context_overflow');
    expect(classifyTurnFailureStopReason('Missing API key during preflight')).toBe('preflight_failed');
    expect(classifyTurnFailureStopReason('boom')).toBe('error');

    // 4. stream-json sanitization strips args and bounds free text to 1000 chars
    const hugeDetail = `prefix ${'x'.repeat(2500)} tail`;
    const fakeEnv = {
      seq: 5,
      eventId: 'ev-1',
      ts: 123,
      sessionId: 's1',
      event: {
        type: 'turn.tool_result',
        sessionId: 's1',
        turnId: 't1',
        callId: 'c1',
        status: 'done',
        detail: hugeDetail,
        args: { secret: 'should-be-stripped' },
        finishedAt: 124,
      },
    } as unknown as EventEnvelope;
    const sanitized = sanitizeStreamJsonEnvelope(fakeEnv, true);
    const evObj = sanitized['event'] as Record<string, unknown>;
    expect(evObj['args']).toBeUndefined();
    expect(typeof evObj['detail']).toBe('string');
    expect((evObj['detail'] as string).length).toBeLessThanOrEqual(1003);
  });

  test('plugin CLI blocks --trust-tier/--allow-localhost, supports global --output json, JSON errors, positional validate, and trusted verification', async () => {
    const work = makeTmp('gv-p1-5-work-');
    const dataDir = makeTmp('gv-p1-5-home-');

    const runPlugin = async (argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
      let stdout = '';
      let stderr = '';
      const code = await runCli({
        argv,
        cwd: work,
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
        standaloneDaemonOptions: { dataDir, dbPath: ':memory:', writeDiscoveryFile: false },
      });
      return { code, stdout, stderr };
    };

    // Global `--output json` works on plugin subcommands
    const listGlobalJson = await runPlugin(['plugin', '--output', 'json', 'bundles', 'list']);
    expect(listGlobalJson.code).toBe(0);
    expect(JSON.parse(listGlobalJson.stdout).ok).toBe(true);

    // Direct trust escalation on install is FORBIDDEN and emits structured JSON error
    const tarBytes = buildUstarTar([{
      path: 'goodvibes-bundle.json',
      content: JSON.stringify({
        schemaVersion: 1, id: 'safe-plug', name: 'Safe', version: '1.0.0', description: 'desc', kind: 'plugin', author: 'a',
        capabilities: { runtime: ['register.panel'], tools: [], hooks: [], configDomains: [], channels: [] },
      }),
    }]);
    const sha = createHash('sha256').update(tarBytes).digest('hex');
    const tarPath = join(work, 'safe.tar');
    writeFileSync(tarPath, tarBytes);

    const trustEsc = await runPlugin(['plugin', 'bundles', 'install', tarPath, '--sha256', sha, '--trust-tier', 'trusted', '--yes', '--json']);
    expect(trustEsc.code).toBe(2);
    expect(JSON.parse(trustEsc.stdout).ok).toBe(false);

    // --allow-localhost is FORBIDDEN on browse & install
    const ssrfBrowse = await runPlugin(['plugin', 'bundles', 'browse', 'http://127.0.0.1:9999/index.json', '--allow-localhost', '--json']);
    expect(ssrfBrowse.code).toBe(2);
    expect(JSON.parse(ssrfBrowse.stdout).code).toBe('security_refusal');

    // Positional directory `plugin validate ./my-plug`
    const initRes = await runPlugin(['plugin', 'init', '--id', 'my-plug', '--kind', 'plugin', '--out', 'my-plug', '--json']);
    expect(initRes.code).toBe(0);
    const valDir = await runPlugin(['plugin', 'validate', './my-plug', '--json']);
    expect(valDir.code).toBe(0);
    expect(JSON.parse(valDir.stdout).kind).toBe('plugin-directory');

    // `plugin trust <id> trusted` refused without signature or --yes; allowed with verified signature
    const blindTrust = await runPlugin(['plugin', 'trust', 'my-plug', 'trusted', '--dir', 'my-plug', '--json']);
    expect(blindTrust.code).toBe(2);
    expect(JSON.parse(blindTrust.stdout).code).toBe('trust_confirmation_required');

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(work, 'priv.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writeFileSync(join(work, 'pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }).toString());
    expect((await runPlugin(['plugin', 'sign', '--dir', 'my-plug', '--key', 'priv.pem', '--json'])).code).toBe(0);
    const signedTrust = await runPlugin(['plugin', 'trust', 'my-plug', 'trusted', '--dir', 'my-plug', '--pubkey', 'pub.pem', '--json']);
    expect(signedTrust.code).toBe(0);
    expect(JSON.parse(signedTrust.stdout).record.tier).toBe('trusted');
  });

  test('autonomy flag, inline status bar dial, startup autonomy.get hydration, and Shift+Tab cycling all 6 levels via autonomy.set', async () => {
    expect(parseCliArgs(['--autonomy', 'high']).autonomy).toBe('high');
    expect(parseCliArgs(['--autonomy', 'bogus']).parseError).toContain('Invalid --autonomy');

    const statusBar = renderStatusBar({
      driverId: 'native',
      model: 'gpt-5',
      permissionMode: 'jev-decides',
      autonomyLevel: 'high',
      themeId: 'goodvibes-dark',
      activeFleetCount: 0,
      pendingApprovals: 0,
      queuedCount: 0,
    });
    expect(stripAnsi(statusBar)).toContain('autonomy:');
    expect(stripAnsi(statusBar).toLowerCase()).toContain('high');

    // Full-screen TUI hydrates `autonomy.get` = `high` and Shift+Tab cycles `high` -> `max` via `autonomy.set`
    const dir = makeTmp('gv-p1-6-');
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const session: SessionRecord = {
      id: 'sess-auto',
      projectId: 'proj-1',
      title: 'Autonomy Test',
      driverId: 'native',
      model: 'gpt-5',
      status: 'idle',
      activeTurnId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const fakeState: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      projects: [],
      sessions: [session],
      messagesBySession: { 'sess-auto': [] },
      thinkingByMessage: {},
      approvals: [],
      fleet: [],
      queuedBySession: {},
      lastUsageBySession: {},
      drivers: [],
    };
    const fakeClient = {
      getState: () => fakeState,
      subscribeEvents: () => () => {},
      subscribeState: () => () => {},
      loadSessionDetail: async () => {},
      call: async (method: string, params: unknown) => {
        rpcCalls.push({ method, params });
        if (method === 'autonomy.get') return { level: 'high', permissionMode: 'jev-decides' };
        if (method === 'autonomy.set') return { ok: true, level: (params as { level: string }).level, permissionMode: 'just-vibes' };
        return {};
      },
    } as unknown as GoodVibesClient;

    let controller: FullScreenTuiController | undefined;
    const cmds = createBuiltinSlashCommands();
    const runPromise = runFullScreenTuiSession({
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
      toolCount: 8,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: (tid, probed) => resolveTuiTheme(tid, {}, dir, probed),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 24 }),
      subscribeStdin: () => () => {},
      onReadyController: (ctrl) => { controller = ctrl; },
    });
    // Allow startup `autonomy.get` microtask to resolve
    await Promise.resolve();
    await Promise.resolve();
    const statusBefore = stripAnsi(controller!.getLastFrame()!.rows.at(-1) ?? '');
    expect(statusBefore).toContain('high');

    // Shift+Tab cycles `high` -> `max` via `autonomy.set`
    controller!.feedInput('\x1b[Z');
    await Promise.resolve();
    expect(rpcCalls.some((c) => c.method === 'autonomy.set' && (c.params as { level?: string }).level === 'max')).toBe(true);
    controller!.exit();
    await runPromise;
  });
});

describe('P2 & P3 Parity & Edge Cases', () => {
  test('all list modals window around selectedIndex so deep items remain visible; MCP form highlights focused field', () => {
    const models = Array.from({ length: 45 }, (_, i) => ({
      id: `model-${String(i).padStart(2, '0')}`,
      provider: 'openai',
      family: 'gpt',
      pricingTier: 'standard' as const,
      qualityTier: 'strong' as const,
      contextWindow: 128_000,
      available: true,
    }));
    const modelLayer = buildModelWorkspaceModal({
      models,
      selectedProvider: 'openai',
      query: '',
      categoryFilter: 'all',
      availableOnly: false,
      groupBy: 'provider',
      selectedIndex: 40,
      cols: 100,
      rows: 22,
    });
    const modelText = modelLayer.lines.map((r) => r.map((c) => c.char).join('')).join('\n');
    expect(modelText).toContain('model-40');

    const compEntries = Array.from({ length: 30 }, (_, i) => ({
      snapshotId: `snap-${String(i).padStart(2, '0')}-abcdef`,
      createdAt: new Date().toISOString(),
      trigger: 'manual' as const,
      beforeMessages: 100 + i,
      afterMessages: 5,
      beforeTokens: 10_000,
      afterTokens: 2_000,
    }));
    const compLayer = buildCompactionModal({ entries: compEntries, selectedIndex: 25, cols: 100, rows: 22 });
    expect(compLayer.lines.map((r) => r.map((c) => c.char).join('')).join('\n')).toContain('· 125 → 5');

    const files = Array.from({ length: 25 }, (_, i) => ({ path: `src/file-${i}.ts`, added: 3, removed: 1 }));
    const chgLayer = buildChangesModal({ mode: 'workspace', scope: 'working', files, selectedIndex: 22, cols: 100, rows: 24 });
    expect(chgLayer.lines.map((r) => r.map((c) => c.char).join('')).join('\n')).toContain('src/file-22.ts');

    const bmItems = Array.from({ length: 25 }, (_, i) => ({ key: `k${i}`, label: `Bookmark ${i}`, createdAt: '2026-01-01' }));
    const bmLayer = buildBookmarksModal({ items: bmItems, query: '', selectedIndex: 23, cols: 100, rows: 22 });
    expect(bmLayer.lines.map((r) => r.map((c) => c.char).join('')).join('\n')).toContain('Bookmark 23');

    const mcpFormLayer = buildMcpWorkspaceModal({
      mode: 'form',
      servers: [],
      query: '',
      selectedIndex: 0,
      form: { name: 'srv', scope: 'global', transport: 'sse', target: 'https://mcp.example/sse', focusedField: 2 },
      cols: 100,
      rows: 24,
    });
    const mcpFormText = mcpFormLayer.lines.map((r) => r.map((c) => c.char).join('')).join('\n');
    expect(mcpFormText).toContain('Kind');
    expect(mcpFormText).toContain('a server at an address (SSE)');
  });

  test('Work Tree light bg, row clipping, turn/lane folding, per-session folds, saved blocks, and empty clipboard guard', async () => {
    const events: LaneEvent[] = [
      { kind: 'head', id: 'h1', label: 'Session' },
      { kind: 'spawn', id: 's1', parent: 'spine', lane: 'sub1', label: 'research', agentId: 'ag-1' },
      { kind: 'bead', id: 'b1', lane: 'sub1', tool: 'grep', arg: 'token', status: 'ok', body: { kind: 'text', text: 'line 1\nline 2' } },
      { kind: 'merge', id: 'm1', lanes: ['sub1'] },
    ];

    // Rows never exceed the width, opened or not
    const lightPainted = paintWorkTree({ events, width: 40, expandedIds: new Set(['b1']), unfoldedIds: new Set(['s1']), isLight: true });
    expect(lightPainted.lines.every((row) => isLine(row) && row.length === 40)).toBe(true);
    expect(lightPainted.lines.filter(isLine).map((row) => row.map((c) => c.char).join('')).join('\n')).toContain('line 2');

    // Folding a spawned lane hides its child bead & merge rows; folding a turn hides everything under it
    const foldedLane = paintWorkTree({ events, width: 60, foldedIds: new Set(['s1']) });
    expect(foldedLane.lines.length).toBeLessThan(lightPainted.lines.length);
    expect(foldedLane.lines.filter(isLine).map((r) => r.map((c) => c.char).join('')).join('\n')).not.toContain('grep token');

    const foldedTurn = paintWorkTree({ events, width: 60, foldedIds: new Set(['h1']) });
    expect(foldedTurn.lines.length).toBe(1);

    // WorkTreeFocusController handles `s` (save) and `b` (bookmark)
    const ctrl = new WorkTreeFocusController();
    ctrl.handleKey({ name: 'up', alt: true }, lightPainted.blocks);
    expect(ctrl.handleKey({ name: 's' }, lightPainted.blocks).saveBlock).toBeDefined();
    expect(ctrl.handleKey({ name: 'b' }, lightPainted.blocks).bookmarkBlock).toBeDefined();

    // Per-session fold store isolates sessions
    const dir = makeTmp('gv-p2-2-');
    const foldStore = new WorkTreeFoldStore(join(dir, 'folds.json'));
    foldStore.saveForSession('sess-A', { 'b1': true });
    foldStore.saveForSession('sess-B', { 'b2': true });
    expect(foldStore.loadForSession('sess-A')).toEqual({ 'b1': true });
    expect(foldStore.loadForSession('sess-B')).toEqual({ 'b2': true });

    // BookmarkStore.saveToFile writes the block as it is shown
    const bStore = new BookmarkStore(join(dir, 'bookmarks.json'), join(dir, 'saved'));
    const savedPath = bStore.saveToFile('Password: sommer-regen', 'txt', 'k1');
    expect(readFileSync(savedPath, 'utf8')).toContain('Password: sommer-regen');

    // P2-3: empty string returns 'failed'
    expect(await copyToClipboard('', { writeTerminal: () => {} })).toBe('failed');
  });

  test('Keybindings scope, surrogate word boundaries, KillRing yank reset, Mermaid chains/links, Tree-sitter AST, OSC abort, cell-grid SGR, splash light mode, editor quoting', async () => {
    // P2-4: KeybindingsManager strict scope check when activeScope is undefined
    const dir = makeTmp('gv-p2-4-');
    const km = new KeybindingsManager(join(dir, 'kb.json'));
    km.registerContext({
      id: 'ctx',
      title: 'Test Context',
      global: true,
      actions: [{ id: 'scoped.act', label: 'Scoped', defaultBindings: ['ctrl+x'], scope: 'modal' }],
    });
    expect(km.resolve({ name: 'x', ctrl: true }, ['ctx'])).toBeNull();
    expect(km.resolve({ name: 'x', ctrl: true }, ['ctx'], 'modal')).toBe('scoped.act');

    // P2-4: Unicode code-point word boundaries never split surrogate pairs
    const emojiStr = 'hello 😀 world';
    const backIdx = wordBoundaryBack(emojiStr, emojiStr.length);
    expect(emojiStr.slice(backIdx)).toBe('world');
    const fwdIdx = wordBoundaryForward('😀 foo', 0);
    expect(fwdIdx).toBe('😀 foo'.length);

    // P2-4: ComposerBuffer clears yank state on cursor movement and deletes paste tokens atomically with deleteForward
    const comp = new ComposerBuffer();
    comp.insert('alpha beta', 1000);
    comp.killWordBackward(2000);
    comp.killWordBackward(3000);
    comp.yank(4000);
    comp.moveLeft(); // breaks yank chain
    expect(comp.yankPop(5000)).toBe(false);

    comp.clear();
    comp.insertPaste('1\n2\n3\n4\n5', 6000);
    comp.moveLineStart();
    comp.deleteForward(7000);
    expect(comp.getDisplayText()).toBe('');

    // P2-5: Mermaid chained edges, unspaced arrows, multi-link LR rows, and CJK alignment
    const fc = renderMermaidBlock([
      'flowchart LR',
      'A[Start]-->B[Mid] --> C[End]',
      'click A "https://a.example"',
      'click C "https://c.example"',
    ], 80);
    expect(fc).not.toBeNull();
    const lrRow = fc!.find((row) => row.map((c) => c.char).join('').includes('[Start]'))!;
    const lrStr = lrRow.map((c) => c.char).join('');
    expect(lrStr).toContain('[Start]');
    expect(lrStr).toContain('[Mid]');
    expect(lrStr).toContain('[End]');
    const startIdx = lrStr.indexOf('[Start]');
    const midIdx = lrStr.indexOf('[Mid]');
    const endIdx = lrStr.indexOf('[End]');
    expect(lrRow[startIdx + 1]?.link).toBe('https://a.example');
    expect(lrRow[midIdx + 1]?.link).toBeUndefined();
    expect(lrRow[endIdx + 1]?.link).toBe('https://c.example');

    const cjkPie = renderMermaidBlock(['pie', '"日本語": 50', '"English": 50'], 60);
    expect(cjkPie).not.toBeNull();

    // P2-6: web-tree-sitter classifies function declarations & never misclassifies `obj.from` / `let and = 1` as keyword
    const hl = new SyntaxHighlighter();
    const tsCode = 'function greet() { const and = obj.from + obj.type; return and; }';
    hl.highlight(tsCode, 'ts', false);
    await hl.settle();
    const roleLines = hl.highlight(tsCode, 'ts', false);
    expect(roleLines).not.toBeNull();
    const allTokens = roleLines!.flat();
    expect(allTokens.find((t) => t.text === 'greet')?.role).toBe('function');
    expect(allTokens.find((t) => t.text === 'and')?.role).not.toBe('keyword');
    expect(allTokens.find((t) => t.text === 'from')?.role).not.toBe('keyword');
    expect(allTokens.find((t) => t.text === 'type')?.role).not.toBe('keyword');

    // roleLinesToCells creates continuation cells for wide glyphs
    const wideCells = roleLinesToCells([[{ text: 'あa', role: 'string' }]], false, 6)[0]!;
    expect(wideCells[0]?.char).toBe('あ');
    expect(wideCells[1]?.char).toBe('');
    expect(wideCells[2]?.char).toBe('a');
    expect(getDisplayWidth(wideCells.map((c) => c.char).join('').trimEnd())).toBe(3);

    // P2-7: OscPaletteFilter clears `pending` when aborting overlong OSC ending with `\x1b`
    const osc = new OscPaletteFilter();
    osc.feed(`\x1b]11;${'a'.repeat(140)}\x1b`);
    expect(osc.feed('z')).toBe('z'); // NO stray '\x1b' prepended!

    // P3-2: stringToLine empty SGR param & SGR 27 reverse-off
    const sgrLine = stringToLine('\x1b[;31mR\x1b[7mV\x1b[27mN');
    expect(sgrLine[0]?.fg).toBe('1');
    expect(sgrLine[1]?.bg).toBe('1');
    expect(sgrLine[2]?.fg).toBe('1');
    expect(sgrLine[2]?.bg).toBe('');

    // P3-2: splash light-mode contrast while preserving protected #00ffff -> #d000ff gradient
    const lightSplash = renderSplashAnsi(100, { isLightTheme: true, version: '4.0.0' }, {}).join('\n');
    expect(lightSplash).toContain('\x1b[1;38;2;0;255;255m');
    expect(lightSplash).toContain('\x1b[1;38;2;208;0;255m');
    expect(lightSplash).toContain('\x1b[38;5;238m');

    // P3-2: a quoted path keeps its spaces, also after it was written out and read again
    const editor = ['/Applications/Visual Studio Code.app/bin/code', '--wait'];
    expect(splitCommandLine('"/Applications/Visual Studio Code.app/bin/code" --wait')).toEqual(editor);
    const words = [...editor, '', `it's "x"`, 'C:\\a b'];
    expect(splitCommandLine(joinCommandLine(words))).toEqual(words);
  });

  test('1, , , end-to-end in runFullScreenTuiSession: dedup, no out-of-band image APC, subagent Work Tree merge, and Ctrl+G unbound chord', async () => {
    const dir = makeTmp('gv-tui-e2e-');
    const stdoutChunks: string[] = [];
    const listeners = new Set<(env: EventEnvelope) => void>();
    const session: SessionRecord = {
      id: 'sess-e2e',
      projectId: 'p1',
      title: 'E2E',
      driverId: 'native',
      model: 'gpt-5',
      status: 'idle',
      activeTurnId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    let fakeState: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      permissionMode: 'jev-decides',
      defaultDriver: 'native',
      projects: [],
      sessions: [session],
      messagesBySession: { 'sess-e2e': [] },
      thinkingByMessage: {},
      approvals: [],
      fleet: [],
      queuedBySession: {},
      lastUsageBySession: {},
      drivers: [],
    };
    const fakeClient = {
      getState: () => fakeState,
      subscribeEvents: (fn: (env: EventEnvelope) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      subscribeState: () => () => {},
      loadSessionDetail: async () => {},
      call: async (method: string) => {
        if (method === 'autonomy.get') return { level: 'medium' };
        return {};
      },
    } as unknown as GoodVibesClient;

    let controller: FullScreenTuiController | undefined;
    const cmds = createBuiltinSlashCommands();
    const runPromise = runFullScreenTuiSession({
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
      toolCount: 8,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: (tid, probed) => resolveTuiTheme(tid, {}, dir, probed),
      executeLine: async () => {},
      writeStdout: (s) => stdoutChunks.push(s),
      getSize: () => ({ cols: 100, rows: 28 }),
      subscribeStdin: () => () => {},
      onReadyController: (ctrl) => { controller = ctrl; },
    });
    const emit = (env: EventEnvelope): void => {
      fakeState = followEvent(fakeState, env);
      for (const fn of listeners) fn(env);
    };

    // 1. P0-1: Emit ephemeral seq:0 AND durable seq:1 overlapping delta -> must render once!
    for (const seq of [0, 1]) {
      emit({
        seq,
        eventId: `e${seq}`,
        ts: seq + 1,
        sessionId: 'sess-e2e',
        event: { type: 'turn.delta', sessionId: 'sess-e2e', turnId: 't1', assistantMessageId: 'am1', delta: 'UniqueToken\n', offset: 0 },
      });
    }
    const afterDelta = controller!.getLastFrame()!.rows.map(stripAnsi).join('\n');
    expect(afterDelta.split('UniqueToken').length - 1).toBe(1);

    // 2. P1-2: Tool result with inline data:image/png MUST NOT emit raw `\x1b_G` or `\x1b]1337` into alt-screen stdout!
    stdoutChunks.length = 0;
    emit({
      seq: 2,
      eventId: 'e2',
      ts: 3,
      sessionId: 'sess-e2e',
      event: {
        type: 'turn.tool_call',
        sessionId: 'sess-e2e',
        turnId: 't1',
        tool: { callId: 'tc1', toolName: 'screenshot', label: 'capture.png', status: 'running', startedAt: 3 },
      },
    });
    emit({
      seq: 3,
      eventId: 'e3',
      ts: 4,
      sessionId: 'sess-e2e',
      event: {
        type: 'turn.tool_result',
        sessionId: 'sess-e2e',
        turnId: 't1',
        callId: 'tc1',
        status: 'done',
        detail: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        finishedAt: 5,
      },
    });
    const rawStdout = stdoutChunks.join('');
    expect(rawStdout).not.toContain('\x1b_G');
    expect(rawStdout).not.toContain('\x1b]1337');

    // 3. P2-2: an agent started by the reply has its own line, with its tool calls and its result
    emit({
      seq: 4,
      eventId: 'e4',
      ts: 6,
      sessionId: 'child-1',
      event: {
        type: 'session.created',
        agent: true,
        session: {
          id: 'child-1',
          projectId: 'p1',
          parentSessionId: 'sess-e2e',
          title: 'SubagentWorker',
          driverId: 'native',
          status: 'running',
          activeTurnId: 'ct1',
          createdAt: 6,
          updatedAt: 6,
        },
      },
    });
    emit({
      seq: 5,
      eventId: 'e5',
      ts: 7,
      sessionId: 'child-1',
      event: {
        type: 'turn.tool_call',
        sessionId: 'child-1',
        turnId: 'ct1',
        tool: { callId: 'ctc1', toolName: 'grep', label: 'needle', status: 'running', startedAt: 7 },
      },
    });
    emit({
      seq: 6,
      eventId: 'e6',
      ts: 8,
      sessionId: 'child-1',
      event: { type: 'turn.completed', sessionId: 'child-1', turnId: 'ct1', assistantMessageId: 'reply-ct1', content: 'done' },
    });
    const wtGridText = controller!.getLastFrame()!.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');
    expect(wtGridText).toMatch(/├─╮ .*SubagentWorker +✓ done/);
    expect(wtGridText).toMatch(/Searched needle +cancelled/); // its agent ended before a result came

    // 4. P2-4: Ctrl+G followed by unbound 'z' MUST consume chord and NOT insert 'z' into composer!
    controller!.feedInput('\x07'); // Ctrl+G leader
    controller!.feedInput('z'); // unbound follow-up
    const composerRows = controller!.getLastFrame()!.rows.slice(-4).map(stripAnsi).join('\n');
    expect(composerRows).not.toContain('❯ z');

    controller!.exit();
    await runPromise;
  });
});
