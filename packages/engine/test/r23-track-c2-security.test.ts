/**
 * Round 23 Track C2 security regression proofs (terminal-shell / TUI / Agent twins):
 *   - C2-R23-1: Fullscreen DiffEngine output boundary + code-block / markdown-table /
 *     markdown / diff-view / inline-images escape & control-char injection defenses.
 *   - C2-R23-2: OSC 9 notification builder strips C0/C1 controls and bidi overrides
 *     (and OSC 7577 strips bidi overrides).
 *   - C2-R23-3: Pre-trust ensureGoodvibesGitignore rejects symlinks at .git/gitDir/
 *     commondir/info/exclude, validates real git directories (HEAD + objects), and
 *     opens exclude with O_NOFOLLOW while still handling legitimate repos & worktrees.
 *   - C2-R23-4: Setup smoke history / operator catalog accumulators use Map +
 *     Object.fromEntries so Object.prototype keys (toString, __proto__) never corrupt counts.
 *   - C2-R23-5: settings-screen help/pickers guard plain-object lookups with Object.hasOwn
 *     so Object.prototype keys (toString, constructor, __proto__) never leak prototype values.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TerminalBuffer } from '../terminal-shell/src/renderer/buffer.js';
import { DiffEngine } from '../terminal-shell/src/renderer/diff.js';
import { renderCodeBlock } from '../terminal-shell/src/renderer/code-block.js';
import { renderTable } from '../terminal-shell/src/renderer/markdown-table.js';
import { renderMarkdown } from '../terminal-shell/src/renderer/markdown.js';
import { encodeITerm2Image, encodeKittyGraphics, renderInlineImage } from '../terminal-shell/src/renderer/inline-images.js';
import { buildOsc7577ResumeSequence } from '../terminal-shell/src/terminal-lifecycle.js';
import { flagHelp } from '../terminal-shell/src/settings-screen/help.js';
import { openEnumPicker } from '../terminal-shell/src/settings-screen/pickers.js';
import type { Line } from '../platform/src/platform/types/grid.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function hasForbiddenControl(text: string): boolean {
  return /[\x00-\x1f\x7f-\x9f]/.test(text);
}

function lineRawChars(lines: readonly Line[]): string {
  return lines.map((line) => line.map((cell) => cell.char).join('')).join('');
}

describe('Round 23 Track C2 security proofs', () => {
  test('C2-R23-1: DiffEngine sanitizes cell.char payloads and preserves column alignment', () => {
    const buf = new TerminalBuffer(20, 2);
    // Inject raw 7-bit OSC 52, 8-bit C1 OSC 52, single bare ESC, and tab into grid cells.
    buf.setCell(0, 0, { char: '\x1b]52;c;c2VjcmV0\x07' });
    buf.setCell(1, 0, { char: '\u009d52;c;c2VjcmV0\u009c' });
    buf.setCell(2, 0, { char: '\x1b' });
    buf.setCell(3, 0, { char: '\t' });
    buf.setCell(4, 0, { char: 'A' });

    const out = new DiffEngine({ capability: 'truecolor', syncedOutput: false }).diff(null, buf);
    expect(out).not.toContain('\x1b]52;');
    expect(out).not.toContain('\x07');
    expect(out).not.toContain('\u009d');
    expect(out).not.toContain('\u009c');
    // Stripped single ESC cell at col 2 falls back to ' ' and tab at col 3 normalizes to ' '
    // before 'A' at col 4, preserving contiguous run column alignment.
    expect(out).toContain('  A');
  });

  test('C2-R23-1: code-block, markdown-table, markdown, diff-view, and inline-images strip escape payloads', async () => {
    // 1) code-block: malicious fence lang + C1 controls in code body + long lang overflow check
    const codeLines = renderCodeBlock(
      ['const x = "\u009d52;c;AAAA\u009c";'],
      'ts\x1b]52;c;AAAA\x07\u009d52;c;BBBB\u009c' + 'x'.repeat(80),
      40,
      { isStreaming: true },
    );
    expect(hasForbiddenControl(lineRawChars(codeLines))).toBe(false);
    for (const line of codeLines) {
      expect(line.length).toBe(40);
    }

    // 2) markdown-table: C0/C1 escape sequences inside cells never leak or widen rows past width
    const tableLines = renderTable(
      [
        '| Header | Value |',
        '| --- | --- |',
        '| a\x1b]52;c;AAAA\x07 | b\u009d52;c;BBBB\u009c\u0301 |',
      ],
      40,
      2,
      2,
    );
    expect(hasForbiddenControl(lineRawChars(tableLines))).toBe(false);
    for (const line of tableLines) {
      expect(line.length).toBe(40);
    }

    // 3) markdown prose sibling: C0/C1 escapes inside text/code/link never reach cells
    const mdLines = renderMarkdown('hello \x1b]52;c;AAAA\x07 `\u009d52;c;BBBB\u009c`', 40);
    expect(hasForbiddenControl(lineRawChars(mdLines))).toBe(false);

    // 4) agent diff-view: C1 controls stripped from diff lines
    const diffViewMod = await import(resolve(REPO_ROOT, 'products/agent/src/renderer/diff-view.ts')) as {
      renderDiffView: (diffText: string, width: number, filename?: string) => Line[];
    };
    const diffLines = diffViewMod.renderDiffView(
      '@@ -1,1 +1,1 @@\n-\u009d52;c;AAAA\u009c\n+\x1b]52;c;BBBB\x07ok',
      40,
      'file.ts',
    );
    expect(hasForbiddenControl(lineRawChars(diffLines))).toBe(false);
    expect(lineRawChars(diffLines)).toContain('ok');

    // 5) inline-images sibling: malicious base64 cannot break out of Kitty APC or iTerm2 OSC 1337
    const evilBase64 = 'iVBORw0K\x1b\\\x1b]52;c;AAAA\x07\u009c\u009d52;c;BBBB\u009c';
    const kitty = encodeKittyGraphics({ base64: evilBase64, columns: Number.POSITIVE_INFINITY, rows: 10 });
    expect(kitty).not.toContain('\x1b]52;');
    expect(kitty).not.toContain('\x07');
    expect(kitty).not.toContain('\u009c');
    expect(kitty).not.toContain('\u009d');
    expect(kitty).not.toContain('Infinity');
    expect(kitty).toBe('\x1b_Ga=T,f=100,q=2,r=10,m=0;iVBORw0K52cAAAA52cBBBB\x1b\\');

    const iterm = encodeITerm2Image({ base64: evilBase64, columns: 20, rows: Number.NaN });
    expect(iterm).not.toContain('\x1b]52;');
    expect(iterm).not.toContain('\u009c');
    expect(iterm).not.toContain('\u009d');
    expect(iterm).toBe('\x1b]1337;File=inline=1;preserveAspectRatio=1;width=20:iVBORw0K52cAAAA52cBBBB\x07');

    const fallback = renderInlineImage(
      { base64: 'AA==', alt: 'pic\x1b]52;c;AAAA\x07\u202e.png' },
      { protocol: 'none' },
    );
    expect(fallback.output).toBe('[Image: pic.png]');
  });

  test('C2-R23-2: buildOsc9 and buildOsc7577ResumeSequence strip C0/C1 controls and bidi overrides', async () => {
    const notifierMod = await import(resolve(REPO_ROOT, 'products/tui/src/core/terminal-notifier.ts')) as {
      buildOsc9: (message: string) => string;
    };
    const payload = 'Alert\tline1\nline2\u009c\u009d52;c;c2VjcmV0\u009c\x1b]52;c;eA==\x07\u202e\u2066done\u2069';
    const seq = notifierMod.buildOsc9(payload);
    expect(seq.startsWith('\x1b]9;')).toBe(true);
    expect(seq.endsWith('\x07')).toBe(true);
    const body = seq.slice(4, -1);
    expect(body).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
    expect(body).toContain('Alert line1 line2');
    expect(body).toContain('done');

    const osc7577 = buildOsc7577ResumeSequence(['goodvibes', '--resume', 'abc\u009c\u009d52;c;x\u202e123']);
    expect(osc7577.slice(7, -1)).not.toMatch(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
  });

  test('C2-R23-3: ensureGoodvibesGitignore blocks symlinks and fake gitdir targets while updating real repos and worktrees', async () => {
    const gitignoreMod = await import(resolve(REPO_ROOT, 'products/tui/src/cli/ensure-goodvibes-gitignore.ts')) as {
      ensureGoodvibesGitignore: (projectRoot: string) => boolean;
    };
    const root = mkdtempSync(join(tmpdir(), 'gv-r23-c2-git-'));
    try {
      // 1) Control: legitimate git repo writes .git/info/exclude once and is idempotent
      const realRepo = join(root, 'real-repo');
      mkdirSync(join(realRepo, '.git', 'objects'), { recursive: true });
      writeFileSync(join(realRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      expect(gitignoreMod.ensureGoodvibesGitignore(realRepo)).toBe(true);
      expect(readFileSync(join(realRepo, '.git', 'info', 'exclude'), 'utf-8')).toContain('.goodvibes/');
      expect(gitignoreMod.ensureGoodvibesGitignore(realRepo)).toBe(false);

      // 2) Control: legitimate linked worktree with gitdir + commondir updates common info/exclude
      const mainGit = join(root, 'main-repo', '.git');
      const wtGit = join(mainGit, 'worktrees', 'wt1');
      mkdirSync(join(mainGit, 'objects'), { recursive: true });
      writeFileSync(join(mainGit, 'HEAD'), 'ref: refs/heads/main\n');
      mkdirSync(wtGit, { recursive: true });
      writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/wt1\n');
      writeFileSync(join(wtGit, 'commondir'), '../..\n');
      const wtDir = join(root, 'linked-wt');
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGit}\n`);
      expect(gitignoreMod.ensureGoodvibesGitignore(wtDir)).toBe(true);
      expect(readFileSync(join(mainGit, 'info', 'exclude'), 'utf-8')).toContain('.goodvibes/');

      // 3) Attack: .git file pointing to an arbitrary non-git directory
      const victimDir = join(root, 'victim-dir');
      mkdirSync(victimDir, { recursive: true });
      const fakeGitdirRepo = join(root, 'fake-gitdir');
      mkdirSync(fakeGitdirRepo, { recursive: true });
      writeFileSync(join(fakeGitdirRepo, '.git'), `gitdir: ${victimDir}\n`);
      expect(gitignoreMod.ensureGoodvibesGitignore(fakeGitdirRepo)).toBe(false);
      expect(() => readFileSync(join(victimDir, 'info', 'exclude'), 'utf-8')).toThrow();

      // 4) Attack: symlink at .git pointing to a real git dir
      const symlinkDotGitRepo = join(root, 'symlink-dotgit');
      const outsideGit = join(root, 'outside-real-git');
      mkdirSync(join(outsideGit, 'objects'), { recursive: true });
      writeFileSync(join(outsideGit, 'HEAD'), 'ref: refs/heads/main\n');
      mkdirSync(symlinkDotGitRepo, { recursive: true });
      symlinkSync(outsideGit, join(symlinkDotGitRepo, '.git'));
      expect(gitignoreMod.ensureGoodvibesGitignore(symlinkDotGitRepo)).toBe(false);
      expect(() => readFileSync(join(outsideGit, 'info', 'exclude'), 'utf-8')).toThrow();

      // 5) Attack: symlink at .git/info/exclude pointing to an arbitrary victim file
      const symlinkExcludeRepo = join(root, 'symlink-exclude');
      const victimFile = join(root, 'victim.txt');
      writeFileSync(victimFile, 'untouched\n');
      mkdirSync(join(symlinkExcludeRepo, '.git', 'objects'), { recursive: true });
      mkdirSync(join(symlinkExcludeRepo, '.git', 'info'), { recursive: true });
      writeFileSync(join(symlinkExcludeRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      symlinkSync(victimFile, join(symlinkExcludeRepo, '.git', 'info', 'exclude'));
      expect(gitignoreMod.ensureGoodvibesGitignore(symlinkExcludeRepo)).toBe(false);
      expect(readFileSync(victimFile, 'utf-8')).toBe('untouched\n');

      // 6) Attack: symlink at .git/info directory
      const symlinkInfoRepo = join(root, 'symlink-info');
      const victimInfoDir = join(root, 'victim-info-dir');
      mkdirSync(victimInfoDir, { recursive: true });
      mkdirSync(join(symlinkInfoRepo, '.git', 'objects'), { recursive: true });
      writeFileSync(join(symlinkInfoRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      symlinkSync(victimInfoDir, join(symlinkInfoRepo, '.git', 'info'));
      expect(gitignoreMod.ensureGoodvibesGitignore(symlinkInfoRepo)).toBe(false);
      expect(() => readFileSync(join(victimInfoDir, 'exclude'), 'utf-8')).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('C2-R23-4: setup smoke resultCounts accumulators handle Object.prototype keys without corruption', async () => {
    const smokeMod = await import(resolve(REPO_ROOT, 'products/agent/src/tools/agent-harness-setup-smoke.ts')) as {
      setupSmokeEvidenceHistory: (listed: {
        status: 'available';
        artifacts: ReadonlyArray<{
          id: string;
          createdAt: number;
          metadata: Record<string, unknown>;
        }>;
      }) => Record<string, unknown>;
      setupWizardSmokeHistory: (listed: {
        status: 'available';
        artifacts: ReadonlyArray<{
          id: string;
          createdAt: number;
          metadata: Record<string, unknown>;
        }>;
      }) => { resultCounts: Record<string, number> };
    };
    const artifacts = [
      { id: 'a1', createdAt: 1_700_000_000_000, metadata: { result: 'toString' } },
      { id: 'a2', createdAt: 1_700_000_000_001, metadata: { result: 'toString' } },
      { id: 'a3', createdAt: 1_700_000_000_002, metadata: { result: '__proto__' } },
      { id: 'a4', createdAt: 1_700_000_000_003, metadata: { result: 'passed' } },
    ];
    const history = smokeMod.setupSmokeEvidenceHistory({ status: 'available', artifacts });
    const wizard = smokeMod.setupWizardSmokeHistory({ status: 'available', artifacts });
    const historyCounts = history['resultCounts'] as Record<string, number>;

    for (const counts of [historyCounts, wizard.resultCounts]) {
      expect(Object.hasOwn(counts, 'toString')).toBe(true);
      expect(counts['toString']).toBe(2);
      expect(Object.hasOwn(counts, '__proto__')).toBe(true);
      expect(counts['__proto__']).toBe(1);
      expect(counts['passed']).toBe(1);
      expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
    }
  });

  test('C2-R23-5: settings-screen flagHelp and openEnumPicker guard enum description/label lookups with Object.hasOwn', () => {
    const baseState: Parameters<typeof flagHelp>[0] = {
      viewed: 'tui' as const,
      own: 'tui' as const,
      otherProgramKey: 'a',
      editingMode: false,
      editBuffer: '',
    };
    const fakeEntry = {
      setting: {
        key: 'behavior.themeMode',
        label: 'Theme mode',
        default: 'auto',
        type: 'enum' as const,
        description: 'Theme mode.',
        enumValues: ['auto', 'toString', 'constructor', '__proto__'],
        enumLabels: { auto: 'Auto' },
      },
      currentValue: 'toString',
      isDefault: false,
      owner: 'tui' as const,
    };
    const lines = flagHelp(
      baseState,
      {
        feature: {
          id: 'theme',
          name: 'Theme',
          description: 'Controls theme mode.',
          defaultEnabled: true,
          restartRequired: false,
          enablement: { key: 'behavior.themeMode' },
        },
        state: 'enabled',
        pendingRestart: false,
      } as unknown as Parameters<typeof flagHelp>[1],
      fakeEntry as unknown as Parameters<typeof flagHelp>[2],
    );
    const joined = lines.map((l) => l.text).join('\n');
    expect(joined).not.toContain('function toString');

    // Also test non-existent key matching Object.prototype property name ('toString'),
    // where unguarded lookup would resolve Object.prototype.toString['name'] === 'toString'.
    const protoKeyLines = flagHelp(
      baseState,
      {
        feature: {
          id: 'proto',
          name: 'Proto',
          description: 'Prototype key test.',
          defaultEnabled: false,
          restartRequired: false,
          enablement: { key: 'toString' },
        },
        state: 'disabled',
        pendingRestart: false,
      } as unknown as Parameters<typeof flagHelp>[1],
      { ...fakeEntry, currentValue: 'name' } as unknown as Parameters<typeof flagHelp>[2],
    );
    expect(protoKeyLines.some((l) => l.kind === 'text' && l.text.includes('name: toString'))).toBe(false);

    // Sibling: openEnumPicker with Object.prototype values
    let capturedItems: ReadonlyArray<{ id: string; label: string; detail?: string | undefined }> = [];
    openEnumPicker(
      {
        viewed: 'tui',
        context: {
          openSelection: (
            _title: string,
            items: ReadonlyArray<{ id: string; label: string; detail?: string | undefined }>,
          ) => {
            capturedItems = items;
          },
        },
        setMessage: () => {},
        redraw: () => {},
        write: async () => {},
        targetOf: () => ({ store: 'local', key: 'behavior.themeMode' }),
      } as unknown as Parameters<typeof openEnumPicker>[0],
      fakeEntry as unknown as Parameters<typeof openEnumPicker>[1],
    );
    const toStringItem = capturedItems.find((item) => item.id === 'toString');
    expect(toStringItem).toBeDefined();
    expect(typeof toStringItem?.label).toBe('string');
    expect(toStringItem?.label).not.toContain('function toString');
    expect(toStringItem?.detail).toBeUndefined();
  });
});
