import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { buildSlashCommandMap, createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';
import { handleExtendedSubcommand } from './subcommands.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';

interface SkillStub {
  id: string;
  name: string;
  description: string;
  reviewState: 'draft' | 'approved' | 'rejected';
  enabled: boolean;
  sourceTier: string;
}

class SkillsStubClient extends GoodVibesClient {
  readonly calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
  private readonly stubState: ClientRuntimeState;
  readonly skills: SkillStub[];

  constructor(initialSkills: readonly SkillStub[], session?: SessionRecord) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.stubState = {
      ...createInitialClientState(),
      connection: 'connected',
      ...(session ? { sessions: [session], activeSessionId: session.id } : {}),
    };
    this.skills = initialSkills.map((s) => ({ ...s }));
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const p = params ?? {};
    this.calls.push({ method, params: p });
    if (method === 'skills.list') {
      return { skills: this.skills.map((s) => ({ ...s })) } as T;
    }
    if (method === 'skills.discover') {
      return { skills: this.skills.map((s) => ({ ...s })) } as T;
    }
    if (method === 'skills.read') {
      const id = String(p['id'] ?? '');
      const s = this.skills.find((x) => x.id === id);
      if (!s) throw new Error(`Unknown skill: ${id}`);
      if (!p['allowUnapproved'] && (!s.enabled || s.reviewState !== 'approved')) {
        throw new Error(`Refused reading skill "${id}"`);
      }
      return { skill: { ...s }, content: `# ${s.name}\nBody for ${s.id}` } as T;
    }
    if (method === 'skills.governance') {
      const id = String(p['id'] ?? '');
      const s = this.skills.find((x) => x.id === id);
      if (!s) throw new Error(`Unknown skill: ${id}`);
      if (typeof p['enabled'] === 'boolean') s.enabled = p['enabled'];
      if (p['reviewState'] === 'draft' || p['reviewState'] === 'approved' || p['reviewState'] === 'rejected') {
        s.reviewState = p['reviewState'];
      }
      return { ...s } as T;
    }
    return {} as T;
  }
}

