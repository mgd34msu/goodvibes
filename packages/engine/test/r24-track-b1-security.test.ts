// Proves: R24 Track B1 security fixes hold across B1-R24-1..B1-R24-3 and Shard B1 siblings:
//   B1-R24-1: triggers/validation blocks Annex-B escape parser desync, unparsed hex/unicode/control
//     escape overlaps (including `/iu` Kelvin/long-s folding and negated non-ASCII / property classes),
//     inline modifier group overlaps (`(?i:...)`, `(?s:...)`), and nested/ambiguous/quantified lookarounds,
//     while preserving valid trigger regexes.
//   B1-R24-2: Shard B1 daemon/control-plane/state/support writers create private directories as 0o700
//     and logs/pid/backup/bundle/projection/quarantine files as 0o600 on POSIX.
//   B1-R24-3: daemon/service-manager-templates quotes Windows cmd.exe `,;=`, delimiters in windowsCmdWord
//     and redacts Windows `set "KEY=VAL"`, `set \"KEY=VAL\"`, and unquoted `set KEY=VAL` env assignments
//     in redactDefinitionSecrets.
// Red when: Any of B1-R24-1..B1-R24-3 or Shard B1 permission siblings regress.

import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ConfigManager } from '../platform/src/platform/config/manager.js';
import type { ProviderRegistry } from '../platform/src/platform/providers/registry.js';
import { TriggerDefinitionError, validateRegexSource } from '../platform/src/platform/triggers/validation.js';
import { startDaemonProgram } from '../platform/src/platform/runtime/client/daemon-program.js';
import { waitForStartingDaemon } from '../platform/src/platform/runtime/client/daemon-autostart.js';
import { PlatformServiceManager } from '../platform/src/platform/daemon/service-manager.js';
import {
  redactDefinitionSecrets,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsCommand,
  windowsCreateArgs,
  type ManagedServiceDefinition,
} from '../platform/src/platform/daemon/service-manager-templates.js';
import { processTaker } from '../platform/src/platform/control-plane/owner-asker-liveness.js';
import { SessionBrokerFileStorage } from '../platform/src/platform/control-plane/session-broker-store.js';
import { ProjectIndex } from '../platform/src/platform/state/project-index.js';
import { projectMemoryToFiles } from '../platform/src/platform/state/memory-file-projection.js';
import type { MemoryRecord } from '../platform/src/platform/state/memory-store.js';
import { PersistentStore } from '../platform/src/platform/state/persistent-store.js';
import { createSupportBundle, type SupportBundleSource } from '../platform/src/platform/support/support-bundle.js';
import { writeSetupTransferBundle, writeSupportFolder, type SetupReview } from '../platform/src/platform/support/setup-transfer.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('R24 Track B1 security fixes', () => {
  test('B1-R24-1: trigger regex admission blocks Annex-B escape desync, decoded-escape overlaps, inline modifiers, and unsafe lookarounds', () => {
    const refused: readonly (readonly [string, string?])[] = [
      // (a) Annex-B escape parser desync and legacy octal escapes
      ['\\x(a+)+b'],
      ['\\u(a+)+b'],
      ['\\u{((a+)+)}b'],
      ['\\p{((a+)+)}b'],
      ['\\P{((a+)+)}b'],
      ['\\c(a+)+b'],
      ['[\\x](a+)+b'],
      ['[\\u](a+)+b'],
      ['[\\c0]+a+'],
      ['[\\c_]+a+'],
      ['\\012+\\n+'],
      ['[\\141]+a+'],

      // (b) Decoded valid hex, unicode, control, property, and negated non-ASCII overlaps
      [`${'(?:\\x61|a\\x61)'.repeat(24)}b`],
      ['\\x61+\\u0061+a+'],
      ['\\cJ+\\n+'],
      ['[\\cJ]+\\n+'],
      ['\\u{61}+a+', 'u'],
      ['\\u212A+k+', 'iu'],
      ['\\u017F+s+', 'iu'],
      ['[\\u2129-\\u212B]+k+', 'iu'],
      ['\\w+\\u212A+', 'iu'],
      ['\\p{Ll}+a+', 'u'],
      ['[^\\p{Lu}]+a+', 'u'],
      ['[^\\x00-\\x7f\\u00e9]+[\\u00e8]+'],

      // (c) Inline modifier groups creating case-insensitive or dotAll overlap
      [`${'(?:(?i:A)|a(?i:A))'.repeat(24)}b`],
      ['(?s:.)+\\n+'],
      ['(?i:A)+a+'],
      ['(?i:\\u212A)+k+', 'u'],

      // (d) Nested, post-ambiguous, quantified, or alternating lookarounds
      ['a+(?=a+(?=a+b))'],
      ['a+(?=a+b)'],
      ['(?=a+)a+'],
      ['(?=(?:a|ab))b'],
      ['(?<=\\w+)foo'],
      ['(?=a(?=b))c'],
      ['a+(?=b)'],
    ];

    for (const [pattern, flags] of refused) {
      expect(() => validateRegexSource(pattern, 'extract.pattern', flags), `${pattern} /${flags ?? ''}`).toThrow(TriggerDefinitionError);
    }

    const accepted: readonly (readonly [string, string?])[] = [
      ['^\\x20+\\d+$'],
      ['^\\u0061+\\d+$'],
      ['^\\u{61}+\\d+$', 'u'],
      ['^\\cI+\\d+$'],
      ['^(?i:error|warn):\\s+(\\S+)$'],
      ['^(?-i:ERROR): ([a-z]+)$', 'i'],
      ['^(?!DEBUG).*error'],
      ['^[^\\s]+\\s+\\d+$'],
      ['^\\w+\\s+\\d+$', 'iu'],
    ];

    for (const [pattern, flags] of accepted) {
      expect(validateRegexSource(pattern, 'extract.pattern', flags), `${pattern} /${flags ?? ''}`).toBeInstanceOf(RegExp);
    }
  });

  test('B1-R24-2: Shard B1 private directories use 0o700 and logs, pids, backups, bundles, and projections use 0o600', async () => {
    if (process.platform === 'win32') return;
    const root = makeTempDir('gv-r24-perms-');

    // 1. startDaemonProgram creates daemonHome (0o700) and started-daemon.log (0o600) before spawn.
    const daemonHome = join(root, 'daemon-home');
    const started = startDaemonProgram(
      { command: join(root, 'nonexistent-goodvibes-daemon-bin'), args: [], source: 'env' },
      { ...process.env, GOODVIBES_HOME: join(root, 'gv-home'), GOODVIBES_DAEMON_HOME: daemonHome },
    );
    expect(started.ok).toBe(false);
    expect(statSync(daemonHome).mode & 0o777).toBe(0o700);
    expect(statSync(join(daemonHome, 'started-daemon.log')).mode & 0o777).toBe(0o600);

    // 2. waitForStartingDaemon creates the marker parent directory as 0o700.
    const markerDir = join(root, 'marker-dir');
    const markerPath = join(markerDir, 'lifecycle.json');
    const controller = new AbortController();
    const waitResult = await waitForStartingDaemon({
      control: { snapshot: () => [], start: () => ({ ok: false }) },
      serviceName: 'goodvibes-daemon',
      markerPath,
      since: Date.now(),
      signal: controller.signal,
      watch: () => {
        controller.abort();
        return { close: () => {} };
      },
    });
    expect(waitResult).toBe('aborted');
    expect(statSync(markerDir).mode & 0o777).toBe(0o700);

    // 3. PlatformServiceManager manual start creates log (0o600) and pid file (0o600).
    const serviceHome = join(root, 'service-home');
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 424242,
      unref: () => {},
      kill: () => true,
    }) as unknown as ChildProcess;
    const manager = new PlatformServiceManager(
      {
        get: (key: string) => (key === 'service.platform' ? 'manual' : undefined),
      } as unknown as ConfigManager,
      {
        homeDirectory: serviceHome,
        workingDirectory: serviceHome,
        defaultServiceName: 'goodvibes-r24-manual',
        definitionOverride: {
          name: 'goodvibes-r24-manual',
          description: 'Test manual daemon',
          workingDirectory: serviceHome,
          command: '/usr/bin/true',
          args: [],
          env: {},
          restartOnFailure: false,
        },
        processControl: {
          isRunning: () => false,
          startTime: () => '12345',
          spawn: () => fakeChild,
        },
      },
    );
    const manualStatus = manager.start();
    expect(manualStatus.actionError).toBeUndefined();
    expect(manualStatus.logPath).toBeDefined();
    expect(statSync(manualStatus.logPath!).mode & 0o777).toBe(0o600);
    const pidFile = join(dirname(manualStatus.logPath!), 'manual.pid');
    expect(statSync(pidFile).mode & 0o777).toBe(0o600);

    // 4. processTaker creates the owner-askers directory as 0o700.
    const inboxStorePath = join(root, 'inbox', 'owner-inbox.sqlite');
    processTaker(inboxStorePath);
    expect(statSync(join(root, 'inbox', 'owner-askers')).mode & 0o777).toBe(0o700);

    // 5. SessionBrokerFileStorage whole-store migration tightens .whole-store-backup to 0o600 even from a 0o644 legacy file.
    const brokerPath = join(root, 'sessions.json');
    writeFileSync(brokerPath, JSON.stringify({ sessions: [], messages: [], inputs: [] }), { mode: 0o644 });
    chmodSync(brokerPath, 0o644);
    expect(statSync(brokerPath).mode & 0o777).toBe(0o644);
    const brokerStorage = new SessionBrokerFileStorage(brokerPath);
    try {
      await brokerStorage.load();
      const backupPath = `${brokerPath}.whole-store-backup`;
      expect(existsSync(backupPath)).toBe(true);
      expect(statSync(backupPath).mode & 0o777).toBe(0o600);
    } finally {
      brokerStorage.close();
    }

    // 6. ProjectIndex creates `.goodvibes` directory as 0o700.
    const projectDir = join(root, 'project');
    const index = new ProjectIndex(projectDir);
    try {
      index.upsertFile('src/main.ts', 120);
      await index.forceFlush();
      expect(statSync(join(projectDir, '.goodvibes')).mode & 0o777).toBe(0o700);
    } finally {
      await index.dispose();
    }

    // 7. projectMemoryToFiles creates projection dir as 0o700 and projected markdown/manifest as 0o600.
    const projectionDir = join(root, 'memory-projection');
    const memoryRecord: MemoryRecord = {
      id: 'mem_r24_01',
      scope: 'project',
      cls: 'fact',
      summary: 'Private projection check',
      tags: ['security'],
      provenance: [],
      confidence: 90,
      reviewState: 'reviewed',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    projectMemoryToFiles([memoryRecord], projectionDir);
    expect(statSync(projectionDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(projectionDir, 'mem_r24_01.md')).mode & 0o777).toBe(0o600);
    expect(statSync(join(projectionDir, '.projection-manifest.json')).mode & 0o777).toBe(0o600);

    // 8. createSupportBundle().write creates parent dir as 0o700 and bundle file as 0o600.
    const bundleRoot = join(root, 'bundle-work');
    const bundleOut = join(bundleRoot, 'nested-support', 'bundle.json');
    const bundleHelper = createSupportBundle<SupportBundleSource, Record<string, never>, { readonly issues: readonly unknown[] }>(
      {
        schema: [],
        createSecrets: () => ({ inspect: async () => ({ keys: [] }) }),
        withServices: async (_rt, body) => body({}),
        providerRegistry: () => ({ listProviders: () => [] }) as unknown as ProviderRegistry,
        classifyProvider: async () => ({ status: 'ok' }),
        servicePosture: async () => ({ issues: [] }),
        authPosture: () => ({ configured: false }),
        packageVersion: () => '0.0.0-test',
        onboardingMarkerPath: () => join(root, 'no-marker'),
        routeDaemonSettings: async () => ({ appliedBy: 'none' }),
      },
      {
        site: 'test.bundle',
        providerSite: 'test.bundle.provider',
        packageName: 'goodvibes-test',
        bundleType: 'test-support-bundle',
        title: 'Test Support Bundle',
        defaultFilename: 'bundle.json',
        detachConfig: false,
        time: (ts) => String(ts),
        invalidJsonSeparator: ': ',
        issuesKey: 'issues',
      },
    );
    await bundleHelper.write(
      {
        workingDirectory: bundleRoot,
        homeDirectory: bundleRoot,
        configManager: {
          getRaw: () => ({}),
          getConfigurationIncarnation: () => 1,
          get: (key: string) => (key === 'judgment.policy' ? 'No Decision Model' : undefined),
          validateDynamic: () => {},
          setMany: () => ({ ok: true, saved: [] }),
        } as unknown as Pick<ConfigManager, 'getRaw' | 'getConfigurationIncarnation' | 'get' | 'validateDynamic' | 'setMany'>,
      },
      bundleOut,
    );
    expect(statSync(dirname(bundleOut)).mode & 0o777).toBe(0o700);
    expect(statSync(bundleOut).mode & 0o777).toBe(0o600);

    // 9. Shard B1 siblings: setup-transfer (bundle + support folder) and PersistentStore corrupt quarantine.
    const review: SetupReview = {
      program: 'tui',
      providerCount: 0,
      serviceCount: 0,
      oauthProviderCount: 0,
      builtinSubscriptionProviderCount: 0,
      activeSubscriptionCount: 0,
      pendingSubscriptionCount: 0,
      serviceIssues: [],
      skillCount: 0,
      pluginCount: 0,
      quarantinedPluginCount: 0,
      pluginDirectories: [],
      managedHookCount: 0,
      managedHookChainCount: 0,
      mcpServerCount: 0,
      quarantinedMcpCount: 0,
      elevatedMcpCount: 0,
      remoteRunnerCount: 0,
      remoteRunners: [],
      sandboxMcpIsolation: 'strict',
      sandboxSecureModeReady: true,
      checks: [],
      issues: [],
      services: [],
    };
    const transferPath = join(root, 'transfer-dir', 'setup.json');
    writeSetupTransferBundle(transferPath, {
      schemaVersion: 'v1',
      exportedAt: 1_700_000_000_000,
      startupReview: review,
      config: {},
    });
    expect(statSync(dirname(transferPath)).mode & 0o777).toBe(0o700);
    expect(statSync(transferPath).mode & 0o777).toBe(0o600);

    const supportFolder = join(root, 'support-folder');
    writeSupportFolder(supportFolder, {
      review,
      platformReview: { install: {} },
      copies: [],
      remoteSummary: {},
    });
    expect(statSync(supportFolder).mode & 0o777).toBe(0o700);
    expect(statSync(join(supportFolder, 'startup-review.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(supportFolder, 'platform-review.json')).mode & 0o777).toBe(0o600);

    const corruptStorePath = join(root, 'corrupt-store.json');
    writeFileSync(corruptStorePath, '{not valid json', { mode: 0o644 });
    chmodSync(corruptStorePath, 0o644);
    const persistent = new PersistentStore<Record<string, unknown>>(corruptStorePath);
    const discarded = await persistent.loadOrDiscard();
    expect(discarded.corruption?.quarantinedTo).toBeDefined();
    expect(statSync(discarded.corruption!.quarantinedTo!).mode & 0o777).toBe(0o600);
  });

  test('B1-R24-3: Windows cmd.exe quoting covers ,;= delimiters and redactDefinitionSecrets redacts Windows set assignments', () => {
    const def: ManagedServiceDefinition = {
      name: 'goodvibes-daemon',
      description: 'GoodVibes daemon',
      command: 'C:\\GoodVibes\\goodvibes.exe',
      args: ['start', '--mode=strict', 'alpha,beta', 'one;two'],
      workingDirectory: 'C:\\GoodVibes',
      env: {
        GOODVIBES_HOME: 'C:\\Users\\alice\\',
        CUSTOM_ENV_VALUE: 'placeholder-secret-value-42',
      },
      restartOnFailure: true,
    };

    // windowsCmdWord quotes `,`, `;`, and `=` token delimiters when routed through cmd.exe.
    const args = windowsCreateArgs(def);
    const taskRun = args[6]!;
    expect(taskRun).toContain('"--mode=strict" "alpha,beta" "one;two"');

    // Redaction covers escaped `set \"KEY=VAL\"` in renderWindowsCommand (including trailing backslash).
    const renderedWin = renderWindowsCommand(def);
    const redactedRendered = redactDefinitionSecrets(renderedWin);
    expect(redactedRendered).toContain('set \\"GOODVIBES_HOME=<redacted>\\"');
    expect(redactedRendered).toContain('set \\"CUSTOM_ENV_VALUE=<redacted>\\"');
    expect(redactedRendered).not.toContain('placeholder-secret-value-42');
    expect(redactedRendered).not.toContain('C:\\Users\\alice');
    expect(redactedRendered).toContain('C:\\GoodVibes\\goodvibes.exe');

    // Redaction covers unescaped `set "KEY=VAL"`, uppercase `SET "KEY=VAL"`, and unquoted `set KEY=VAL`.
    const redactedTaskRun = redactDefinitionSecrets(taskRun);
    expect(redactedTaskRun).toContain('set "GOODVIBES_HOME=<redacted>"');
    expect(redactedTaskRun).toContain('set "CUSTOM_ENV_VALUE=<redacted>"');
    expect(redactedTaskRun).not.toContain('placeholder-secret-value-42');

    const handEdited = 'cmd.exe /d /s /c "SET "UPPER_KEY=top-secret-1"&& set PLAIN_KEY=top-secret-2&& C:\\GoodVibes\\goodvibes.exe start"';
    const redactedHandEdited = redactDefinitionSecrets(handEdited);
    expect(redactedHandEdited).toBe('cmd.exe /d /s /c "SET "UPPER_KEY=<redacted>"&& set PLAIN_KEY=<redacted>&& C:\\GoodVibes\\goodvibes.exe start"');

    // Controls: systemd and launchd definitions still redact environment values.
    const redactedSystemd = redactDefinitionSecrets(renderSystemdUnit(def));
    expect(redactedSystemd).toContain('Environment=CUSTOM_ENV_VALUE=<redacted>');
    expect(redactedSystemd).not.toContain('placeholder-secret-value-42');

    const redactedLaunchd = redactDefinitionSecrets(renderLaunchdPlist(def, true));
    expect(redactedLaunchd).toContain('<key>CUSTOM_ENV_VALUE</key>\n    <string>&lt;redacted&gt;</string>');
    expect(redactedLaunchd).not.toContain('placeholder-secret-value-42');
  });
});
