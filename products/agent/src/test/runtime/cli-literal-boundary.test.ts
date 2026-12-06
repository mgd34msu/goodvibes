// Proves: Agent CLI handlers enforce `--` literal boundaries in memory, skills, skill bundles, setup pair, workspaces, profiles, knowledge, and strict catalog valued options.
// Red when: `--` fails to terminate option parsing, a valued flag swallows `--`, leading `--` bypasses subcommand validation, unregister reports ok:true when removed is false, or valued catalog options silently accept missing values.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { connectedHostOperatorTokenPath } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-auth';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { parseGoodVibesCli } from '../../cli/parser.ts';
import { parseOptions as parseMemoryOptions, handleMemoryCommand } from '../../cli/memory-command.ts';
import { parseOptions as parseLibraryOptions } from '../../cli/local-library-command-shared.ts';
import { handleSkillsCommand } from '../../cli/skills-command.ts';
import { handleWorkspacesCommand } from '../../cli/workspaces-command.ts';
import { handleProfilesCommand } from '../../cli/profiles-command.ts';
import { handleAgentKnowledgeCommand, handleCompatCommand, handleDelegateCommand } from '../../cli/agent-knowledge-command.ts';
import { resolveStatusOrDoctorCliRoute } from '../../cli/entrypoint.ts';
import { runStatusCommand } from '../../cli/status-command.ts';
import { handleBrowserCommand, parseBrowserRest, resolveBrowserCommandPlan } from '../../cli/browser-command.ts';
import { handleImportCommand } from '../../cli/import-command.ts';
import { handleRelayCommand } from '../../cli/relay-command.ts';
import { handleCiCommand } from '../../cli/ci-command.ts';
import { handlePrincipalsCommand } from '../../cli/principals-command.ts';
import { handleOwnerProfileCommand } from '../../cli/owner-profile-command.ts';
import { handleChannelProfilesCommand } from '../../cli/channel-profiles-command.ts';
import { handleFleetCommand } from '../../cli/fleet-command.ts';
import { handleGoodVibesCliCommand } from '../../cli/management.ts';
import { applyRuntimeCommandEndpointFlagOverrides, applyRuntimeUrlOverride } from '../../cli/config-overrides.ts';
import { renderPairing } from '../../cli/management-commands.ts';
import { readHiddenPairingCode, runSetupPairingCommand, runSetupUnpairCommand } from '../../cli/setup-pair-command.ts';
import { metadataCliResult } from '../../cli/metadata.ts';
import { scanOpenClawWorkspace } from '../../cli/openclaw-import.ts';
import { pairAgentHostWithCode } from '../../runtime/agent-host-pairing.ts';
import { localStackForProvider, stripUrlCredentials } from '../../tools/agent-harness-local-model-url.ts';
import { agentHarnessAskWords } from '../../tools/agent-harness-tool.ts';
import { describeHarnessKeybinding } from '../../tools/agent-harness-keybinding-metadata.ts';
import { releaseReadinessSummary } from '../../tools/agent-harness-release-readiness.ts';
import { releaseEvidenceSummary } from '../../tools/agent-harness-release-evidence.ts';
import { missingUserRunEvidence } from '../../tools/agent-harness-setup-smoke.ts';
import { extractTarGzEntry, extractTarGzTree, readTarGzEntries } from '../../runtime/tar-archive.ts';
import { makeProjectTempDir } from '../helpers/project-temp.ts';