function makeSlashCtx(client: GoodVibesClient, out: string[]): SlashCommandContext {
  return {
    client,
    sessionId: 'sess_1',
    projectId: 'proj_1',
    cwd: '/tmp/repo',
    nextCheckpointNum: () => 1,
    write: (text) => out.push(text),
    toggleAgentPane: () => false,
    setSessionId: () => {},
    setTheme: () => {},
    exit: () => {},
  };
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

function gridText(ctrl: FullScreenTuiController): string {
  const frame = ctrl.getLastFrame();
  if (!frame) return '';
  return frame.grid.cells
    .map((row) => row.map((c) => c.char || ' ').join('').trimEnd())
    .join('\n');
}

describe('CLI /skills slash command, goodvibes skills subcommand, and TUI Skills Inspector governance', () => {
  test('/skills slash command lists review/enabled badges, reads with allowUnapproved, and supports approve/reject/enable/disable', async () => {
    const client = new SkillsStubClient([
      { id: 'ws-deploy', name: 'Deploy', description: 'Deploy checklist', reviewState: 'approved', enabled: true, sourceTier: 'workspace' },
      { id: 'db-draft', name: 'Draft', description: 'Draft playbook', reviewState: 'draft', enabled: false, sourceTier: 'db' },
    ]);
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    const skillsCmd = slashMap.get('skills')!;

    expect(skillsCmd.complete?.([''])).toEqual(['list', 'discover', 'read', 'approve', 'reject', 'enable', 'disable']);

    // list displays [reviewState, enabled|disabled]
    const outList: string[] = [];
    await skillsCmd.run(['list'], makeSlashCtx(client, outList));
    const listText = outList.join('');
    expect(listText).toContain('ws-deploy [approved, enabled]');
    expect(listText).toContain('db-draft [draft, disabled]');

    // read passes allowUnapproved: true so disabled/draft skills can be inspected
    const outRead: string[] = [];
    await skillsCmd.run(['read', 'db-draft'], makeSlashCtx(client, outRead));
    expect(outRead.join('')).toContain('Body for db-draft');
    expect(client.calls.some((c) => c.method === 'skills.read' && c.params['id'] === 'db-draft' && c.params['allowUnapproved'] === true)).toBe(true);

    // approve, enable, reject, disable call skills.governance
    const outGov: string[] = [];
    await skillsCmd.run(['approve', 'db-draft'], makeSlashCtx(client, outGov));
    await skillsCmd.run(['enable', 'db-draft'], makeSlashCtx(client, outGov));
    await skillsCmd.run(['reject', 'ws-deploy'], makeSlashCtx(client, outGov));
    await skillsCmd.run(['disable', 'ws-deploy'], makeSlashCtx(client, outGov));

    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'db-draft' && c.params['reviewState'] === 'approved')).toBe(true);
    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'db-draft' && c.params['enabled'] === true)).toBe(true);
    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'ws-deploy' && c.params['reviewState'] === 'rejected')).toBe(true);
    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'ws-deploy' && c.params['enabled'] === false)).toBe(true);

    const govText = outGov.join('');
    expect(govText).toContain('Updated skill db-draft [approved, disabled].');
    expect(govText).toContain('Updated skill db-draft [approved, enabled].');
    expect(govText).toContain('Updated skill ws-deploy [rejected, enabled].');
    expect(govText).toContain('Updated skill ws-deploy [rejected, disabled].');

    // Missing <id> prints usage without calling RPC
    const callsBefore = client.calls.length;
    const outUsage: string[] = [];
    await skillsCmd.run(['approve'], makeSlashCtx(client, outUsage));
    expect(outUsage.join('')).toContain('Usage: /skills approve <id>');
    expect(client.calls.length).toBe(callsBefore);
  });

  test('goodvibes skills subcommand shows status badges in text mode, passes allowUnapproved on read, and wires governance actions', async () => {
    const client = new SkillsStubClient([
      { id: 'ws-lint', name: 'Lint', description: 'Lint rules', reviewState: 'approved', enabled: true, sourceTier: 'workspace' },
      { id: 'db-quarantined', name: 'Quarantined', description: 'Needs owner review', reviewState: 'rejected', enabled: false, sourceTier: 'db' },
    ]);

    const runCli = async (subArgs: readonly string[], output: 'text' | 'json' = 'text') => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await handleExtendedSubcommand({
        command: 'skills',
        subArgs,
        output,
        cwd: '/tmp/repo',
        client,
        out: (s) => stdout.push(s),
        errOut: (s) => stderr.push(s),
      });
      return { code, stdout: stdout.join(''), stderr: stderr.join('') };
    };

    // Text list shows [reviewState, enabled|disabled]
    const listText = await runCli(['list'], 'text');
    expect(listText.code).toBe(0);
    expect(listText.stdout).toContain('ws-lint [approved, enabled]');
    expect(listText.stdout).toContain('db-quarantined [rejected, disabled]');

    // JSON list preserves full structured output
    const listJson = await runCli(['list'], 'json');
    expect(listJson.code).toBe(0);
    const parsed = JSON.parse(listJson.stdout) as { skills: SkillStub[] };
    expect(parsed.skills).toHaveLength(2);

    // read passes allowUnapproved: true
    const readRes = await runCli(['read', 'db-quarantined'], 'json');
    expect(readRes.code).toBe(0);
    expect(readRes.stdout).toContain('Body for db-quarantined');
    expect(client.calls.some((c) => c.method === 'skills.read' && c.params['id'] === 'db-quarantined' && c.params['allowUnapproved'] === true)).toBe(true);

    // approve / reject / enable / disable call skills.governance
    expect((await runCli(['approve', 'db-quarantined'], 'json')).code).toBe(0);
    expect((await runCli(['enable', 'db-quarantined'], 'json')).code).toBe(0);
    expect((await runCli(['disable', 'ws-lint'], 'json')).code).toBe(0);
    expect((await runCli(['reject', 'ws-lint'], 'json')).code).toBe(0);

    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'db-quarantined' && c.params['reviewState'] === 'approved')).toBe(true);
    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'db-quarantined' && c.params['enabled'] === true)).toBe(true);
    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'ws-lint' && c.params['enabled'] === false)).toBe(true);
    expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'ws-lint' && c.params['reviewState'] === 'rejected')).toBe(true);

    // Missing <id> returns usage error
    const missingId = await runCli(['disable'], 'text');
    expect(missingId.code).toBe(2);
    expect(missingId.stderr).toContain('Usage: goodvibes skills disable <id>');
  });

  test('TUI Skills Inspector shows status, previews with allowUnapproved, and toggles/approves/rejects via Ctrl+T / Ctrl+A / Ctrl+X', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-skills-gov-'));
    const sess: SessionRecord = {
      id: 'sess-skills-1',
      projectId: 'proj-1',
      title: 'Skills TUI Test',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const client = new SkillsStubClient(
      [{ id: 'draft-ops', name: 'Draft Ops', description: 'Ops playbook', reviewState: 'draft', enabled: false, sourceTier: 'db' }],
      sess,
    );
    const cmds = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(cmds);
    let ctrl: FullScreenTuiController | undefined;
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => { resolveReady = r; });

    try {
      const loop = runFullScreenTuiSession({
        client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.4.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: false,
        quiet: false,
        verbose: false,
        toolCount: 4,
        initialHistory: [],
        commands: cmds,
        slashMap,
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, {}, dir, probedMode),
        executeLine: async (line, hooks) => {
          const parts = line.trim().slice(1).split(/\s+/);
          const def = slashMap.get(parts[0]!.toLowerCase());
          if (!def) return;
          await def.run(parts.slice(1), {
            client,
            sessionId: sess.id,
            projectId: sess.projectId,
            cwd: dir,
            dataDir: dir,
            nextCheckpointNum: () => 1,
            write: (t) => hooks.out(t),
            toggleAgentPane: () => false,
            setSessionId: hooks.setSessionId,
            setTheme: hooks.setThemeId,
            openPalette: hooks.openPalette,
            openWorkspaceModal: hooks.openWorkspaceModal,
            exit: () => ctrl?.exit(),
          });
        },
        writeStdout: () => {},
        getSize: () => ({ cols: 118, rows: 34 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; resolveReady(); },
      });
      await ready;
      await flushMicrotasks();

      // Open /skills inspector modal
      ctrl!.feedInput('/skills\r');
      await flushMicrotasks();
      const initialScreen = gridText(ctrl!);
      expect(initialScreen).toContain('Workspace Skills');
      expect(initialScreen).toContain('Draft Ops');
      expect(initialScreen).toContain('draft-ops, all projects');
      expect(initialScreen).toContain('Status: draft · disabled');
      expect(initialScreen).toContain('Ctrl+T: toggle on/off');

      // Enter previews disabled/draft skill using allowUnapproved: true
      ctrl!.feedInput('\x1b[20~\r'); // F9 in between: a press of its own, not the Enter that opened this
      await flushMicrotasks();
      expect(client.calls.some((c) => c.method === 'skills.read' && c.params['id'] === 'draft-ops' && c.params['allowUnapproved'] === true)).toBe(true);
      expect(gridText(ctrl!)).toContain('Body for draft-ops');

      // Ctrl+T (\x14) toggles enabled -> true and refreshes list
      ctrl!.feedInput('\x14');
      await flushMicrotasks();
      expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'draft-ops' && c.params['enabled'] === true)).toBe(true);
      expect(gridText(ctrl!)).toContain('Draft Ops: enabled');
      expect(gridText(ctrl!)).toContain('Status: draft · enabled');

      // Ctrl+A (\x01) approves skill and refreshes list
      ctrl!.feedInput('\x01');
      await flushMicrotasks();
      expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'draft-ops' && c.params['reviewState'] === 'approved')).toBe(true);
      expect(gridText(ctrl!)).toContain('Draft Ops: approved');
      expect(gridText(ctrl!)).toContain('Status: approved · enabled');

      // Ctrl+X (\x18) rejects skill and refreshes list
      ctrl!.feedInput('\x18');
      await flushMicrotasks();
      expect(client.calls.some((c) => c.method === 'skills.governance' && c.params['id'] === 'draft-ops' && c.params['reviewState'] === 'rejected')).toBe(true);
      expect(gridText(ctrl!)).toContain('Draft Ops: rejected');
      expect(gridText(ctrl!)).toContain('Status: rejected · enabled');

      ctrl!.exit();
      await loop;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
