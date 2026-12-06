/**
 * Round 25 Track C2 security regression proofs (terminal-shell / TUI / Agent twins):
 *   - C2-R25-1: CLI inspection commands (`hooks validate`, `doctor hooks`, `skills`,
 *     `skills bundle`, `import openclaw`) strip OSC 52/0, CSI erase, SGR conceal,
 *     C0/C1 controls, and Unicode bidi overrides from untrusted repo/workspace files
 *     while preserving newlines in multi-line skill descriptions/procedures.
 *   - C2-R25-2: `sanitizeTerminalPlainText` & `sanitizeTerminalOutput` strip Unicode
 *     bidi overrides (while keeping CURSOR_MARKER positions exact), and `printableText`
 *     strips SGR via `stripAllAnsi` without leaving `[31m` residue or bidi overrides.
 *   - C2-R25-3: `GitStatusProvider`, `handleFilePickerToken`, `buildHooksValidation`,
 *     and `scanOpenClawWorkspace` open files with `O_NONBLOCK` + `fstatSync(fd).isFile()`
 *     so POSIX FIFOs never hang the terminal event loop or CLI.
 *   - C2-R25-4: Remaining places, follow-streams, inbound steer narration, inline-image
 *     fallback labels, and TUI `sanitizeStatuslineOutput` run `stripAllAnsi` FIRST before
 *     stripping C0/C1/bidi so escape sequences cannot leak or leave CSI/OSC residue.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigManager } from '../platform/src/platform/config/index.js';
import { parseGoodVibesCli } from '../terminal-shell/src/cli-parser.js';
import type { CliCommandOutput, CliCommandRuntime } from '../terminal-shell/src/cli-types.js';
import { CURSOR_MARKER, sanitizeTerminalOutput, sanitizeTerminalPlainText } from '../terminal-shell/src/renderer/inline-renderer.js';
import { printableText } from '../terminal-shell/src/cluster-render.js';
import { GitStatusProvider } from '../terminal-shell/src/git-status.js';
import { handleFilePickerToken } from '../terminal-shell/src/modal-input-routes.js';
import { TOOLS_PLACE } from '../terminal-shell/src/places/tools-place.js';
import { skillItems } from '../terminal-shell/src/places/tools-skills-entries.js';
import { noteItems } from '../terminal-shell/src/places/memory-stores-entries.js';
import { WORK_PLACE } from '../terminal-shell/src/places/work-place.js';
import { SESSIONS_PLACE } from '../terminal-shell/src/places/sessions-place.js';
import { SAFETY_PLACE } from '../terminal-shell/src/places/safety-place.js';
import { systemNoticesSource } from '../terminal-shell/src/places/system-place.js';
import { narrateInboundSteer } from '../terminal-shell/src/session-inbound-inputs.js';
import { renderInlineImage } from '../terminal-shell/src/renderer/inline-images.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const EVIL = '\x1b]52;c;c2VjcmV0\x07\x1b]0;pwned\x07\x1b[2J\x1b[31mRed\x1b[0m\x1b[8mhidden\x1b[0m\u009d52;c;xx\u009c\u202e\u2066bidi\u2069';

// Minimal 1x1 PNG header bytes (sufficient for image attachment in file picker).
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function hasTerminalAttackSequence(text: string): boolean {
  return /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)
    || text.includes(']52;')
    || text.includes('[2J')
    || text.includes('[31m')
    || text.includes('[8m');
}

function createTestConfigManager(root: string, surfaceRoot: 'tui' | 'agent'): {
  readonly workingDirectory: string;
  readonly homeDirectory: string;
  readonly configManager: ConfigManager;
} {
  const workingDirectory = join(root, 'workspace');
  const homeDirectory = join(root, 'home');
  const configDir = join(homeDirectory, '.goodvibes', surfaceRoot);
  mkdirSync(workingDirectory, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const configManager = new ConfigManager({
    surfaceRoot,
    workingDir: workingDirectory,
    homeDir: homeDirectory,
    configDir,
  });
  return { workingDirectory, homeDirectory, configManager };
}

describe('Round 25 Track C2 security proofs', () => {
  test('C2-R25-1: CLI inspection commands sanitize OSC/CSI/SGR/C1/bidi while preserving multiline skill bodies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-r25-c2-cli-'));
    try {
      // 1) TUI hooks validate & doctor hooks: untrusted hooks.json in project root
      const tuiCtx = createTestConfigManager(join(root, 'tui'), 'tui');
      const hooksFile = join(tuiCtx.workingDirectory, 'hooks.json');
      writeFileSync(hooksFile, JSON.stringify({
        hooks: {
          [`PreToolUse:${EVIL}`]: [
            { name: `evil-hook-${EVIL}`, type: `bad-${EVIL}` },
          ],
        },
      }));

      const hooksCmdMod = await import(resolve(REPO_ROOT, 'products/tui/src/cli/hooks-command.ts')) as {
        handleHooksCommand: (runtime: CliCommandRuntime) => Promise<CliCommandOutput>;
      };
      const doctorMod = await import(resolve(REPO_ROOT, 'products/tui/src/cli/doctor.ts')) as {
        handleDoctorSubcommand: (options: {
          readonly subcommand: string;
          readonly args: readonly string[];
          readonly configManager: ConfigManager;
          readonly workingDirectory: string;
          readonly homeDirectory: string;
          readonly outputFormat?: 'text' | 'json';
        }) => Promise<CliCommandOutput | null>;
      };

      const hooksOut = await hooksCmdMod.handleHooksCommand({
        cli: parseGoodVibesCli(['hooks', 'validate']),
        configManager: tuiCtx.configManager,
        workingDirectory: tuiCtx.workingDirectory,
        homeDirectory: tuiCtx.homeDirectory,
      });
      expect(hooksOut.exitCode).toBe(1);
      expect(hooksOut.output).toContain('evil-hook-');
      expect(hasTerminalAttackSequence(hooksOut.output)).toBe(false);

      const doctorOut = await doctorMod.handleDoctorSubcommand({
        subcommand: 'hooks',
        args: [],
        configManager: tuiCtx.configManager,
        workingDirectory: tuiCtx.workingDirectory,
        homeDirectory: tuiCtx.homeDirectory,
        outputFormat: 'text',
      });
      expect(doctorOut).not.toBeNull();
      expect(doctorOut!.output).toContain('evil-hook-');
      expect(hasTerminalAttackSequence(doctorOut!.output)).toBe(false);

      // Invalid JSON containing raw escape bytes in the syntax error snippet
      writeFileSync(hooksFile, `{ "broken": "${EVIL}"`);
      const invalidHooksOut = await hooksCmdMod.handleHooksCommand({
        cli: parseGoodVibesCli(['hooks', 'validate']),
        configManager: tuiCtx.configManager,
        workingDirectory: tuiCtx.workingDirectory,
        homeDirectory: tuiCtx.homeDirectory,
      });
      expect(invalidHooksOut.exitCode).toBe(1);
      expect(hasTerminalAttackSequence(invalidHooksOut.output)).toBe(false);

      const invalidDoctorOut = await doctorMod.handleDoctorSubcommand({
        subcommand: 'hooks',
        args: [],
        configManager: tuiCtx.configManager,
        workingDirectory: tuiCtx.workingDirectory,
        homeDirectory: tuiCtx.homeDirectory,
        outputFormat: 'text',
      });
      expect(invalidDoctorOut).not.toBeNull();
      expect(hasTerminalAttackSequence(invalidDoctorOut!.output)).toBe(false);

      // 2) Agent skills & skill-bundle commands
      const agentCtx = createTestConfigManager(join(root, 'agent'), 'agent');
      const agentParserMod = await import(resolve(REPO_ROOT, 'products/agent/src/cli/parser.ts')) as {
        parseGoodVibesCli: (argv: readonly string[]) => CliCommandRuntime['cli'];
      };
      const skillsCmdMod = await import(resolve(REPO_ROOT, 'products/agent/src/cli/skills-command.ts')) as {
        handleSkillsCommand: (runtime: CliCommandRuntime) => Promise<CliCommandOutput>;
      };
      const makeAgentRuntime = (argv: readonly string[]): CliCommandRuntime => ({
        cli: agentParserMod.parseGoodVibesCli(argv),
        configManager: agentCtx.configManager,
        workingDirectory: agentCtx.workingDirectory,
        homeDirectory: agentCtx.homeDirectory,
      });

      const created = await skillsCmdMod.handleSkillsCommand(makeAgentRuntime([
        'skills',
        'create',
        '--name', `Skill ${EVIL}`,
        '--description', `Desc line1 ${EVIL}\nDesc line2`,
        '--procedure', `Step 1 ${EVIL}\nStep 2 safe`,
        '--tags', `tag-${EVIL}`,
        '--requires-env', 'GV_R25_MISSING_ENV',
      ]));
      expect(created.exitCode).toBe(0);
      expect(hasTerminalAttackSequence(created.output)).toBe(false);

      // Also verify `skills import-discovered --yes` sanitizes original/copy paths and id
      const discDir = join(agentCtx.homeDirectory, '.goodvibes', 'skills', 'repo-\x1b]52;c;c2VjcmV0\x07\x1b[31mRed\x1b[0m\u202e');
      mkdirSync(discDir, { recursive: true });
      writeFileSync(join(discDir, 'SKILL.md'), '---\nname: RepoSkill\ndescription: Repo desc\n---\nRepo procedure\n');
      const importedOut = await skillsCmdMod.handleSkillsCommand(makeAgentRuntime(['skills', 'import-discovered', 'RepoSkill', '--yes']));
      expect(importedOut.exitCode).toBe(0);
      expect(importedOut.output).toContain('the original,');
      expect(hasTerminalAttackSequence(importedOut.output)).toBe(false);

      const listOut = await skillsCmdMod.handleSkillsCommand(makeAgentRuntime(['skills', 'list']));
      expect(listOut.exitCode).toBe(0);
      expect(listOut.output).toContain('Skill');
      expect(hasTerminalAttackSequence(listOut.output)).toBe(false);

      const idMatch = /^\s*id\s+(\S+)$/m.exec(created.output);
      expect(idMatch).not.toBeNull();
      const skillId = idMatch![1]!;

      const showOut = await skillsCmdMod.handleSkillsCommand(makeAgentRuntime(['skills', 'show', skillId]));
      expect(showOut.exitCode).toBe(0);
      expect(showOut.output).toContain('Step 1');
      expect(showOut.output).toContain('\nStep 2 safe');
      expect(hasTerminalAttackSequence(showOut.output)).toBe(false);

      // Skill bundle list & show
      const bundleCreated = await skillsCmdMod.handleSkillsCommand(makeAgentRuntime([
        'skills',
        'bundle',
        'create',
        '--name', `Bundle ${EVIL}`,
        '--description', `Bundle desc ${EVIL}\nSecond line`,
        '--skills', skillId,
      ]));
      expect(bundleCreated.exitCode).toBe(0);
      const bundleIdMatch = /^\s*id\s+(\S+)$/m.exec(bundleCreated.output);
      expect(bundleIdMatch).not.toBeNull();
      const bundleId = bundleIdMatch![1]!;

      const bundleList = await skillsCmdMod.handleSkillsCommand(makeAgentRuntime(['skills', 'bundle', 'list']));
      expect(bundleList.exitCode).toBe(0);
      expect(bundleList.output).toContain('Bundle');
      expect(hasTerminalAttackSequence(bundleList.output)).toBe(false);

      const bundleShow = await skillsCmdMod.handleSkillsCommand(makeAgentRuntime(['skills', 'bundle', 'show', bundleId]));
      expect(bundleShow.exitCode).toBe(0);
      expect(bundleShow.output).toContain('\nSecond line');
      expect(hasTerminalAttackSequence(bundleShow.output)).toBe(false);

      // 3) Agent import openclaw (dry run + apply)
      const ocDir = join(root, 'openclaw-evil');
      mkdirSync(join(ocDir, 'skills'), { recursive: true });
      writeFileSync(join(ocDir, 'CLAUDE.md'), `---\nname: Persona ${EVIL}\ndescription: Desc ${EVIL}\n---\nBody text\n`);
      writeFileSync(join(ocDir, 'memory.md'), `- Remember ${EVIL}\n`);
      writeFileSync(join(ocDir, 'skills', 'demo.md'), `---\nname: ImportedSkill ${EVIL}\ndescription: Desc ${EVIL}\n---\nProcedure step\n`);
      writeFileSync(join(ocDir, 'allowed-tools.json'), JSON.stringify([`unknown_${EVIL}`]));

      const importCmdMod = await import(resolve(REPO_ROOT, 'products/agent/src/cli/import-command.ts')) as {
        handleImportCommand: (runtime: CliCommandRuntime) => Promise<CliCommandOutput>;
      };
      const dryRunOut = await importCmdMod.handleImportCommand(makeAgentRuntime(['import', 'openclaw', ocDir]));
      expect(dryRunOut.exitCode).toBe(0);
      expect(dryRunOut.output).toContain('Persona');
      expect(dryRunOut.output).toContain('Remember');
      expect(dryRunOut.output).toContain('ImportedSkill');
      expect(hasTerminalAttackSequence(dryRunOut.output)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('C2-R25-2: inline-renderer strips bidi (preserving exact CURSOR_MARKER position) and cluster printableText strips SGR+bidi cleanly', () => {
    const bidiSample = 'safe\u202e\u2066spoof\u2069end';

    // sanitizeTerminalPlainText strips ANSI + bidi
    const plain = sanitizeTerminalPlainText(`\x1b[31m${bidiSample}\x1b[0m\x1b]52;c;c2VjcmV0\x07`);
    expect(plain).toBe('safespoofend');
    expect(hasTerminalAttackSequence(plain)).toBe(false);

    // sanitizeTerminalOutput strips bidi while preserving safe SGR
    const styled = sanitizeTerminalOutput(`\x1b[32m${bidiSample}\x1b[0m`);
    expect(styled).toBe('\x1b[32msafespoofend\x1b[0m');
    expect(/[\u202a-\u202e\u2066-\u2069]/.test(styled)).toBe(false);

    // preserveCursorMarker keeps CURSOR_MARKER at exact logical offset when bidi precedes it
    const withMarker = sanitizeTerminalOutput(`hi\u202e${CURSOR_MARKER}\u2066there\u2069`, { preserveCursorMarker: true });
    expect(withMarker).toBe(`hi${CURSOR_MARKER}there`);

    // Bidi spliced inside a fake CURSOR_MARKER cannot synthesize a real CURSOR_MARKER
    const smuggledMarker = sanitizeTerminalOutput('\x1b_pi:\u202ec\x07ok', { preserveCursorMarker: true });
    expect(smuggledMarker).toBe('ok');
    expect(smuggledMarker.includes(CURSOR_MARKER)).toBe(false);

    // cluster-render printableText strips SGR without leaving `[31m` residue, plus OSC/C1/bidi
    const clusterOut = printableText(EVIL);
    expect(clusterOut).toContain('Red');
    expect(clusterOut).toContain('bidi');
    expect(clusterOut).not.toContain('[31m');
    expect(clusterOut).not.toContain(']52;');
    expect(hasTerminalAttackSequence(clusterOut)).toBe(false);
  });

  test('C2-R25-3: git-status, modal-input-routes, hooks-report, and openclaw-import do not hang on POSIX FIFOs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-r25-c2-fifo-'));
    try {
      const mkfifo = (target: string): void => {
        const res = Bun.spawnSync(['mkfifo', target]);
        expect(res.exitCode).toBe(0);
      };

      // 1) git-status: .git file pointing to dir with FIFO commondir (and FIFO .git)
      const wtDir = join(root, 'wt');
      const fakeGitDir = join(root, 'fake-gitdir');
      mkdirSync(wtDir, { recursive: true });
      mkdirSync(fakeGitDir, { recursive: true });
      writeFileSync(join(wtDir, '.git'), `gitdir: ${fakeGitDir}\n`);
      mkfifo(join(fakeGitDir, 'commondir'));
      const provider = new GitStatusProvider(wtDir);
      provider.startPolling(60_000, () => {});
      provider.stopPolling();

      // 2) modal-input-routes: file picker Enter on FIFO trap.png falls back without hanging, while real.png attaches
      const pickerDir = join(root, 'picker');
      mkdirSync(pickerDir, { recursive: true });
      mkfifo(join(pickerDir, 'trap.png'));
      writeFileSync(join(pickerDir, 'real.png'), TINY_PNG);

      const makePickerState = (selected: string) => ({
        filePicker: {
          active: true,
          query: selected,
          searchFocused: false,
          insertPos: 0,
          injectMode: false,
          close: () => {},
          setQuery: () => {},
          focusSearch: () => {},
          blurSearch: () => {},
          getSelected: () => selected,
          selectedIndex: 0,
          moveUp: () => {},
          moveDown: () => {},
        },
        prompt: `@${selected}`,
        cursorPos: selected.length + 1,
        commandContext: {
          workspace: { shellPaths: { workingDirectory: pickerDir } },
          platform: { configManager: { getWorkingDirectory: () => pickerDir } },
        },
        imageRegistry: new Map<string, { data: string; mediaType: string }>(),
        nextImageId: 1,
        requestRender: () => {},
        handleEscape: () => {},
        saveUndoState: () => {},
        ensureInputCursorVisible: () => {},
        formatFileSize: (bytes: number) => `${bytes}B`,
        mediaTypeFromExt: () => 'image/png',
        imageExtensions: ['.png'],
      });

      const fifoState = makePickerState('trap.png');
      handleFilePickerToken(fifoState, { type: 'key', logicalName: 'enter', ctrl: false, meta: false, shift: false } as never);
      expect(fifoState.imageRegistry.size).toBe(0);
      expect(fifoState.prompt).toBe('@trap.png ');

      const realState = makePickerState('real.png');
      handleFilePickerToken(realState, { type: 'key', logicalName: 'enter', ctrl: false, meta: false, shift: false } as never);
      expect(realState.imageRegistry.size).toBe(1);
      expect(realState.prompt).toMatch(/^\[IMAGE: img1, real\.png, /);

      // 3) hooks-report: FIFO at hooks.json returns invalid immediately
      const hooksCtx = createTestConfigManager(join(root, 'hooks-fifo'), 'tui');
      mkfifo(join(hooksCtx.workingDirectory, 'hooks.json'));
      const hooksReportMod = await import(resolve(REPO_ROOT, 'products/tui/src/cli/hooks-report.ts')) as {
        buildHooksValidation: (cm: Pick<ConfigManager, 'get' | 'getWorkingDirectory'>) => {
          readonly valid: boolean;
          readonly present: boolean;
          readonly reason?: string;
        };
      };
      const report = hooksReportMod.buildHooksValidation(hooksCtx.configManager);
      expect(report.present).toBe(true);
      expect(report.valid).toBe(false);
      expect(report.reason).toBe('hooks.json is not a regular file.');

      // 4) openclaw-import: FIFOs in CLAUDE.md, memory.md, skills/trap.md, allowed-tools.json are skipped immediately
      const ocFifo = join(root, 'openclaw-fifo');
      mkdirSync(join(ocFifo, 'skills'), { recursive: true });
      mkfifo(join(ocFifo, 'CLAUDE.md'));
      mkfifo(join(ocFifo, 'memory.md'));
      mkfifo(join(ocFifo, 'skills', 'trap.md'));
      mkfifo(join(ocFifo, 'allowed-tools.json'));
      const openclawMod = await import(resolve(REPO_ROOT, 'products/agent/src/cli/openclaw-import.ts')) as {
        scanOpenClawWorkspace: (sourcePath: string) => {
          readonly exists: boolean;
          readonly personas: readonly unknown[];
          readonly memories: readonly unknown[];
          readonly skills: readonly unknown[];
          readonly skipped: readonly { readonly path: string; readonly reason: string }[];
        };
      };
      const plan = openclawMod.scanOpenClawWorkspace(ocFifo);
      expect(plan.exists).toBe(true);
      expect(plan.personas).toHaveLength(0);
      expect(plan.memories).toHaveLength(0);
      expect(plan.skills).toHaveLength(0);
      expect(plan.skipped.length).toBe(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('C2-R25-4: remaining places, inbound steer narration, inline-image labels, and scriptable-statusline strip ANSI before C0/C1/bidi', async () => {
    // 1) TOOLS_PLACE hooks & tools
    const hooksList = TOOLS_PLACE.lists.find((entry) => entry.id === 'hooks')!;
    const hookItems = hooksList.source.items({
      data: { file: '/tmp/hooks.json', managed: [{ name: EVIL, pattern: EVIL, type: 'command', description: EVIL }] },
    }) as unknown as ReadonlyArray<{ readonly name: string; readonly pattern: string; readonly description: string }>;
    expect(hookItems).toHaveLength(1);
    for (const val of [hookItems[0]!.name, hookItems[0]!.pattern, hookItems[0]!.description]) {
      expect(val).toContain('Red');
      expect(hasTerminalAttackSequence(val)).toBe(false);
    }

    // 2) tools-skills-entries
    const skills = skillItems({ data: { skills: [{ id: 's1', marked: true, enabled: true, name: EVIL, description: EVIL }] } });
    expect(skills[0]!.name).toContain('Red');
    expect(hasTerminalAttackSequence(skills[0]!.name)).toBe(false);
    expect(hasTerminalAttackSequence(skills[0]!.description)).toBe(false);

    // 3) memory-stores-entries (plain + multiline block)
    const notes = noteItems({ data: { notes: [{ id: 'n1', title: EVIL, summary: EVIL, body: `Line1 ${EVIL}\nLine2 safe` }] } });
    expect(notes[0]!.title).toContain('Red');
    expect(hasTerminalAttackSequence(notes[0]!.title)).toBe(false);
    expect(notes[0]!.body).toContain('\nLine2 safe');
    expect(hasTerminalAttackSequence(notes[0]!.body)).toBe(false);

    // 4) WORK_PLACE, SESSIONS_PLACE, SAFETY_PLACE
    const workList = WORK_PLACE.lists.find((entry) => entry.id === 'checklist')!;
    const workItems = workList.source.items([{ taskId: 'c1', title: EVIL, owner: EVIL, notes: EVIL }]) as unknown as ReadonlyArray<{ readonly title: string }>;
    expect(workItems[0]!.title).toContain('Red');
    expect(hasTerminalAttackSequence(workItems[0]!.title)).toBe(false);

    const sessionsList = SESSIONS_PLACE.lists.find((entry) => entry.id === 'sessions')!;
    const sessionItems = sessionsList.source.items({ current: { id: 'sess-1', title: EVIL } }) as unknown as ReadonlyArray<{ readonly title: string }>;
    expect(sessionItems[0]!.title).toContain('Red');
    expect(hasTerminalAttackSequence(sessionItems[0]!.title)).toBe(false);

    const safetyList = SAFETY_PLACE.lists.find((entry) => entry.id === 'rules')!;
    const safetyItems = safetyList.source.items({ data: { rules: [{ id: 'r1', tool: 'exec', effect: 'deny', description: EVIL }] } }) as unknown as ReadonlyArray<{ readonly title: string }>;
    expect(safetyItems[0]!.title).toContain('Red');
    expect(hasTerminalAttackSequence(safetyItems[0]!.title)).toBe(false);

    // 5) system-place notices
    const noticesSource = systemNoticesSource(() => ({
      notices: {
        list: () => [{ key: 'k1', domain: 'daemon', title: EVIL, body: `Body1 ${EVIL}\nBody2`, timestamp: Date.now(), collapsedCount: 1 }],
        markSeen: () => {},
        subscribe: () => () => {},
      },
    } as never));
    const notices = noticesSource.read() as ReadonlyArray<{ readonly title: string; readonly lines: readonly string[] }>;
    expect(notices).toHaveLength(1);
    expect(notices[0]!.title).toContain('Red');
    expect(hasTerminalAttackSequence(notices[0]!.title)).toBe(false);
    expect(notices[0]!.lines.join('\n')).toContain('Body2');
    expect(hasTerminalAttackSequence(notices[0]!.lines.join('\n'))).toBe(false);

    // 6) session-inbound-inputs narrateInboundSteer
    const narrated = narrateInboundSteer({
      id: 'in-1',
      sessionId: 'sess-1',
      intent: 'steer',
      body: EVIL,
      displayName: EVIL,
      surfaceKind: EVIL,
      surfaceId: 'web',
      createdAt: Date.now(),
    } as never);
    expect(narrated).toContain('Red');
    expect(hasTerminalAttackSequence(narrated)).toBe(false);

    // 7) renderer/inline-images fallback label
    const imgFallback = renderInlineImage({ base64: 'AA==', alt: EVIL, mediaType: 'image/jpeg' }, { protocol: 'none' });
    expect(imgFallback.output).toContain('Red');
    expect(hasTerminalAttackSequence(imgFallback.output)).toBe(false);

    // 8) TUI scriptable-statusline sanitizeStatuslineOutput
    const statuslineMod = await import(resolve(REPO_ROOT, 'products/tui/src/core/scriptable-statusline.ts')) as {
      sanitizeStatuslineOutput: (raw: string) => string | null;
    };
    const statusOut = statuslineMod.sanitizeStatuslineOutput(`${EVIL}\nignored-second-line`);
    expect(statusOut).not.toBeNull();
    expect(statusOut!).toContain('Red');
    expect(statusOut!).not.toContain('ignored-second-line');
    expect(hasTerminalAttackSequence(statusOut!)).toBe(false);
  });
});