function createRuntime(argv: readonly string[], label: string) {
  const root = makeProjectTempDir(label);
  const workingDirectory = join(root, 'workspace');
  const homeDirectory = join(root, 'home');
  const configDir = join(homeDirectory, '.goodvibes', 'goodvibes-agent');
  mkdirSync(workingDirectory, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const configManager = new ConfigManager({
    surfaceRoot: 'goodvibes-agent',
    workingDir: workingDirectory,
    homeDir: homeDirectory,
    configDir,
  });
  return {
    cli: parseGoodVibesCli(argv),
    configManager,
    workingDirectory,
    homeDirectory,
  };
}

describe('Agent CLI -- literal boundary and option arity', () => {
  test('memory parseOptions stops option parsing at -- and subcommands resolve literal ids/args', async () => {
    const parsed = parseMemoryOptions(['--summary', 'hello', '--', '--yes', '--scope', 'team']);
    expect(parsed.values.get('summary')).toBe('hello');
    expect(parsed.flags.has('yes')).toBe(false);
    expect(parsed.values.has('scope')).toBe(false);
    expect(parsed.positionals).toEqual(['--yes', '--scope', 'team']);

    // `memory show -- <id>` strips `--` and looks up the literal id instead of `'--'`.
    const showMissing = await handleMemoryCommand(createRuntime(['memory', 'show', '--', 'mem-123'], 'mem-show-dd'));
    expect(showMissing.exitCode).toBe(1);
    expect(showMissing.output).toContain('mem-123');
    expect(showMissing.output).not.toContain('Memory record not found --');

    // `memory queue -- 5` parses `5` instead of failing on `'--'`.
    const queue = await handleMemoryCommand(createRuntime(['memory', 'queue', '--', '5'], 'mem-queue-dd'));
    expect(queue.exitCode).toBe(0);

    // `memory stale -- <id> <reason>` resolves `<id>` after `--`.
    const staleMissing = await handleMemoryCommand(createRuntime(['memory', 'stale', '--', 'mem-456', 'outdated'], 'mem-stale-dd'));
    expect(staleMissing.exitCode).toBe(1);
    expect(staleMissing.output).toContain('mem-456');
  });

  test('local library parseOptions never swallows -- and skills/bundles commands strip --', async () => {
    const parsed = parseLibraryOptions(['--name', '--', 'skill-1']);
    expect(parsed.values.has('name')).toBe(false);
    expect(parsed.flags.has('name')).toBe(true);
    expect(parsed.positionals).toEqual(['skill-1']);

    const skillShow = await handleSkillsCommand(createRuntime(['skills', 'show', '--', 'skill-abc'], 'skills-show-dd'));
    expect(skillShow.exitCode).toBe(1);
    expect(skillShow.output).toContain('Unknown Agent skill skill-abc');

    const bundleShow = await handleSkillsCommand(createRuntime(['skills', 'bundle', 'show', '--', 'bundle-abc'], 'bundle-show-dd'));
    expect(bundleShow.exitCode).toBe(1);
    expect(bundleShow.output).toContain('Unknown Agent skill bundle bundle-abc');
  });

  test('setup pair, workspaces, profiles, and knowledge refuse unexpected literal args / leading -- with exit 2', async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      const pairCode = await runSetupPairingCommand(createRuntime(['setup', 'pair', '--with-code', '--', 'extra'], 'setup-pair-dd'));
      expect(pairCode).toBe(2);
    } finally {
      console.error = origErr;
    }

    const wsLeading = await handleWorkspacesCommand(createRuntime(['workspaces', '--', 'list'], 'ws-leading-dd'));
    expect(wsLeading.exitCode).toBe(2);

    const profLeading = await handleProfilesCommand(createRuntime(['profiles', '--', 'list'], 'prof-leading-dd'));
    expect(profLeading.exitCode).toBe(2);

    const kbLeading = await handleAgentKnowledgeCommand(createRuntime(['knowledge', '--', 'status'], 'kb-leading-dd'));
    expect(kbLeading.exitCode).toBe(2);

    // workspaces unregister reports ok: false when target was not registered.
    const wsUnreg = await handleWorkspacesCommand(createRuntime(['workspaces', 'unregister', '--yes', '--json'], 'ws-unreg'));
    expect(wsUnreg.exitCode).toBe(1);
    expect(JSON.parse(wsUnreg.output)).toMatchObject({ ok: false, removed: false });
  });

  test('catalog declares valued options as takesValue:true and keeps boolean flags bare', () => {
    // Missing values on valued flags are refused at parse time.
    expect(parseGoodVibesCli(['workspaces', 'register', '--label']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['principals', 'create', '--name']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['ci', 'status', 'org/repo', '--pr']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['owner-profile', 'note', '--section']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['channel-profiles', 'get', 'slack', '--channel-id']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['fleet', 'attempts', 'list', '--workstream']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['profiles', 'create', 'work', '--template']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['skills', 'create', '--name']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['knowledge', 'search', 'topic', '--limit']).errors.length).toBeGreaterThan(0);

    // Controls: boolean flags remain accepted without values.
    expect(parseGoodVibesCli(['workspaces', 'register', '--yes']).errors).toEqual([]);
    expect(parseGoodVibesCli(['principals', 'update', 'p1', '--clear-identities', '--yes']).errors).toEqual([]);
    expect(parseGoodVibesCli(['ci', 'watches', 'create', 'org/repo', '--delivery-channel', 'slack:C1', '--trigger-fix-session', '--yes']).errors).toEqual([]);
    expect(parseGoodVibesCli(['profiles', 'templates', 'export', 't1', 'out.json', '--include-vibe', '--yes']).errors).toEqual([]);
    expect(parseGoodVibesCli(['skills', 'create', '--name', 'n', '--description', 'd', '--procedure', 'p', '--enabled']).errors).toEqual([]);
    expect(parseGoodVibesCli(['delegate', '--review', 'fix', 'build']).errors).toEqual([]);
    expect(parseGoodVibesCli(['knowledge', 'status', '--homegraph']).errors).toEqual([]);
  });

  test('R10: browser --arg arity/parsing, compat/delegate narrow options, knowledge boolean flags, and -- subcommand refusal', async () => {
    // 1. Browser catalog arity & parseBrowserRest (--arg k=v, --arg=k=v, no positional corruption, -- boundary).
    expect(parseGoodVibesCli(['browser', 'click', '--arg']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['browser', 'read', '--arg', 'selector=main', 'https://example.com']).errors).toEqual([]);
    expect(parseBrowserRest(['--arg', 'selector=main', '--arg=limit=5', '--visible', 'https://example.com'], ['--literal'])).toEqual({
      rawArgs: { selector: 'main', limit: 5 },
      positional: ['https://example.com', '--literal'],
      invalidArgs: [],
    });
    const browserLeading = await handleBrowserCommand(createRuntime(['browser', '--', 'status'], 'browser-leading-dd'));
    expect(browserLeading.exitCode).toBe(2);
    const browserReadNoUrl = await handleBrowserCommand(createRuntime(['browser', 'read', '--arg', 'selector=main'], 'browser-read-no-url'));
    expect(browserReadNoUrl.exitCode).toBe(2);
    expect(browserReadNoUrl.output).toContain('browser read needs a URL');

    // 2. compat takes no command options (global --json still allowed); delegate takes only --review / --wrfc.
    expect(parseGoodVibesCli(['compat', '--yes']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['compat', '--limit', '5']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['compat', '--json']).errors).toEqual([]);
    expect(parseGoodVibesCli(['delegate', '--limit', '5', 'fix']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['delegate', '--yes', 'fix']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['delegate', '--review', '--wrfc', 'fix']).errors).toEqual([]);

    // 3. knowledge import-urls --allow-private-hosts <path> does not swallow <path> as a flag value.
    const kbImport = await handleAgentKnowledgeCommand(
      createRuntime(['knowledge', 'import-urls', '--allow-private-hosts', 'missing-urls.txt', '--yes', '--json'], 'kb-bool-flag'),
    );
    expect(kbImport.exitCode).toBe(1);
    expect(JSON.parse(kbImport.output)).toMatchObject({ ok: false, kind: 'file_unreadable' });
    expect(kbImport.output).toContain('missing-urls.txt');

    // 4. Remaining CLI routers refuse leading `--` subcommand and doctor ignores `-- --strict`.
    expect((await handleRelayCommand(createRuntime(['relay', '--', 'pair'], 'relay-leading-dd'))).exitCode).toBe(2);
    const origLog = console.log;
    const logs: string[] = [];
    console.log = (line: unknown) => { logs.push(String(line)); };
    try {
      expect((await handleGoodVibesCliCommand(createRuntime(['remote', '--', 'discover'], 'remote-leading-dd'))).exitCode).toBe(2);
      logs.length = 0;
      const tasksRes = await handleGoodVibesCliCommand(createRuntime(['tasks', '--json', '--', 'submit'], 'tasks-leading-dd'));
      expect(tasksRes.exitCode).toBe(2);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, kind: 'usage' });
      expect((await handleGoodVibesCliCommand(createRuntime(['onboarding', '--', 'status'], 'onboarding-leading-dd'))).exitCode).toBe(2);
    } finally {
      console.log = origLog;
    }
    expect(optionArgsOf(parseGoodVibesCli(['doctor', '--', '--strict'])).includes('--strict')).toBe(false);
    expect(optionArgsOf(parseGoodVibesCli(['doctor', '--strict'])).includes('--strict')).toBe(true);
  });

  test('R11: browser help/options/rawArgs, profiles templates --working-dir, option-before-subcommand routing, and knowledge dead flags', async () => {
    // 1. Finding 2: browser <action> --help prints USAGE without executing, options before <action> work, and navigate/read preserve rawArgs & --arg url=...
    const helpStatus = await handleBrowserCommand(createRuntime(['browser', 'status', '--help'], 'browser-status-help'));
    expect(helpStatus.exitCode).toBe(0);
    expect(helpStatus.output).toContain('Usage: goodvibes-agent browser');
    const helpProvision = await handleBrowserCommand(createRuntime(['browser', 'provision', '-h'], 'browser-provision-h'));
    expect(helpProvision.exitCode).toBe(0);
    expect(helpProvision.output).toContain('Usage: goodvibes-agent browser');

    expect(resolveBrowserCommandPlan(['--visible', 'open', 'https://example.com'], [])).toEqual({
      kind: 'execute',
      action: 'open',
      args: { action: 'navigate', url: 'https://example.com', headless: false },
    });
    expect(resolveBrowserCommandPlan(['--repair', 'provision'], [])).toEqual({
      kind: 'execute',
      action: 'provision',
      args: { action: 'provision', repair: true },
    });
    expect(resolveBrowserCommandPlan(['navigate', '--arg', 'url=https://example.com', '--arg', 'timeoutMs=5000'], [])).toEqual({
      kind: 'execute',
      action: 'navigate',
      args: { action: 'navigate', url: 'https://example.com', timeoutMs: 5000, headless: true },
    });
    expect(resolveBrowserCommandPlan(['read', '--arg', 'url=https://example.com', '--arg', 'selector=main'], [])).toEqual({
      kind: 'execute',
      action: 'read',
      readNavigateArgs: { action: 'navigate', url: 'https://example.com', selector: 'main', headless: true },
      args: { action: 'read_text', url: 'https://example.com', selector: 'main' },
    });
    expect(resolveBrowserCommandPlan(['--visible'], ['status'])).toMatchObject({ kind: 'output', result: { exitCode: 2 } });

    // 2. Finding 3 & 4: profiles templates export/import resolve relative paths against workingDirectory and accept options before subcommand.
    const exportRuntime = createRuntime(['profiles', '--yes', 'templates', 'export', 'research', 'exported-starter.json', '--json'], 'profiles-tpl-cwd');
    const exportRes = await handleProfilesCommand(exportRuntime);
    expect(exportRes.exitCode).toBe(0);
    const expectedPath = join(exportRuntime.workingDirectory, 'exported-starter.json');
    expect(existsSync(expectedPath)).toBe(true);
    expect(JSON.parse(exportRes.output)).toMatchObject({ ok: true, data: { path: expectedPath } });

    const exportedPayload = JSON.parse(readFileSync(expectedPath, 'utf-8')) as { version: number; template: Record<string, unknown> };
    exportedPayload.template['id'] = 'custom-r11';
    writeFileSync(expectedPath, `${JSON.stringify(exportedPayload, null, 2)}\n`, 'utf-8');

    const importRes = await handleProfilesCommand({
      ...exportRuntime,
      cli: parseGoodVibesCli(['profiles', '--yes', 'templates', 'import', 'exported-starter.json', '--json']),
    });
    expect(importRes.exitCode).toBe(0);
    expect(JSON.parse(importRes.output)).toMatchObject({ ok: true, data: { path: expectedPath, template: { id: 'custom-r11' } } });

    // 3. Finding 4: options before subcommand route cleanly across setup/onboarding, knowledge, plugin, workspaces, import.
    const origLog = console.log;
    const origErr = console.error;
    const logs: string[] = [];
    const errs: string[] = [];
    console.log = (line: unknown) => { logs.push(String(line)); };
    console.error = (line: unknown) => { errs.push(String(line)); };
    try {
      // onboarding/setup: stray flag or unrecognized subcommand refuses with exit 2 (never returns handled:false), bare setup returns handled:false.
      expect(await handleGoodVibesCliCommand(createRuntime(['setup', '--with-code'], 'setup-stray-flag'))).toEqual({ handled: true, exitCode: 2 });
      expect(await handleGoodVibesCliCommand(createRuntime(['setup', 'bogus'], 'setup-bogus'))).toEqual({ handled: true, exitCode: 2 });
      expect(await handleGoodVibesCliCommand(createRuntime(['setup'], 'setup-bare'))).toEqual({ handled: false, exitCode: 0 });
      errs.length = 0;
      const pairBeforeRes = await handleGoodVibesCliCommand(createRuntime(['setup', '--with-code', 'pair'], 'setup-flag-before-pair'));
      expect(pairBeforeRes).toEqual({ handled: true, exitCode: 2 });
      expect(errs.join('\n')).toContain('Pairing with a code is typed in a terminal');

      // plugin: --yes before install, --ref before git spec, and --sha256 before bundles.
      logs.length = 0;
      const plugYesRes = await handleGoodVibesCliCommand(createRuntime(['plugin', '--yes', 'install', 'not-a-git-spec', '--json'], 'agent-plug-yes'));
      expect(plugYesRes.exitCode).toBe(2);
      expect(logs.at(-1)).not.toContain('Usage: goodvibes-agent plugin install');

      logs.length = 0;
      const plugRefRes = await handleGoodVibesCliCommand(createRuntime(['plugin', 'install', '--ref', 'main', 'git:invalid-url', '--json'], 'agent-plug-ref'));
      expect(plugRefRes.exitCode).toBe(2);
      expect(logs.at(-1)).toContain('git:invalid-url');
      expect(logs.at(-1)).not.toContain('"main"');

      logs.length = 0;
      const plugBundlesRes = await handleGoodVibesCliCommand(
        createRuntime(['plugin', '--sha256', 'a'.repeat(64), 'bundles', 'install', 'missing-bundle.json', '--json'], 'agent-plug-bundles'),
      );
      expect(plugBundlesRes.exitCode).toBe(1);
      expect(logs.at(-1)).toContain('missing-bundle.json');
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    // knowledge: disallowed scope flag checked before subcommand dispatch; --yes before subcommand works.
    const kbScope = await handleAgentKnowledgeCommand(createRuntime(['knowledge', '--space', 'default', 'status', '--json'], 'kb-scope-before'));
    expect(kbScope.exitCode).toBe(2);
    expect(JSON.parse(kbScope.output)).toMatchObject({ ok: false, kind: 'agent_knowledge_scope_rejected' });

    const kbYesBefore = await handleAgentKnowledgeCommand(createRuntime(['knowledge', '--yes', 'import-urls', 'missing-urls.txt', '--json'], 'kb-yes-before'));
    expect(kbYesBefore.exitCode).toBe(1);
    expect(JSON.parse(kbYesBefore.output)).toMatchObject({ ok: false, kind: 'file_unreadable' });

    // workspaces: --yes and --label before register.
    const wsProjectDir = mkdtempSync(join(tmpdir(), 'gv-agent-ws-r11-'));
    try {
      const wsBefore = await handleWorkspacesCommand(
        createRuntime(['workspaces', '--yes', '--label', 'Work', 'register', wsProjectDir, '--json'], 'ws-opts-before'),
      );
      expect(wsBefore.exitCode).toBe(0);
      expect(JSON.parse(wsBefore.output)).toMatchObject({ ok: true, record: { label: 'Work' } });
    } finally {
      rmSync(wsProjectDir, { recursive: true, force: true });
    }

    // import: --apply before openclaw.
    const impBefore = await handleImportCommand(createRuntime(['import', '--apply', 'openclaw', 'missing-openclaw', '--json'], 'import-opts-before'));
    expect(impBefore.exitCode).toBe(1);
    expect(JSON.parse(impBefore.output)).toMatchObject({ ok: false, kind: 'openclaw_workspace_missing' });

    // 4. Finding 5: dead --review and --wrfc removed from KNOWLEDGE_OPTIONS (knowledge/ask/search refuse them; delegate keeps them).
    expect(parseGoodVibesCli(['knowledge', 'status', '--review']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['knowledge', 'status', '--wrfc']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['ask', '--review', 'hello']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['search', '--wrfc', 'hello']).errors.length).toBeGreaterThan(0);
    expect(parseGoodVibesCli(['delegate', '--review', '--wrfc', 'fix']).errors).toEqual([]);
  });

  test('R12: --ssh onboarding guard, options-before-subcommand across skills/memory/ci/principals/owner-profile/channel-profiles/fleet, profiles templates unknown subcommand, and browser provision rawArgs', async () => {
    // 1. Finding 4: --ssh only allowed for bare `onboarding` (not `onboarding --with-code pair` or `onboarding status`).
    expect(parseGoodVibesCli(['--ssh', 'user@example.com', 'onboarding']).errors).toEqual([]);
    expect(parseGoodVibesCli(['--ssh', 'user@example.com', 'onboarding', '--with-code', 'pair']).errors.join('\n')).toContain('--ssh is only supported in interactive sessions');
    expect(parseGoodVibesCli(['--ssh', 'user@example.com', 'onboarding', 'status']).errors.join('\n')).toContain('--ssh is only supported in interactive sessions');

    // 2. Finding 5: options-before-subcommand across skills, skill-bundle, memory, ci, principals, owner-profile, channel-profiles, fleet.
    const skillCreate = await handleSkillsCommand(
      createRuntime(['skills', '--enabled', '--name', 'Demo', '--description', 'Desc', '--procedure', 'Do it', 'create', '--json'], 'r12-skills-before'),
    );
    expect(skillCreate.exitCode).toBe(0);
    const createdSkillId = (JSON.parse(skillCreate.output) as { data: { id: string } }).data.id;
    expect(createdSkillId).toBeTruthy();

    const bundleCreate = await handleSkillsCommand({
      ...createRuntime(['skills', '--enabled', 'bundle', '--name', 'B1', '--description', 'Bundle', '--skills', createdSkillId, 'create', '--json'], 'r12-bundle-before'),
      homeDirectory: (JSON.parse(skillCreate.output) as { data: { path?: string } }).data.path ? createRuntime(['skills'], 'r12-bundle-noop').homeDirectory : createRuntime(['skills'], 'r12-bundle-noop2').homeDirectory,
    });
    // Missing skill id in fresh home returns exit 1 (not exit 2 usage!), proving bundle create parsed all flags before subcommand.
    expect(bundleCreate.exitCode).toBe(1);
    expect(bundleCreate.output).not.toContain('Usage: goodvibes-agent skills bundle');

    const skillLeadingDash = await handleSkillsCommand(createRuntime(['skills', '--', 'list'], 'r12-skills-dd'));
    expect(skillLeadingDash.exitCode).toBe(2);

    const memAdd = await handleMemoryCommand(
      createRuntime(['memory', '--scope', 'project', 'add', 'fact', 'Options before subcommand work', '--json'], 'r12-mem-before'),
    );
    expect(memAdd.exitCode).toBe(0);
    expect(JSON.parse(memAdd.output)).toMatchObject({ ok: true, data: { scope: 'project', cls: 'fact' } });
    expect((await handleMemoryCommand(createRuntime(['memory', '--', 'list'], 'r12-mem-dd'))).exitCode).toBe(2);
    expect((await handleMemoryCommand(createRuntime(['memory', 'vector', '--', 'rebuild'], 'r12-mem-vec-dd'))).exitCode).toBe(2);

    // Operator-backed commands: options before subcommand route to the right subcommand (hitting missing-positional usage for that subcommand, or confirmation refusal, not top-level usage).
    const ciWatchCreate = await handleCiCommand(createRuntime(['ci', '--yes', 'watches', '--trigger-fix-session', 'create'], 'r12-ci-before'));
    expect(ciWatchCreate.exitCode).toBe(2);
    expect(ciWatchCreate.output).toContain('ci watches create');

    const principalsDelete = await handlePrincipalsCommand(createRuntime(['principals', '--yes', 'delete'], 'r12-principals-before'));
    expect(principalsDelete.exitCode).toBe(2);
    expect(principalsDelete.output).toContain('principals delete');

    const ownerCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const ownerForget = await handleOwnerProfileCommand(
      createRuntime(['owner-profile', '--yes', 'forget', 'identity.name', '--json'], 'r12-owner-before'),
      {
        invoke: async (method, body) => {
          ownerCalls.push({ method, body });
          return { ok: true, route: 'in-process', data: { ok: true, changes: [], disclosure: 'Deleted identity.name' } };
        },
      },
    );
    expect(ownerForget.exitCode).toBe(0);
    expect(ownerCalls).toEqual([{ method: 'profile.forget', body: { fieldId: 'identity.name', authority: 'owner-direct' } }]);

    const channelGet = await handleChannelProfilesCommand(createRuntime(['channel-profiles', '--channel-id', 'C1', 'get'], 'r12-chprof-before'));
    expect(channelGet.exitCode).toBe(2);
    expect(channelGet.output).toContain('channel-profiles get');

    const fleetPick = await handleFleetCommand(createRuntime(['fleet', '--yes', 'attempts', 'pick'], 'r12-fleet-before'));
    expect(fleetPick.exitCode).toBe(2);
    expect(fleetPick.output).toContain('fleet attempts pick');

    // Leading `--` refuses with exit 2 across all of them.
    expect((await handleCiCommand(createRuntime(['ci', '--', 'watches'], 'r12-ci-dd'))).exitCode).toBe(2);
    expect((await handlePrincipalsCommand(createRuntime(['principals', '--', 'list'], 'r12-principals-dd'))).exitCode).toBe(2);
    expect((await handleOwnerProfileCommand(createRuntime(['owner-profile', '--', 'read'], 'r12-owner-dd'))).exitCode).toBe(2);
    expect((await handleChannelProfilesCommand(createRuntime(['channel-profiles', '--', 'list'], 'r12-chprof-dd'))).exitCode).toBe(2);
    expect((await handleFleetCommand(createRuntime(['fleet', '--', 'attempts'], 'r12-fleet-dd'))).exitCode).toBe(2);

    // 3. Finding 6: profiles templates rejects unknown subcommands with exit 2 (while bare / list / ls still exit 0).
    expect((await handleProfilesCommand(createRuntime(['profiles', 'templates', 'bogus'], 'r12-prof-tpl-bogus'))).exitCode).toBe(2);
    expect((await handleProfilesCommand(createRuntime(['profiles', 'templates'], 'r12-prof-tpl-bare'))).exitCode).toBe(0);
    expect((await handleProfilesCommand(createRuntime(['profiles', 'templates', 'list'], 'r12-prof-tpl-list'))).exitCode).toBe(0);

    // 4. Finding 7: browser provision spreads ...rawArgs while keeping action='provision' and --repair precedence.
    expect(resolveBrowserCommandPlan(['provision', '--arg', 'timeoutMs=60000', '--arg', 'action=evil', '--repair'], [])).toEqual({
      kind: 'execute',
      action: 'provision',
      args: { timeoutMs: 60000, action: 'provision', repair: true },
    });
  });

  test('R13: Agent remote, doctor, status, compat, and auth refuse unknown subcommands and trailing/literal args with exit 2', async () => {
    // 1. status & doctor routing + runStatusCommand defensive refusal.
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['status']))).toEqual({ kind: 'run' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['status', '--json']))).toEqual({ kind: 'run' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['status', 'bogus']))).toMatchObject({ kind: 'usage' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['status', '--', 'bogus']))).toMatchObject({ kind: 'usage' });

    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['doctor']))).toEqual({ kind: 'run' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['doctor', '--strict']))).toEqual({ kind: 'run' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['doctor', '--strict', '--json']))).toEqual({ kind: 'run' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['doctor', 'bogus']))).toMatchObject({ kind: 'usage' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['doctor', '--strict', 'extra']))).toMatchObject({ kind: 'usage' });
    expect(resolveStatusOrDoctorCliRoute(parseGoodVibesCli(['doctor', '--', '--strict']))).toMatchObject({ kind: 'usage' });

    const origErr = console.error;
    const origLog = console.log;
    console.error = () => {};
    console.log = () => {};
    try {
      expect(await runStatusCommand(createRuntime(['status', 'bogus'], 'r13-status-bogus'))).toBe(2);
      expect(await runStatusCommand(createRuntime(['doctor', 'bogus'], 'r13-doctor-bogus'))).toBe(2);
      expect(await runStatusCommand(createRuntime(['doctor', '--', '--strict'], 'r13-doctor-dd-strict'))).toBe(2);

      // 2. remote requires exact single `discover` with no trailing or literal args.
      expect((await handleGoodVibesCliCommand(createRuntime(['remote', 'discover', 'extra'], 'r13-remote-extra'))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createRuntime(['remote', 'discover', '--', 'extra'], 'r13-remote-dd'))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createRuntime(['remote', 'bogus'], 'r13-remote-bogus'))).exitCode).toBe(2);

      // 3. auth refuses trailing/literal args on valid subcommands while preserving unsupported_in_agent for blocked admin verbs.
      expect((await handleGoodVibesCliCommand(createRuntime(['auth', 'status', 'extra'], 'r13-auth-extra'))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createRuntime(['auth', 'users', '--', 'extra'], 'r13-auth-dd'))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createRuntime(['auth', 'bogus'], 'r13-auth-bogus'))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createRuntime(['auth', 'status'], 'r13-auth-ok'))).exitCode).toBe(0);
      expect((await handleGoodVibesCliCommand(createRuntime(['auth', 'add-user', 'alice'], 'r13-auth-blocked'))).exitCode).toBe(2);
    } finally {
      console.error = origErr;
      console.log = origLog;
    }

    // 4. compat refuses extra positional or literal args with exit 2.
    expect((await handleCompatCommand(createRuntime(['compat', 'bogus'], 'r13-compat-bogus'))).exitCode).toBe(2);
    expect((await handleCompatCommand(createRuntime(['compat', '--', 'bogus'], 'r13-compat-dd'))).exitCode).toBe(2);
  });

  test('R14: Agent pair and relay status|codes|revoke refuse unexpected positional, literal, and flag args with exit 2', async () => {
    // 1. Finding 4: pair refuses unexpected positional, literal, duplicate, or empty --name args before any daemon call.
    for (const badArgv of [
      ['pair', 'extra'],
      ['pair', '--', 'extra'],
      ['pair', '--', '--name', 'phone'],
      ['pair', '--name', 'a', '--name', 'b'],
      ['pair', '--name', ''],
      ['pair', '--name='],
      ['pair', '--name', 'phone', 'extra'],
    ]) {
      const res = await renderPairing(createRuntime(['--json', ...badArgv], 'r14-pair-bad'));
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    // 2. Finding 5c: relay status, codes, and revoke enforce fixed arity with exit 2 usage.
    for (const badRelay of [
      ['relay', 'status', 'extra'],
      ['relay', 'status', '--', 'extra'],
      ['relay', 'codes', 'extra'],
      ['relay', 'codes', '--', 'extra'],
      ['relay', 'revoke'],
      ['relay', 'revoke', 'code-1', 'extra'],
      ['relay', 'revoke', 'code-1', '--', 'extra'],
    ]) {
      const res = await handleRelayCommand(createRuntime(badRelay, 'r14-relay-bad'));
      expect(res.exitCode).toBe(2);
    }
  });

  test('R15: Agent plugin strict flags/--ref wiring and pair --host/--port target origin routing', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'gv-agent-r15-'));
    const repoDir = join(repoRoot, 'plugin-repo');
    mkdirSync(repoDir, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    writeFileSync(join(repoDir, 'manifest.json'), JSON.stringify({ name: 'agent-r15-plug', version: '1.0.0', description: 'main', main: 'index.js' }, null, 2));
    writeFileSync(join(repoDir, 'index.js'), 'export function init() {}\n');
    expect(Bun.spawnSync(['git', '-C', repoDir, 'init', '-q'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'add', '.'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'commit', '-q', '-m', 'v1'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'checkout', '-q', '-b', 'feat-r15'], { env: gitEnv }).exitCode).toBe(0);
    writeFileSync(join(repoDir, 'manifest.json'), JSON.stringify({ name: 'agent-r15-plug', version: '2.0.0', description: 'branch', main: 'index.js' }, null, 2));
    expect(Bun.spawnSync(['git', '-C', repoDir, 'add', '.'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'commit', '-q', '-m', 'v2'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'checkout', '-q', '-'], { env: gitEnv }).exitCode).toBe(0);

    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey = process.env.GIT_CONFIG_KEY_0;
    const prevVal = process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = `url.${repoDir}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = 'https://agent-plugin-r15.invalid/demo.git';

    const origLog = console.log;
    const logs: string[] = [];
    console.log = (line: unknown) => { logs.push(String(line)); };
    try {
      // 1. Finding 2: Agent plugin install wires --ref, refuses --sha256, conflicts, duplicates, and excess positionals.
      logs.length = 0;
      const refPreview = await handleGoodVibesCliCommand(
        createRuntime(['plugin', 'install', 'git:https://agent-plugin-r15.invalid/demo.git', '--ref', 'feat-r15', '--json'], 'r15-plug-ref'),
      );
      expect(refPreview.exitCode).toBe(2);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ status: 'confirmation_required', version: '2.0.0', ref: 'feat-r15' });

      logs.length = 0;
      const conflictRef = await handleGoodVibesCliCommand(
        createRuntime(['plugin', 'install', 'git:https://agent-plugin-r15.invalid/demo.git@v1', '--ref', 'feat-r15', '--json'], 'r15-plug-conflict'),
      );
      expect(conflictRef.exitCode).toBe(2);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, code: 'conflicting_ref' });

      logs.length = 0;
      const sha256Refused = await handleGoodVibesCliCommand(
        createRuntime(['plugin', 'install', 'git:https://agent-plugin-r15.invalid/demo.git', '--sha256', 'a'.repeat(64), '--json'], 'r15-plug-sha256'),
      );
      expect(sha256Refused.exitCode).toBe(2);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, code: 'usage' });
      expect(logs.at(-1)).toContain('plugin bundles install');

      for (const badPlugin of [
        ['plugin', 'install', 'git:https://agent-plugin-r15.invalid/demo.git', 'extra', '--json'],
        ['plugin', 'install', '--ref', 'a', '--ref', 'b', 'git:https://agent-plugin-r15.invalid/demo.git', '--json'],
        ['plugin', 'bundles', 'list', '--yes', '--json'],
        ['plugin', 'bundles', 'list', 'extra', '--json'],
        ['plugin', 'bundles', 'browse', 'a.json', 'b.json', '--json'],
      ]) {
        logs.length = 0;
        const res = await handleGoodVibesCliCommand(createRuntime(badPlugin, 'r15-plug-bad'));
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, code: 'usage' });
      }

      // 2. Finding 3: Agent pair --host/--port routes to daemon.connectedHost.url (never controlPlane.*) and refuses schemeless remote hosts.
      const rt = createRuntime(['pair', '--host', 'https://remote.box', '--port', '8420'], 'r15-pair-target');
      const initialBindPort = rt.configManager.get('controlPlane.port');
      expect(applyRuntimeCommandEndpointFlagOverrides(rt.configManager, 'pair', rt.cli.flags)).toEqual([]);
      expect(rt.configManager.get('daemon.connectedHost.url')).toBe('https://remote.box:8420');
      expect(rt.configManager.get('controlPlane.port')).toBe(initialBindPort);

      logs.length = 0;
      const badPair = await handleGoodVibesCliCommand(createRuntime(['pair', '--host', '10.0.0.7', '--json'], 'r15-pair-schemeless'));
      expect(badPair.exitCode).toBe(2);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, kind: 'usage' });
      expect(logs.at(-1)).toContain('https://10.0.0.7:3421');
    } finally {
      if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = prevCount;
      if (prevKey === undefined) delete process.env.GIT_CONFIG_KEY_0; else process.env.GIT_CONFIG_KEY_0 = prevKey;
      if (prevVal === undefined) delete process.env.GIT_CONFIG_VALUE_0; else process.env.GIT_CONFIG_VALUE_0 = prevVal;
      console.log = origLog;
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('R17 C-3 & C-6: schemeless remote --runtime-url refusal, JSON error paths across browser/knowledge/delegate/setup, and import ok/arity', async () => {
    // 1. C-3: applyRuntimeUrlOverride refuses schemeless remote hosts while keeping local & explicit-scheme hosts working.
    const rtUrl = createRuntime(['status'], 'r17-runtime-url');
    for (const badRemote of ['remote.example.com', '10.0.0.5:44100', '[2001:db8::1]:3421']) {
      const errs = applyRuntimeUrlOverride(rtUrl.configManager, badRemote, '--runtime-url');
      expect(errs).toHaveLength(1);
      expect(errs[0]).toContain('https://');
      expect(errs[0]).toContain('http://');
    }
    expect(rtUrl.configManager.get('daemon.connectedHost.url')).toBe('');

    // Controls: schemeless local hosts and explicit-scheme remote hosts succeed.
    expect(applyRuntimeUrlOverride(rtUrl.configManager, '127.0.0.1:44100', '--runtime-url')).toEqual([]);
    expect(rtUrl.configManager.get('daemon.connectedHost.url')).toBe('http://127.0.0.1:44100');
    expect(applyRuntimeUrlOverride(rtUrl.configManager, '[::1]:44101', '--runtime-url')).toEqual([]);
    expect(rtUrl.configManager.get('daemon.connectedHost.url')).toBe('http://[::1]:44101');
    expect(applyRuntimeUrlOverride(rtUrl.configManager, 'https://remote.example.com:44100', '--runtime-url')).toEqual([]);
    expect(rtUrl.configManager.get('daemon.connectedHost.url')).toBe('https://remote.example.com:44100');

    // 2. C-6: browser, knowledge/ask/search, delegate emit valid JSON on usage errors under --json.
    for (const badBrowser of [
      ['browser', '--json', '--', 'status'],
      ['browser', 'open', '--json'],
      ['browser', 'read', '--json'],
    ]) {
      const res = await handleBrowserCommand(createRuntime(badBrowser, 'r17-browser-json'));
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    for (const badKnowledge of [
      ['knowledge', '--json', '--', 'status'],
      ['knowledge', 'ask', '--json'],
      ['knowledge', 'ask', 'hello', '--mode', 'bogus', '--json'],
      ['knowledge', 'search', '--json'],
      ['knowledge', 'get', '--json'],
      ['knowledge', 'bogus', '--json'],
    ]) {
      const res = await handleAgentKnowledgeCommand(createRuntime(badKnowledge, 'r17-kb-json'));
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    const delUsage = await handleDelegateCommand(createRuntime(['delegate', '--json'], 'r17-del-json'));
    expect(delUsage.exitCode).toBe(2);
    expect(JSON.parse(delUsage.output)).toMatchObject({ ok: false, kind: 'usage' });

    // 3. C-6: setup pair / unpair emit JSON errors under --json.
    const written: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    try {
      written.length = 0;
      const unpairCode = await runSetupUnpairCommand(createRuntime(['setup', 'unpair', 'extra', '--json'], 'r17-unpair-json'));
      expect(unpairCode).toBe(2);
      expect(JSON.parse(written.join(''))).toMatchObject({ ok: false, kind: 'usage' });

      written.length = 0;
      const pairUsageCode = await runSetupPairingCommand(createRuntime(['setup', 'pair', '--json'], 'r17-pair-usage-json'));
      expect(pairUsageCode).toBe(2);
      expect(JSON.parse(written.join(''))).toMatchObject({ ok: false, kind: 'usage' });

      written.length = 0;
      const pairNonTtyCode = await runSetupPairingCommand(
        createRuntime(['setup', 'pair', '--with-code', '--json'], 'r17-pair-nontty-json'),
        { interactive: false, write: (line) => { written.push(line); }, question: async () => '' },
      );
      expect(pairNonTtyCode).toBe(2);
      expect(JSON.parse(written.join(''))).toMatchObject({ ok: false, kind: 'usage' });
    } finally {
      process.stdout.write = origStdoutWrite;
    }

    // 4. C-6: import rejects extra positionals (exit 2) and emits ok: false when apply exits 1 due to skipped items.
    for (const badImport of [
      ['import', 'openclaw', 'dirA', 'dirB', '--json'],
      ['import', 'openclaw', 'dirA', '--json', '--', 'dirB'],
    ]) {
      const res = await handleImportCommand(createRuntime(badImport, 'r17-import-arity'));
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'invalid_import_command' });
    }

    // Create an OpenClaw workspace with a persona; clean apply emits ok: true & exitCode: 0.
    const importRt = createRuntime(['import', 'openclaw', 'ws', '--apply', '--json'], 'r17-import-partial');
    const wsDir = join(importRt.workingDirectory, 'ws');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'CLAUDE.md'), '---\nname: shared-persona\ndescription: Primary\n---\nHelpful assistant.\n', 'utf8');
    const firstApply = await handleImportCommand(importRt);
    expect(firstApply.exitCode).toBe(0);
    expect(JSON.parse(firstApply.output)).toMatchObject({ ok: true, data: { itemsSkipped: 0 } });

    // Second workspace with the same persona name at a different path collides on create -> skipped=1 -> ok:false & exitCode:1.
    const wsDir2 = join(importRt.workingDirectory, 'ws2');
    mkdirSync(wsDir2, { recursive: true });
    writeFileSync(join(wsDir2, 'CLAUDE.md'), '---\nname: shared-persona\ndescription: Secondary\n---\nSecond assistant.\n', 'utf8');
    const partialApply = await handleImportCommand({
      ...importRt,
      cli: parseGoodVibesCli(['import', 'openclaw', 'ws2', '--apply', '--json']),
    });
    expect(partialApply.exitCode).toBe(1);
    expect(JSON.parse(partialApply.output)).toMatchObject({ ok: false, kind: 'agent.import.openclaw.apply', data: { itemsSkipped: 1 } });
  });

  test('R18 C-3, C-4 & tar-archive cap: Agent catch-all --json, knowledge --kind/arity validation, and gunzipSync maxOutputLength', async () => {
    // 1. C-3: Agent management catch-all emits structured command_failed JSON on stdout under --json.
    const origLog = console.log;
    const logs: string[] = [];
    console.log = (line: unknown) => { logs.push(String(line)); };
    try {
      const baseRt = createRuntime(['auth', '--json'], 'r18-agent-catch-json');
      const throwingRt = {
        ...baseRt,
        configManager: new Proxy(baseRt.configManager, {
          get(target, prop, receiver) {
            if (prop === 'get') return () => { throw new Error('agent config boom'); };
            return Reflect.get(target, prop, receiver);
          },
        }),
      };
      const catchRes = await handleGoodVibesCliCommand(throwingRt);
      expect(catchRes).toEqual({ handled: true, exitCode: 1 });
      expect(JSON.parse(logs.at(-1)!)).toEqual({
        ok: false,
        kind: 'command_failed',
        error: 'agent config boom',
      });
    } finally {
      console.log = origLog;
    }

    // 2. C-4: knowledge list rejects unknown --kind values and zero-arg subcommands reject trailing positionals with exit 2.
    for (const badKb of [
      ['knowledge', 'list', '--kind', 'bogus', '--json'],
      ['knowledge', 'list', '--kind=', '--json'],
      ['knowledge', 'status', 'extra', '--json'],
      ['knowledge', 'status', '--json', '--', 'extra'],
      ['knowledge', 'list', 'extra', '--json'],
      ['knowledge', 'sources', 'extra', '--json'],
      ['knowledge', 'nodes', 'extra', '--json'],
      ['knowledge', 'issues', 'extra', '--json'],
      ['knowledge', 'reindex', 'extra', '--yes', '--json'],
    ]) {
      const res = await handleAgentKnowledgeCommand(createRuntime(badKb, 'r18-kb-c4'));
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }
    const invalidKind = await handleAgentKnowledgeCommand(createRuntime(['knowledge', 'list', '--kind', 'bogus', '--json'], 'r18-kb-kind'));
    expect(JSON.parse(invalidKind.output).error).toContain('Unknown --kind bogus');

    // Control: valid `--kind nodes` passes validation and queries the nodes endpoint cleanly.
    const requestedPaths: string[] = [];
    const kbServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        requestedPaths.push(url.pathname);
        return Response.json({ nodes: [] });
      },
    });
    try {
      const validRt = createRuntime(['knowledge', 'list', '--kind', 'nodes', '--json'], 'r18-kb-nodes');
      applyRuntimeUrlOverride(validRt.configManager, `http://127.0.0.1:${kbServer.port}`);
      const tokPath = connectedHostOperatorTokenPath(validRt.homeDirectory);
      mkdirSync(dirname(tokPath), { recursive: true });
      writeFileSync(tokPath, JSON.stringify({ token: 'test-agent-token' }), 'utf8');
      const validRes = await handleAgentKnowledgeCommand(validRt);
      expect(validRes.exitCode).toBe(0);
      expect(requestedPaths).toContain('/api/goodvibes-agent/knowledge/nodes');
    } finally {
      kbServer.stop(true);
    }

    // 3. Perfection Fix #2: tar-archive caps gunzipSync output to fail closed on gzip bombs while extracting valid archives.
    const makeTarGz = (entryName: string, content: Buffer): Buffer => {
      const header = Buffer.alloc(512, 0);
      header.write(entryName, 0, 'utf8');
      header.write('0000644\0', 100, 'utf8');
      header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'utf8');
      header[156] = 0x30; // regular file '0'
      header.write('ustar\0', 257, 'utf8');
      const paddedLen = Math.ceil(content.length / 512) * 512;
      const body = Buffer.alloc(paddedLen, 0);
      content.copy(body);
      const trailer = Buffer.alloc(1024, 0);
      return gzipSync(Buffer.concat([header, body, trailer]));
    };

    const goodArchive = makeTarGz('package/hello.txt', Buffer.from('hello world', 'utf8'));
    expect(extractTarGzEntry(goodArchive, 'package/hello.txt')?.toString('utf8')).toBe('hello world');

    const extractDest = makeProjectTempDir('r18-tar-extract');
    const extracted = extractTarGzTree(goodArchive, extractDest, { stripComponents: 1 });
    expect(extracted.files).toBe(1);
    expect(readFileSync(join(extractDest, 'hello.txt'), 'utf8')).toBe('hello world');

    // Gzip bomb (256 KiB payload compressed to a few hundred bytes) fails closed when exceeding maxOutputLength.
    const bombArchive = makeTarGz('package/bomb.bin', Buffer.alloc(256 * 1024, 0x41));
    expect(() => [...readTarGzEntries(bombArchive, { maxOutputLength: 4096 })]).toThrow();
    expect(() => extractTarGzEntry(bombArchive, 'package/bomb.bin', { maxOutputLength: 4096 })).toThrow();
    expect(() => extractTarGzTree(bombArchive, makeProjectTempDir('r18-tar-bomb'), { maxOutputLength: 4096 })).toThrow();
    expect(() => [...readTarGzEntries(goodArchive, { maxOutputLength: 0 })]).toThrow(RangeError);
  });

  test('R19 C-5 & C-7: memory edit enforces assertNoSecretLikeMemoryText and --agent-profile errors emit structured JSON under --json / --output json', async () => {
    // 1. C-5: memory edit refuses secret-like summary, detail, and tags without mutating the record, while allowing safe edits.
    const rt = createRuntime(['memory', 'add', 'fact', 'Initial safe summary', '--json'], 'r19-mem-edit-secret');
    const added = await handleMemoryCommand(rt);
    expect(added.exitCode).toBe(0);
    const id = (JSON.parse(added.output) as { data: { id: string } }).data.id;
    const fakeSecret = ['sk', 'r19testfixture0123456789'].join('-');

    for (const badEdit of [
      ['memory', 'edit', id, '--summary', `Leaked ${fakeSecret}`, '--yes', '--json'],
      ['memory', 'edit', id, '--detail', `Token ${fakeSecret}`, '--yes', '--json'],
      ['memory', 'edit', id, '--tags', `safe,${fakeSecret}`, '--yes', '--json'],
    ]) {
      const res = await handleMemoryCommand({ ...rt, cli: parseGoodVibesCli(badEdit) });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'agent.memory.error' });
      expect(res.output).toContain('cannot store secret-looking values');
    }

    // Stored record remains untouched after rejected secret edits.
    const shownBefore = await handleMemoryCommand({ ...rt, cli: parseGoodVibesCli(['memory', 'show', id, '--json']) });
    expect(shownBefore.exitCode).toBe(0);
    expect(JSON.parse(shownBefore.output)).toMatchObject({ ok: true, data: { record: { summary: 'Initial safe summary' } } });

    // Control: safe edit succeeds.
    const safeEdit = await handleMemoryCommand({
      ...rt,
      cli: parseGoodVibesCli(['memory', 'edit', id, '--summary', 'Updated safe summary', '--yes', '--json']),
    });
    expect(safeEdit.exitCode).toBe(0);
    expect(JSON.parse(safeEdit.output)).toMatchObject({ ok: true, data: { summary: 'Updated safe summary' } });

    // 2. C-7: Agent entrypoint --agent-profile errors emit structured JSON on stdout under --json / --output json.
    const homeDir = makeProjectTempDir('r19-agent-profile-json-home');
    const agentMain = join(import.meta.dir, '..', '..', 'main.ts');
    const spawnAgent = (args: readonly string[]) =>
      Bun.spawnSync([process.execPath, agentMain, ...args], {
        env: { ...process.env, HOME: homeDir, GOODVIBES_HOME: homeDir },
        stdout: 'pipe',
        stderr: 'pipe',
      });

    const invalidUsage = spawnAgent(['--agent-profile', '../bad', 'status', '--json']);
    expect(invalidUsage.exitCode).toBe(2);
    expect(invalidUsage.stderr.toString('utf8')).toBe('');
    expect(JSON.parse(invalidUsage.stdout.toString('utf8'))).toMatchObject({ ok: false, kind: 'usage' });

    const missingStatus = spawnAgent(['--agent-profile', 'nonexistent-profile', 'status', '--json']);
    expect(missingStatus.exitCode).toBe(1);
    expect(missingStatus.stderr.toString('utf8')).toBe('');
    expect(JSON.parse(missingStatus.stdout.toString('utf8'))).toMatchObject({ ok: false, kind: 'profile_not_found' });

    const missingRun = spawnAgent(['--agent-profile', 'nonexistent-profile', 'run', '--output', 'json', 'hello']);
    expect(missingRun.exitCode).toBe(1);
    expect(missingRun.stderr.toString('utf8')).toBe('');
    expect(JSON.parse(missingRun.stdout.toString('utf8'))).toMatchObject({ ok: false, stopReason: 'error' });

    // Control: plain text mode writes the refusal to stderr and leaves stdout empty.
    const missingText = spawnAgent(['--agent-profile', 'nonexistent-profile', 'status']);
    expect(missingText.exitCode).toBe(1);
    expect(missingText.stdout.toString('utf8')).toBe('');
    expect(missingText.stderr.toString('utf8')).toContain('nonexistent-profile');
  });

  test('R20 C2: hidden setup pair code, tar pre-strip/PAX-g guards, completion literal/--json, device name check, Object.hasOwn, URL stripping, and malformed --arg', async () => {
    // 1. C2-2: Agent setup pair hidden code reader never echoes the pairing code to promptOutput.
    const pairIn = new PassThrough();
    const pairOutChunks: string[] = [];
    const pairOut = new PassThrough();
    pairOut.on('data', (chunk: Buffer) => pairOutChunks.push(chunk.toString('utf8')));
    const sampleCode = ['gvp', 'agentpair0123456789a'].join('_');
    const pairPromise = readHiddenPairingCode('Code: ', new AbortController().signal, () => {}, { input: pairIn, promptOutput: pairOut });
    pairIn.end(`${sampleCode}\n`);
    expect(await pairPromise).toBe(sampleCode);
    expect(pairOutChunks.join('')).toBe('Code: \n');
    expect(pairOutChunks.join('')).not.toContain(sampleCode);

    // 2. C2-3: tar-archive validates entry paths BEFORE stripComponents and rejects PAX global 'g' (0x67) path headers.
    const makeTarWithType = (entryName: string, content: Buffer, typeflag = 0x30): Buffer => {
      const header = Buffer.alloc(512, 0);
      header.write(entryName, 0, 100, 'utf8');
      header.write('0000644\0', 100, 8, 'ascii');
      header.write('0000000\0', 108, 8, 'ascii');
      header.write('0000000\0', 116, 8, 'ascii');
      header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
      header.write('00000000000\0', 136, 12, 'ascii');
      header.fill(0x20, 148, 156);
      header[156] = typeflag;
      header.write('ustar\0', 257, 6, 'ascii');
      header.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (const byte of header) sum += byte;
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
      const pad = (512 - (content.length % 512)) % 512;
      return gzipSync(Buffer.concat([header, content, Buffer.alloc(pad, 0), Buffer.alloc(1024, 0)]));
    };
    for (const unsafePath of ['/etc/passwd', '../escape.txt', 'C:/Windows/win.ini', '\\escape.txt']) {
      const unsafeArchive = makeTarWithType(unsafePath, Buffer.from('bad', 'utf8'));
      expect(() => extractTarGzTree(unsafeArchive, makeProjectTempDir('r20-tar-unsafe'), { stripComponents: 1 })).toThrow();
    }
    const paxGlobalArchive = makeTarWithType('PaxHeaders.0/global', Buffer.from('20 path=evil.txt\n', 'utf8'), 0x67);
    expect(() => [...readTarGzEntries(paxGlobalArchive)]).toThrow(/PAX path header/);

    // 3. C2-5: Agent completion preserves literal -* args after `--` and emits JSON on usage refusals under --json.
    expect(metadataCliResult(['completion', 'bash', '--', '--extra'])?.exitCode).toBe(2);
    const badCompletionJson = metadataCliResult(['--json', 'completion', 'badshell']);
    expect(badCompletionJson?.exitCode).toBe(2);
    expect(badCompletionJson?.stderr).toBeUndefined();
    expect(JSON.parse(badCompletionJson?.stdout ?? '')).toMatchObject({ ok: false, kind: 'usage' });

    // 4. C2-9: pairAgentHostWithCode validates device name before dialing the host.
    const pairRt = createRuntime(['setup', 'pair', '--with-code'], 'r20-agent-pair-name');
    let dialed = false;
    const spyFetch = (async () => {
      dialed = true;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    for (const badName of ['', '   ', 'a'.repeat(81), 'bad\x07name', 'bad\u202ename']) {
      const res = await pairAgentHostWithCode(
        { configManager: pairRt.configManager, homeDirectory: pairRt.homeDirectory, fetchImpl: spyFetch },
        sampleCode,
        badName,
      );
      expect(res.status).toBe('blocked');
    }
    expect(dialed).toBe(false);

    // 5. C2-11: openclaw-import and localStackForProvider guard lookups with Object.hasOwn.
    const clawDir = makeProjectTempDir('r20-openclaw-proto');
    writeFileSync(join(clawDir, 'allowlist.json'), JSON.stringify(['constructor', 'toString', 'valueOf', '__proto__', 'read']), 'utf8');
    const plan = scanOpenClawWorkspace(clawDir);
    expect(plan.permissions.categories).toEqual(['read']);
    expect(plan.permissions.matched).toEqual([{ entry: 'read', category: 'read' }]);
    for (const protoProvider of ['constructor', 'toString:model', 'valueOf', '__proto__']) {
      expect(localStackForProvider(protoProvider)).toBeNull();
    }
    expect(localStackForProvider('ollama:llama3')).toBe('ollama');

    // 6. C2-12: stripUrlCredentials strips query and fragment secrets even when userinfo is absent.
    expect(stripUrlCredentials('https://api.example.com/v1?api_key=mysecret#token=frag')).toBe('https://api.example.com/v1');
    expect(stripUrlCredentials('https://user:pass@api.example.com/v1?k=v#h')).toBe('https://api.example.com/v1');
    expect(stripUrlCredentials('https://api.example.com/v1')).toBe('https://api.example.com/v1');
    expect(stripUrlCredentials('not a url')).toBe('not a url');

    // 7. C2-13: browser command refuses malformed --arg values with exit 2 (and JSON under --json).
    const parsedBad = parseBrowserRest(['click', '--arg', 'noequals', '--arg', '=nokey', '--arg=bad', '--arg'], []);
    expect(parsedBad.invalidArgs).toEqual(['noequals', '=nokey', '--arg=bad', '--arg']);
    for (const badArgv of [
      ['click', '--arg', 'noequals'],
      ['click', '--arg', '=nokey'],
      ['click', '--arg=noequals'],
      ['click', '--arg='],
    ]) {
      const planRes = resolveBrowserCommandPlan(badArgv, []);
      expect(planRes.kind).toBe('output');
      if (planRes.kind === 'output') expect(planRes.result.exitCode).toBe(2);
    }
    const browserJsonBad = await handleBrowserCommand(createRuntime(['browser', 'click', '--arg', 'noequals', '--json'], 'r20-browser-bad-arg'));
    expect(browserJsonBad.exitCode).toBe(2);
    expect(JSON.parse(browserJsonBad.output)).toMatchObject({ ok: false, kind: 'usage' });

    // 8. R22 C2-2: agentHarnessAskWords guards HARNESS_MODE_QUESTIONS with Object.hasOwn.
    for (const protoMode of ['constructor', 'toString', 'valueOf', '__proto__']) {
      expect(agentHarnessAskWords({ mode: protoMode })).toBeUndefined();
    }
    expect(agentHarnessAskWords({ mode: 'set_setting' })).toMatchObject({ question: 'Change a setting?' });

    // 9. R22 C2-3 (agent): describeHarnessKeybinding / normalizeKeyName guards KEY_NAME_ALIASES with Object.hasOwn.
    const kbCtx = { workspace: {} } as Parameters<typeof describeHarnessKeybinding>[0];
    for (const protoKey of ['ctrl+constructor', 'ctrl+toString', 'valueOf', '__proto__']) {
      expect(await describeHarnessKeybinding(kbCtx, { key: protoKey })).toBeNull();
    }

    // 10. R22 C2-7: release-readiness & release-evidence countBy avoid Object.prototype contamination.
    const releaseRoot = makeProjectTempDir('r22-release-proto');
    mkdirSync(join(releaseRoot, 'release'), { recursive: true });
    writeFileSync(join(releaseRoot, 'release', 'release-readiness.json'), JSON.stringify({
      gate: 'test',
      checkedAt: '2026-12-06T00:00:00Z',
      items: [
        { id: 'item-1', status: 'constructor', owner: 'toString' },
        { id: 'item-2', status: 'constructor', owner: '__proto__' },
        { id: 'item-3', status: 'valueOf', owner: 'toString' },
      ],
    }), 'utf8');
    const readiness = await releaseReadinessSummary({}, {}, releaseRoot);
    const readinessTotals = readiness.totals as Record<string, unknown>;
    const readinessStatuses = readinessTotals.statuses as Record<string, number>;
    const readinessOwners = readinessTotals.owners as Record<string, number>;
    expect(readinessStatuses['constructor']).toBe(2);
    expect(readinessStatuses['valueOf']).toBe(1);
    expect(readinessOwners['toString']).toBe(2);
    expect(Object.getOwnPropertyDescriptor(readinessOwners, '__proto__')?.value).toBe(1);
    expect(Object.getPrototypeOf(readinessOwners)).toBe(Object.prototype);

    const evidence = await releaseEvidenceSummary({ includeParameters: true }, {}, releaseRoot);
    const artifacts = evidence.artifactsList as readonly Record<string, unknown>[];
    const readinessArtifact = artifacts.find((entry) => entry.id === 'release-readiness');
    const summary = readinessArtifact?.summary as Record<string, unknown>;
    const evStatuses = summary.statuses as Record<string, number>;
    const evOwners = summary.owners as Record<string, number>;
    expect(evStatuses['constructor']).toBe(2);
    expect(evStatuses['valueOf']).toBe(1);
    expect(evOwners['toString']).toBe(2);
    expect(Object.getOwnPropertyDescriptor(evOwners, '__proto__')?.value).toBe(1);

    // 11. Sweep: missingUserRunEvidence guards SETUP_SMOKE_USER_RUN_EVIDENCE with Object.hasOwn.
    expect(missingUserRunEvidence(['constructor', 'toString', 'agent-binary'], ['statusJson'])).toEqual(['constructor', 'toString']);
  });
});
