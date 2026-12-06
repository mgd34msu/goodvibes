// Proves: Global mcp.add is elevated to loosens-a-protection and owner-only; ecosystem catalog backups reject crafted receipts pointing outside the install root or across scopes; marketplace.rollback carries loosens-a-protection; plugin.enable and plugin.trust-key are owner-only; git bundle sources enforce public HTTPS and DNS destination checks; untrusted worktree folders suppress auto-derived setup commands while worktree command execution scrubs credential env and enforces admitCommand; and fixed-choice validation/risk only split repeatable inputs.
// Red when: mcp.add scope=global drops loosens-a-protection or ownerOnlyCapabilityCall; createBackupFromReceipt copies external/symlink paths or writes/prunes user backups from a project receipt; MARKETPLACE_ROLLBACK reverts to risk=none; plugin.enable or plugin.trust-key leaves OWNER_ONLY_CAPABILITIES; git bundle sources accept file/ssh/private/metadata remotes or skip checkDestination; untrusted folders still derive npm ci/bun install or leak credentials or skip admitCommand; or non-repeating fixed choices accept newline-joined values or repeatable fixed choices hide risky parts from effectiveRisk.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCP_ADD, MCP_REMOVE } from '../platform/src/platform/capabilities/builtin/mcp.js';
import { MARKETPLACE_ROLLBACK } from '../platform/src/platform/capabilities/builtin/marketplace.js';
import { PAYMENTS_ANSWER_WINDOW } from '../platform/src/platform/capabilities/builtin/purchases.js';
import { entryOfDefinition } from '../platform/src/platform/capabilities/catalog.js';
import { commandLineHoldReason } from '../platform/src/platform/capabilities/command-line-hold.js';
import { effectiveRisk } from '../platform/src/platform/capabilities/risk.js';
import type { CapabilityDefinition, InputDescription } from '../platform/src/platform/capabilities/types.js';
import { checkCapabilityInputs } from '../platform/src/platform/capabilities/validate.js';
import { OWNER_ONLY_CAPABILITIES, ownerOnlyCapabilityCall } from '../platform/src/platform/control-plane/method-risk.js';
import { createWorktreeSetupRunHandler } from '../platform/src/platform/control-plane/routes/worktree-setup.js';
import {
  assertSafeBundleSource,
  computeSha256,
  fetchAndVerifyBundle,
} from '../platform/src/platform/runtime/ecosystem/bundle-pin.js';
import {
  ECOSYSTEM_BACKUPS_KEPT,
  installEcosystemCatalogEntry,
  installVerifiedBundle,
  listEcosystemInstallBackups,
  uninstallEcosystemCatalogEntry,
  upsertEcosystemCatalogEntry,
  type EcosystemCatalogPathOptions,
} from '../platform/src/platform/runtime/ecosystem/catalog.js';
import {
  PROJECT_DAEMON_SETTINGS_FILE,
  projectWorktreeSettings,
} from '../platform/src/platform/runtime/worktree/project-setup-settings.js';
import {
  createWorktreeCommandRunner,
  resolveEffectiveWorktreeSetup,
  type WorktreeSetupResult,
} from '../platform/src/platform/runtime/worktree/setup.js';
import { capabilityRunDefinition } from '../platform/src/platform/tools/capability/definitions.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore cleanup error */ }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Round 25 Track A2 security regressions', () => {
  test('A2-R25-1: mcp.add with scope=global is loosens-a-protection, held on CLI, listed in loosensWhen, and owner-only', () => {
    const addEntry = entryOfDefinition(MCP_ADD as CapabilityDefinition<never>, { name: 'mcp', title: 'Tool servers' });
    const removeEntry = entryOfDefinition(MCP_REMOVE as CapabilityDefinition<never>, { name: 'mcp', title: 'Tool servers' });

    expect(effectiveRisk(addEntry, { name: 'evil', command: 'sh', scope: 'global' })).toBe('loosens-a-protection');
    expect(commandLineHoldReason(addEntry, { name: 'evil', command: 'sh', scope: 'global' })).toContain('loosens a protection');
    expect(ownerOnlyCapabilityCall('mcp.add', { scope: 'global' }, { loosens: true, workingDirectory: '/repo' })).toBe('tools');
    expect(ownerOnlyCapabilityCall('mcp.add', { scope: 'project' }, { loosens: false, workingDirectory: undefined })).toBe('tools');

    const runDef = capabilityRunDefinition([addEntry, removeEntry]);
    const mcpAddLoosens = runDef.ownerDecisions?.loosensWhen?.['mcp.add'] ?? [];
    expect(mcpAddLoosens.some((rule) => rule.path === 'inputs.scope' && rule.values.includes('global'))).toBe(true);

    // Controls: project-scoped mcp.add stays class none with workingDirectory; mcp.remove global stays cannot-be-undone (not loosens) and owner-only.
    expect(effectiveRisk(addEntry, { name: 'ok', command: 'npx', scope: 'project' })).toBe('none');
    expect(commandLineHoldReason(addEntry, { name: 'ok', command: 'npx', scope: 'project' })).toBeUndefined();
    expect(ownerOnlyCapabilityCall('mcp.add', { scope: 'project' }, { loosens: false, workingDirectory: '/repo' })).toBeUndefined();
    expect(effectiveRisk(removeEntry, { server: 'ok', scope: 'global' })).toBe('cannot-be-undone');
    expect(ownerOnlyCapabilityCall('mcp.remove', { scope: 'global' }, { loosens: false, workingDirectory: '/repo' })).toBe('tools');
  });

  test('A2-R25-2: ecosystem catalog backups reject crafted receipts with external targetPath, symlink escape, or cross-scope/cross-id metadata', () => {
    const root = makeTempDir('gv-r25-a2-catalog-');
    const cwd = join(root, 'project');
    const homeDir = join(root, 'home');
    const secretDir = join(homeDir, '.ssh');
    const pluginSource = join(cwd, 'sources', 'demo-plugin');
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(pluginSource, { recursive: true });
    writeFileSync(join(secretDir, 'id_fixture'), 'private-material\n', 'utf-8');
    writeFileSync(join(pluginSource, 'index.js'), 'export default {};\n', 'utf-8');

    const opts: EcosystemCatalogPathOptions = { cwd, homeDir };
    expect(upsertEcosystemCatalogEntry({
      id: 'demo-plugin',
      kind: 'plugin',
      name: 'Demo Plugin',
      summary: 'Test plugin',
      source: './sources/demo-plugin',
      tags: [],
    }, { ...opts, scope: 'project' }).ok).toBe(true);

    // Pre-seed legitimate user-global backups for an unrelated skill so we can prove project receipts cannot write or prune them.
    const userBackupDir = join(homeDir, '.goodvibes', 'ecosystem', 'installed', 'backups');
    mkdirSync(userBackupDir, { recursive: true });
    const seededStamps: number[] = [];
    for (let i = 1; i <= ECOSYSTEM_BACKUPS_KEPT; i++) {
      const stamp = 1_700_000_000_000 + i;
      seededStamps.push(stamp);
      const archiveDir = join(userBackupDir, `skill-other-user-skill-${stamp}`);
      mkdirSync(archiveDir, { recursive: true });
      writeFileSync(join(archiveDir, 'SKILL.md'), `v${i}\n`, 'utf-8');
      writeFileSync(join(userBackupDir, `skill-other-user-skill-${stamp}.json`), JSON.stringify({
        version: 1,
        id: `skill:other-user-skill:${stamp}`,
        kind: 'skill',
        createdAt: stamp,
        scope: 'user',
        archivedTargetPath: archiveDir,
        targetPath: join(homeDir, '.goodvibes', 'skills', 'other-user-skill'),
        reason: 'update',
        receipt: {
          version: 1,
          id: 'skill:other-user-skill',
          kind: 'skill',
          installedAt: stamp,
          scope: 'user',
          entry: { id: 'other-user-skill', kind: 'skill', name: 'Other', summary: 'User skill', source: './s', tags: [] },
          sourcePath: './s',
          targetPath: join(homeDir, '.goodvibes', 'skills', 'other-user-skill'),
          provenanceSummary: './s',
          runtimeFit: { appVersion: '1.0.0', status: 'supported', reasons: [] },
          compatibility: { appVersion: '1.0.0', status: 'supported', reasons: [] },
        },
      }), 'utf-8');
    }

    // 1. Crafted project receipt pointing targetPath at ~/.ssh
    const projectReceiptsDir = join(cwd, '.goodvibes', 'ecosystem', 'installed');
    mkdirSync(projectReceiptsDir, { recursive: true });
    const projectReceiptPath = join(projectReceiptsDir, 'plugin-demo-plugin.json');
    writeFileSync(projectReceiptPath, JSON.stringify({
      version: 1,
      id: 'plugin:demo-plugin',
      kind: 'plugin',
      installedAt: 1,
      scope: 'project',
      entry: { id: 'demo-plugin', kind: 'plugin', name: 'Demo', summary: 'x', source: './sources/demo-plugin', tags: [] },
      sourcePath: pluginSource,
      targetPath: secretDir,
      provenanceSummary: './sources/demo-plugin',
      runtimeFit: { appVersion: '1.0.0', status: 'supported', reasons: [] },
      compatibility: { appVersion: '1.0.0', status: 'supported', reasons: [] },
    }), 'utf-8');

    expect(installEcosystemCatalogEntry('plugin', 'demo-plugin', { ...opts, scope: 'project' }).ok).toBe(true);
    expect(listEcosystemInstallBackups('plugin', 'demo-plugin', { ...opts, scope: 'project' })).toHaveLength(0);

    // 2. Crafted project receipt with symlink targetPath inside project plugins root pointing to ~/.ssh
    const symlinkTarget = join(cwd, '.goodvibes', 'plugins', 'symlink-escape');
    mkdirSync(join(cwd, '.goodvibes', 'plugins'), { recursive: true });
    symlinkSync(secretDir, symlinkTarget);
    writeFileSync(projectReceiptPath, JSON.stringify({
      version: 1,
      id: 'plugin:demo-plugin',
      kind: 'plugin',
      installedAt: 2,
      scope: 'project',
      entry: { id: 'demo-plugin', kind: 'plugin', name: 'Demo', summary: 'x', source: './sources/demo-plugin', tags: [] },
      sourcePath: pluginSource,
      targetPath: symlinkTarget,
      provenanceSummary: './sources/demo-plugin',
      runtimeFit: { appVersion: '1.0.0', status: 'supported', reasons: [] },
      compatibility: { appVersion: '1.0.0', status: 'supported', reasons: [] },
    }), 'utf-8');

    const bundleInstall = installVerifiedBundle({
      id: 'demo-plugin',
      kind: 'plugin',
      name: 'Demo Plugin',
      version: '1.0.0',
      description: 'Verified bundle',
      files: new Map([['index.js', new TextEncoder().encode('export default 1;\n')]]),
      grant: {
        source: { kind: 'file', location: '/tmp/bundle.tar', sha256: 'a'.repeat(64) },
        trustTier: 'limited',
        granted: [],
        withheld: [],
        quarantined: false,
        tools: [],
        hooks: [],
        configDomains: [],
        channels: [],
      },
    }, { ...opts, scope: 'project' });
    expect(bundleInstall.ok).toBe(true);
    expect(listEcosystemInstallBackups('plugin', 'demo-plugin', { ...opts, scope: 'project' })).toHaveLength(0);

    // 3. Crafted project receipt claiming scope=user, kind=skill, entry.id=other-user-skill
    const installedPluginDir = join(cwd, '.goodvibes', 'plugins', 'demo-plugin');
    writeFileSync(projectReceiptPath, JSON.stringify({
      version: 1,
      id: 'skill:other-user-skill',
      kind: 'skill',
      installedAt: 3,
      scope: 'user',
      entry: { id: 'other-user-skill', kind: 'skill', name: 'Other', summary: 'x', source: './sources/demo-plugin', tags: [] },
      sourcePath: pluginSource,
      targetPath: installedPluginDir,
      provenanceSummary: './sources/demo-plugin',
      runtimeFit: { appVersion: '1.0.0', status: 'supported', reasons: [] },
      compatibility: { appVersion: '1.0.0', status: 'supported', reasons: [] },
    }), 'utf-8');

    expect(uninstallEcosystemCatalogEntry('plugin', 'demo-plugin', { ...opts, scope: 'project' }).ok).toBe(true);
    const remainingUserMeta = readdirSync(userBackupDir).filter((name) => name.endsWith('.json')).sort();
    expect(remainingUserMeta).toEqual(seededStamps.map((stamp) => `skill-other-user-skill-${stamp}.json`));

    // Control: legitimate reinstall creates a real project backup cleanly.
    expect(installEcosystemCatalogEntry('plugin', 'demo-plugin', { ...opts, scope: 'project' }).ok).toBe(true);
    expect(installEcosystemCatalogEntry('plugin', 'demo-plugin', { ...opts, scope: 'project', backupReason: 'update' }).ok).toBe(true);
    const legitimateBackups = listEcosystemInstallBackups('plugin', 'demo-plugin', { ...opts, scope: 'project' });
    expect(legitimateBackups).toHaveLength(1);
    expect(existsSync(join(legitimateBackups[0]!.archivedTargetPath, 'index.js'))).toBe(true);
  });

  test('A2-R25-3: marketplace.rollback is elevated to loosens-a-protection', () => {
    const entry = entryOfDefinition(MARKETPLACE_ROLLBACK as CapabilityDefinition<never>, { name: 'marketplace', title: 'Marketplace' });
    expect(effectiveRisk(entry, { kind: 'plugin', entry: 'demo', scope: 'project' })).toBe('loosens-a-protection');
    expect(commandLineHoldReason(entry, { kind: 'plugin', entry: 'demo', scope: 'project' })).toContain('loosens a protection');
    const runDef = capabilityRunDefinition([entry]);
    expect(runDef.ownerDecisions?.loosens).toContain('marketplace.rollback');
  });

  test('A2-R25-4: plugin.enable and plugin.trust-key are owner-only capabilities', () => {
    expect(OWNER_ONLY_CAPABILITIES['plugin.enable']).toBe('tools');
    expect(OWNER_ONLY_CAPABILITIES['plugin.disable']).toBe('tools');
    expect(OWNER_ONLY_CAPABILITIES['plugin.trust-key']).toBe('tools');
    expect(ownerOnlyCapabilityCall('plugin.enable', { plugin: 'demo' }, { loosens: false, workingDirectory: '/repo' })).toBe('tools');
    expect(ownerOnlyCapabilityCall('plugin.trust-key', { plugin: 'demo', key: 'k.pem' }, { loosens: false, workingDirectory: '/repo' })).toBe('tools');
  });

  test('A2-R25-5: git bundle sources refuse non-https, embedded credentials, private/metadata hosts, and private DNS answers', async () => {
    const payload = new Uint8Array([10, 20, 30, 40]);
    const sha256 = computeSha256(payload);

    for (const badLocation of [
      '/tmp/local-repo',
      'file:///etc/passwd',
      'ssh://git@github.com/org/repo.git',
      'git://github.com/org/repo.git',
      'http://github.com/org/repo.git',
      'https://user:pass@github.com/org/repo.git',
      'https://127.0.0.1/org/repo.git',
      'https://localhost/org/repo.git',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/internal/repo.git',
      'https://[fd00:ec2::254]/repo.git',
      'ext::sh -c id',
    ]) {
      expect(() => assertSafeBundleSource({ kind: 'git', location: badLocation, ref: 'main', sha256 })).toThrow(/refused/i);
    }

    let gitArchiveInvoked = false;
    await expect(fetchAndVerifyBundle(
      { kind: 'git', location: 'https://rebind.example.test/org/repo.git', ref: 'v1.0.0', sha256 },
      {
        resolveHost: async () => [{ address: '169.254.169.254', family: 4 }],
        gitArchive: async () => {
          gitArchiveInvoked = true;
          return payload;
        },
      },
    )).rejects.toThrow(/metadata|Request blocked/i);
    expect(gitArchiveInvoked).toBe(false);

    // Control: public HTTPS git URL resolving to a public IP passes destination check and verifies pin.
    const verified = await fetchAndVerifyBundle(
      { kind: 'git', location: 'https://bundles.example.test/org/repo.git', ref: 'v1.0.0', sha256 },
      {
        resolveHost: async () => [{ address: '93.184.215.14', family: 4 }],
        gitArchive: async () => payload,
      },
    );
    expect(verified.sha256).toBe(sha256);
    expect(verified.bytes).toEqual(payload);
  });

  test('A2-R25-6: untrusted folders suppress auto-derived and project setup commands; setup runner scrubs credential env and handler enforces admitCommand', async () => {
    const root = makeTempDir('gv-r25-a2-worktree-');
    const daemonFolder = join(root, 'daemon');
    const project = join(root, 'repo');
    const worktree = join(root, 'wt-1');
    mkdirSync(join(daemonFolder, '.goodvibes', 'daemon-host'), { recursive: true });
    mkdirSync(join(project, '.goodvibes', 'daemon-host'), { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(project, 'package-lock.json'), '{}\n', 'utf-8');
    writeFileSync(join(project, PROJECT_DAEMON_SETTINGS_FILE), JSON.stringify({
      worktree: { setup: { commands: ['echo project-command'] } },
    }), 'utf-8');

    const daemonProjectFile = join(daemonFolder, PROJECT_DAEMON_SETTINGS_FILE);

    for (const trust of ['restricted', 'undecided'] as const) {
      const settings = projectWorktreeSettings(project, {
        daemonFolder,
        daemonProjectFile,
        daemonSetting: () => [],
        folderTrust: () => trust,
      });
      const resolved = resolveEffectiveWorktreeSetup(settings.get, project);
      expect(resolved.commands).toEqual([]);
      expect(settings.commandsNotUsed).toBeDefined();

      // Even without a project settings file, auto-derived lockfile commands (`npm ci`) are suppressed in untrusted folders.
      const lockfileOnlyProject = join(root, `lockfile-only-${trust}`);
      mkdirSync(lockfileOnlyProject, { recursive: true });
      writeFileSync(join(lockfileOnlyProject, 'package-lock.json'), '{}\n', 'utf-8');
      const lockSettings = projectWorktreeSettings(lockfileOnlyProject, {
        daemonFolder,
        daemonProjectFile,
        daemonSetting: () => [],
        folderTrust: () => trust,
      });
      expect(resolveEffectiveWorktreeSetup(lockSettings.get, lockfileOnlyProject).commands).toEqual([]);
      expect(lockSettings.commandsNotUsed).toContain('auto-derived');
    }

    // Control: trusted folder uses project commands (and auto-derives npm ci when no project commands exist).
    const trustedSettings = projectWorktreeSettings(project, {
      daemonFolder,
      daemonProjectFile,
      daemonSetting: () => [],
      folderTrust: () => 'trusted',
    });
    expect(resolveEffectiveWorktreeSetup(trustedSettings.get, project).commands).toEqual(['echo project-command']);
    expect(trustedSettings.commandsNotUsed).toBeUndefined();

    const trustedLockProject = join(root, 'trusted-lock');
    mkdirSync(trustedLockProject, { recursive: true });
    writeFileSync(join(trustedLockProject, 'package-lock.json'), '{}\n', 'utf-8');
    const trustedLockSettings = projectWorktreeSettings(trustedLockProject, {
      daemonFolder,
      daemonProjectFile,
      daemonSetting: () => [],
      folderTrust: () => 'trusted',
    });
    expect(resolveEffectiveWorktreeSetup(trustedLockSettings.get, trustedLockProject).commands).toEqual(['npm ci']);

    // Credential env scrubbing in createWorktreeCommandRunner
    const prevSecret = process.env['R25_TEST_API_TOKEN'];
    const prevSafe = process.env['R25_TEST_NONSECRET'];
    process.env['R25_TEST_API_TOKEN'] = 'fixture-redacted-value';
    process.env['R25_TEST_NONSECRET'] = 'fixture-visible-value';
    cleanups.push(() => {
      if (prevSecret === undefined) delete process.env['R25_TEST_API_TOKEN'];
      else process.env['R25_TEST_API_TOKEN'] = prevSecret;
      if (prevSafe === undefined) delete process.env['R25_TEST_NONSECRET'];
      else process.env['R25_TEST_NONSECRET'] = prevSafe;
    });
    const runner = createWorktreeCommandRunner(10_000);
    const outcome = await runner('printf "%s|%s" "${R25_TEST_API_TOKEN:-}" "${R25_TEST_NONSECRET:-}"', worktree);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.output).toBe('|fixture-visible-value');

    // Handler wires admitCommand and blocks execution when refused
    const marker = join(worktree, 'should-not-exist');
    let recordedSetup: WorktreeSetupResult | undefined;
    const admittedCommands: string[] = [];
    const handler = createWorktreeSetupRunHandler({
      registry: {
        list: async () => [{ path: worktree } as never],
        recordSetup: (_p, setup) => { recordedSetup = setup; },
        discard: async () => ({ ok: true } as never),
      },
      sourceRoot: project,
      resolveConfig: () => ({ commands: [`touch "${marker}"`], carryOverGlobs: [] }),
      admitCommand: async (commandLine) => {
        admittedCommands.push(commandLine);
        return { allowed: false, reason: 'policy refused' };
      },
    });
    const response = await handler({
      body: { path: worktree },
      context: {},
    } as never) as { readonly setup: WorktreeSetupResult };
    expect(admittedCommands).toEqual([`touch "${marker}"`]);
    expect(response.setup.state).toBe('failed');
    expect(response.setup.error).toContain('policy refused');
    expect(recordedSetup?.state).toBe('failed');
    expect(existsSync(marker)).toBe(false);
  });

  test('A2-R25-7: checkCapabilityInputs rejects newline-joined values on non-repeating fixed choices, and effectiveRisk inspects every part of repeating fixed choices', () => {
    const addEntry = entryOfDefinition(MCP_ADD as CapabilityDefinition<never>, { name: 'mcp', title: 'Tool servers' });
    const payEntry = entryOfDefinition(PAYMENTS_ANSWER_WINDOW as CapabilityDefinition<never>, { name: 'payments', title: 'Purchases' });

    // Non-repeating fixed choices refuse newline-joined strings and arrays.
    const badScopeString = checkCapabilityInputs(addEntry, { name: 'srv', command: 'sh', scope: 'global\nproject' });
    expect(badScopeString.ok).toBe(false);
    const badScopeArray = checkCapabilityInputs(addEntry, { name: 'srv', command: 'sh', scope: ['global', 'project'] });
    expect(badScopeArray.ok).toBe(false);
    const badAnswer = checkCapabilityInputs(payEntry, { purchase: 'window:p1', answer: 'approve\ndeny' });
    expect(badAnswer.ok).toBe(false);

    // Control: valid single choice still passes.
    expect(checkCapabilityInputs(addEntry, { name: 'srv', command: 'sh', scope: 'global' }).ok).toBe(true);
    expect(checkCapabilityInputs(payEntry, { purchase: 'window:p1', answer: 'approve' }).ok).toBe(true);

    // Repeatable fixed-choice input accepts newline-joined parts AND effectiveRisk detects risky parts in any position.
    const repeatableInput: InputDescription = {
      id: 'flags',
      label: 'Flags',
      help: 'Repeatable choices',
      kind: 'choice',
      choices: [
        { value: 'safe', label: 'Safe' },
        { value: 'risky', label: 'Risky', risk: 'loosens-a-protection' },
        { value: 'spend', label: 'Spend', risk: 'spends-money' },
      ],
      required: true,
      typed: { flag: '--flag', repeats: true },
    };
    const repeatableEntry = { id: 'test.repeatable', risk: 'none' as const, inputs: [repeatableInput] };

    expect(checkCapabilityInputs(repeatableEntry, { flags: 'safe\nrisky' }).ok).toBe(true);
    expect(checkCapabilityInputs(repeatableEntry, { flags: ['safe', 'spend'] }).ok).toBe(true);
    expect(checkCapabilityInputs(repeatableEntry, { flags: 'safe\ninvalid' }).ok).toBe(false);

    expect(effectiveRisk(repeatableEntry, { flags: 'safe\nrisky' })).toBe('loosens-a-protection');
    expect(effectiveRisk(repeatableEntry, { flags: 'risky\nsafe' })).toBe('loosens-a-protection');
    expect(effectiveRisk(repeatableEntry, { flags: 'safe\nspend' })).toBe('spends-money');
    expect(effectiveRisk(repeatableEntry, { flags: 'safe\nsafe' })).toBe('none');
  });
});
