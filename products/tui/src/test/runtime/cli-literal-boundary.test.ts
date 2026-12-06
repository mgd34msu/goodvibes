// Proves: TUI CLI handlers enforce `--` literal boundaries (preventing `auth add-user -- --role admin` privilege escalation and preserving `--` for `plugin bundles`) and reject prototype keys in `surfaces`.
// Red when: Tokens after `--` are parsed as `--role` in `goodvibes auth`, leading `--` bypasses subcommand validation, `plugin bundles` drops `--`, or `surfaces show toString` resolves Object.prototype.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { CapabilityRefusal } from '@goodvibes/engine/platform/platform/capabilities';
import { ConfigManager, resolveGoodVibesDaemonHome } from '@goodvibes/engine/platform/platform/config';
import { describeOriginPosture } from '@goodvibes/engine/platform/platform/pairing';
import { operatorTokenPath } from '@goodvibes/engine/platform/platform/workspace/daemon-home';
import { applyRuntimeCommandEndpointFlagOverrides, applyRuntimeConfigValue } from '@goodvibes/engine/terminal-shell/cli-config-overrides';
import { parseGoodVibesCli, type CliCommandRuntime } from '@goodvibes/engine/terminal-shell';
import { handleGoodVibesCliCommand } from '../../cli/management.ts';
import { renderPairing, renderRemote } from '../../cli/management-commands.ts';
import { handleSurfacesCommand } from '../../cli/surface-command.ts';
import { handleServiceCommand } from '../../cli/service-command.ts';
import { handleHooksCommand } from '../../cli/hooks-command.ts';
import { handlePluginCommand } from '../../cli/plugin-command.ts';
import { readHiddenPairingCode, runTuiHostCommand } from '../../cli/host-pair-command.ts';
import { metadataCliResult } from '../../cli/metadata.ts';
import { runTuiCompletion, tuiCompletionTable } from '../../cli/completions/generate.ts';
import { openDeepLink } from '../../input/commands/deep-link.ts';
import { deepLinksOf } from '../../input/commands/platform-services-runtime.ts';
import { releaseOf } from '../../input/commands/product-runtime.ts';
import { GistUploadTarget } from '../../export/gist-uploader.ts';
import type { CommandContext } from '../../input/command-registry.ts';
import { beginTuiHostPairing, completeTuiHostPairing, readTuiHostPairing } from '../../runtime/tui-host-credential-store.ts';
import { prepareShellCliRuntime, resolveDoctorCliRoute, resolveSetupCliRoute, resolveStatusCliRoute } from '../../cli/entrypoint.ts';
import { handleDoctorSubcommand } from '../../cli/doctor.ts';
import { wireViewOpeners } from '../../shell/view-openers.ts';
import type { InputHandler } from '../../input/handler.ts';
import type { ShellViews } from '../../views/builtin-views.ts';
import type { ViewPanelAdapter } from '../../views/view-panel-adapter.ts';

function createTuiRuntime(argv: readonly string[], root: string, port?: number): CliCommandRuntime {
  const workingDirectory = join(root, 'workspace');
  const homeDirectory = join(root, 'home');
  const configDir = join(homeDirectory, '.goodvibes', 'tui');
  mkdirSync(workingDirectory, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const configManager = new ConfigManager({
    surfaceRoot: 'tui',
    workingDir: workingDirectory,
    homeDir: homeDirectory,
    configDir,
  });
  if (port !== undefined) {
    applyRuntimeConfigValue(configManager, 'controlPlane.hostMode', 'local');
    applyRuntimeConfigValue(configManager, 'controlPlane.host', '127.0.0.1');
    applyRuntimeConfigValue(configManager, 'controlPlane.port', port);
    const daemonHome = resolveGoodVibesDaemonHome(homeDirectory);
    mkdirSync(daemonHome, { recursive: true });
    writeFileSync(operatorTokenPath(daemonHome), JSON.stringify({ token: 'test-operator-token' }), 'utf8');
  }
  return {
    cli: parseGoodVibesCli(argv),
    configManager,
    workingDirectory,
    homeDirectory,
  };
}

describe('TUI CLI -- literal boundary and prototype-safe surface lookup', () => {
  test('auth add-user enforces POSIX arity across --, accepts literal -- username, and refuses leading -- with exit 2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-auth-dd-'));
    const recorded: Array<{ path: string; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        recorded.push({ path: url.pathname, body });
        return new Response(JSON.stringify({ ok: true, data: { created: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const origLog = console.log;
    console.log = () => {};
    try {
      // Extra positional tokens after `--` are refused with exit 2 and 0 daemon calls (never silently dropped).
      const extraAfterLiteral = createTuiRuntime(['auth', 'add-user', 'bob', '--password', 'secret-pw', '--', '--role', 'admin'], root, server.port);
      const extraRes = await handleGoodVibesCliCommand(extraAfterLiteral);
      expect(extraRes.exitCode).toBe(2);
      expect(recorded).toHaveLength(0);

      // POSIX `--` literal-username control: single positional after `--` is accepted as the literal username with default role.
      const literalUserRes = await handleGoodVibesCliCommand(
        createTuiRuntime(['auth', 'add-user', '--password', 'secret-pw', '--', '--role'], root, server.port),
      );
      expect(literalUserRes.exitCode).toBe(0);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.path).toContain('local_auth.users.create');
      expect(recorded[0]?.body).toEqual({ body: { username: '--role', password: 'secret-pw', roles: ['user'] } });

      // Control: `--role admin` before `--` is still honored.
      const adminRes = await handleGoodVibesCliCommand(
        createTuiRuntime(['auth', 'add-user', 'alice', '--password', 'secret-pw', '--role', 'admin'], root, server.port),
      );
      expect(adminRes.exitCode).toBe(0);
      expect(recorded).toHaveLength(2);
      expect(recorded[1]?.body).toEqual({ body: { username: 'alice', password: 'secret-pw', roles: ['admin'] } });

      const leadingDash = await handleGoodVibesCliCommand(createTuiRuntime(['auth', '--', 'status'], root, server.port));
      expect(leadingDash.exitCode).toBe(2);
    } finally {
      console.log = origLog;
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('surfaces rejects Object.prototype keys and plugin bundles preserves -- for dash-prefixed targets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-surface-dd-'));
    try {
      const protoRes = await handleSurfacesCommand(createTuiRuntime(['surfaces', 'show', 'toString'], root));
      expect(protoRes.exitCode).toBe(2);
      expect(protoRes.output).toContain('Unknown surface: toString');

      const bundleRes = await handlePluginCommand(createTuiRuntime(['plugin', 'bundles', 'browse', '--', '-missing-index.json'], root));
      expect(bundleRes.exitCode).toBe(1);
      expect(bundleRes.output).toContain("'-missing-index.json'");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R10: auth boolean flag, -- subcommand refusal, plugin relative --working-dir paths, and pair --json/--non-interactive', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r10-'));
    const recordedAuth: Array<Record<string, unknown>> = [];
    let postureMode: 'thisMachine' | 'noWebUi' = 'thisMachine';
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (url.pathname.includes('local_auth.users.create')) {
          recordedAuth.push(body);
          return Response.json({ ok: true, data: { created: true } });
        }
        if (url.pathname.includes('pairing.posture.get')) {
          if (postureMode === 'noWebUi') {
            return Response.json({ error: 'origin unknown', code: 'ORIGIN_UNKNOWN' }, { status: 400 });
          }
          return Response.json({
            posture: {
              ...describeOriginPosture(url.origin),
              reach: { otherDevices: false, reason: 'loopback only', fix: 'serve to LAN' },
            },
          });
        }
        if (url.pathname.includes('pairing.handoff.create')) {
          return Response.json({
            token: { id: 'tok-1', name: 'my-device', token: 'secret-pair-tok', createdAt: 1 },
            offers: [],
            fragment: '#pair=secret-pair-tok',
            deepLink: `${url.origin}/#pair=secret-pair-tok`,
          });
        }
        return Response.json({ ok: true, data: {} });
      },
    });
    const origLog = console.log;
    console.log = () => {};
    try {
      // 1. auth add-user --password-stdin <username> does not swallow username.
      const authRes = await handleGoodVibesCliCommand(
        createTuiRuntime(['auth', 'add-user', '--password', 'pw-123', '--password-stdin', 'carol'], root, server.port),
      );
      expect(authRes.exitCode).toBe(0);
      expect(recordedAuth).toEqual([{ body: { username: 'carol', password: 'pw-123', roles: ['user'] } }]);

      // 2. Leading `--` subcommands refuse with exit 2 across surfaces, service, hooks, remote.
      expect((await handleSurfacesCommand(createTuiRuntime(['surfaces', '--', 'enable', 'web'], root))).exitCode).toBe(2);
      expect((await handleServiceCommand(createTuiRuntime(['service', '--', 'status'], root))).exitCode).toBe(2);
      expect((await handleHooksCommand(createTuiRuntime(['hooks', '--', 'validate'], root))).exitCode).toBe(2);
      expect((await renderRemote(createTuiRuntime(['remote', '--', 'discover'], root), 'remote')).exitCode).toBe(2);

      // 3. Relative paths in plugin init, plugin validate, and plugin bundles browse resolve against runtime.workingDirectory.
      const initRuntime = createTuiRuntime(['plugin', 'init', 'demo-plug', 'rel-plug', '--json'], root);
      const initRes = await handlePluginCommand(initRuntime);
      expect(initRes.exitCode).toBe(0);
      expect(existsSync(join(initRuntime.workingDirectory, 'rel-plug', 'manifest.json'))).toBe(true);

      const valRes = await handlePluginCommand(createTuiRuntime(['plugin', 'validate', 'rel-plug', '--json'], root));
      expect(valRes.exitCode).toBe(0);
      expect(JSON.parse(valRes.output)).toMatchObject({ ok: true, path: join(initRuntime.workingDirectory, 'rel-plug') });

      const defaultInitRes = await handlePluginCommand(createTuiRuntime(['plugin', 'init', 'loaded-plug', '--json'], root));
      expect(defaultInitRes.exitCode).toBe(0);
      const valLoadedRes = await handlePluginCommand(createTuiRuntime(['plugin', 'validate', '.goodvibes/plugins/loaded-plug', '--json'], root));
      expect(valLoadedRes.exitCode).toBe(0);
      expect(JSON.parse(valLoadedRes.output)).toMatchObject({ ok: true, loadedFromHere: true });

      writeFileSync(join(initRuntime.workingDirectory, 'rel-index.json'), JSON.stringify({ version: 1, bundles: [] }), 'utf8');
      const browseRes = await handlePluginCommand(createTuiRuntime(['plugin', 'bundles', 'browse', 'rel-index.json', '--json'], root));
      expect(browseRes.exitCode).toBe(0);
      expect(JSON.parse(browseRes.output)).toMatchObject({ version: 1, bundles: [] });

      // 4. goodvibes pair --json --non-interactive emits structured JSON on success and on readiness none without prompting.
      postureMode = 'thisMachine';
      const pairOk = await renderPairing(createTuiRuntime(['pair', '--name', 'my-device', '--json', '--non-interactive'], root, server.port));
      expect(pairOk.exitCode).toBe(0);
      expect(JSON.parse(pairOk.output)).toEqual({
        ok: true,
        link: `http://127.0.0.1:${server.port}/#pair=secret-pair-tok`,
        tokenName: 'my-device',
        tokenId: 'tok-1',
        forThisMachine: true,
      });

      postureMode = 'noWebUi';
      const pairFail = await renderPairing(createTuiRuntime(['pair', '--json', '--non-interactive'], root, server.port));
      expect(pairFail.exitCode).toBe(1);
      expect(JSON.parse(pairFail.output)).toMatchObject({ ok: false, kind: 'pairing_failed' });
    } finally {
      console.log = origLog;
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R11: options before subcommand route cleanly in TUI auth and plugin/bundles', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r11-'));
    const recordedAuth: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (url.pathname.includes('local_auth.users.create')) {
          recordedAuth.push(body);
          return Response.json({ ok: true, data: { created: true } });
        }
        return Response.json({ ok: true, data: {} });
      },
    });
    const origLog = console.log;
    console.log = () => {};
    try {
      // 1. auth: --role and --password before add-user.
      const authBefore = await handleGoodVibesCliCommand(
        createTuiRuntime(['auth', '--role', 'admin', '--password', 'secret-pw', 'add-user', 'dave'], root, server.port),
      );
      expect(authBefore.exitCode).toBe(0);
      expect(recordedAuth).toEqual([{ body: { username: 'dave', password: 'secret-pw', roles: ['admin'] } }]);

      // Leading `--` after option still refuses with exit 2.
      const authLeadingDash = await handleGoodVibesCliCommand(
        createTuiRuntime(['auth', '--role', 'admin', '--', 'add-user', 'eve'], root, server.port),
      );
      expect(authLeadingDash.exitCode).toBe(2);

      // 2. plugin: --yes before install, --ref before git spec, and --sha256 before bundles/install.
      const plugYes = await handlePluginCommand(createTuiRuntime(['plugin', '--yes', 'install', 'not-a-git-spec', '--json'], root));
      expect(plugYes.exitCode).toBe(2);
      expect(plugYes.output).not.toContain('Usage: goodvibes plugin install');

      const plugRef = await handlePluginCommand(createTuiRuntime(['plugin', 'install', '--ref', 'main', 'git:invalid-url', '--json'], root));
      expect(plugRef.exitCode).toBe(2);
      expect(plugRef.output).toContain('git:invalid-url');
      expect(plugRef.output).not.toContain('"main"');

      const bundleFlagBeforeSub = await handlePluginCommand(
        createTuiRuntime(['plugin', 'bundles', '--sha256', 'a'.repeat(64), 'install', 'missing-bundle.json', '--json'], root),
      );
      expect(bundleFlagBeforeSub.exitCode).toBe(1);
      expect(bundleFlagBeforeSub.output).toContain('missing-bundle.json');

      const bundleFlagBeforeBundles = await handlePluginCommand(
        createTuiRuntime(['plugin', '--sha256', 'a'.repeat(64), 'bundles', 'install', 'missing-bundle.json', '--json'], root),
      );
      expect(bundleFlagBeforeBundles.exitCode).toBe(1);
      expect(bundleFlagBeforeBundles.output).toContain('missing-bundle.json');
    } finally {
      console.log = origLog;
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R12: --ssh setup guard, host-pair flag order + help anywhere, and remote/bridge/doctor unknown subcommand refusals', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r12-'));
    try {
      // 1. Finding 4: --ssh allowed for bare `setup`, refused for `setup status` or `setup -- status`.
      expect(parseGoodVibesCli(['--ssh', 'user@example.com', 'setup']).errors).toEqual([]);
      expect(parseGoodVibesCli(['--ssh', 'user@example.com', 'setup', 'status']).errors.join('\n')).toContain('--ssh is only supported in interactive sessions');
      expect(parseGoodVibesCli(['--ssh', 'user@example.com', 'setup', '--', 'status']).errors.join('\n')).toContain('--ssh is only supported in interactive sessions');

      // 2. Finding 5.11: host-pair checks --help/-h anywhere first and allows flags before pair/unpair.
      const roots = { homeDirectory: join(root, 'home'), defaultWorkingDirectory: join(root, 'workspace') };
      mkdirSync(roots.homeDirectory, { recursive: true });
      mkdirSync(roots.defaultWorkingDirectory, { recursive: true });
      const lines: string[] = [];
      const terminal = {
        interactive: false,
        write: (text: string) => { lines.push(text); },
        question: async () => '',
      };
      expect(await runTuiHostCommand(['pair', '--url', 'https://host.example', '--help'], roots, terminal)).toBe(0);
      expect(lines.at(-1)).toContain('Usage: goodvibes host pair');
      expect(await runTuiHostCommand(['--url', 'https://host.example', '-h'], roots, terminal)).toBe(0);

      lines.length = 0;
      const pairBefore = await runTuiHostCommand(['--url', 'https://host.example', '--name', 'Desk', 'pair'], roots, terminal);
      expect(pairBefore).toBe(2);
      // Reaches non-interactive refusal rather than Usage, proving --url and --name before `pair` parsed cleanly.
      expect(lines.at(-1)).toContain('Pairing with a sign-in code is typed in a terminal');

      lines.length = 0;
      const unpairBefore = await runTuiHostCommand(['--url', 'https://host.example', 'unpair'], roots, terminal);
      expect([0, 1]).toContain(unpairBefore);
      expect(lines.at(-1)).not.toContain('Usage: goodvibes host pair');

      // `--name` is still rejected for unpair regardless of order.
      expect(await runTuiHostCommand(['--name', 'Desk', 'unpair'], roots, terminal)).toBe(2);

      // 3. Finding 6: renderRemote refuses any arg on bridge and anything other than bare or single `discover` on remote.
      expect((await renderRemote(createTuiRuntime(['bridge', 'discover'], root), 'bridge')).exitCode).toBe(2);
      expect((await renderRemote(createTuiRuntime(['bridge', '--', 'extra'], root), 'bridge')).exitCode).toBe(2);
      expect((await renderRemote(createTuiRuntime(['remote', 'bogus'], root), 'remote')).exitCode).toBe(2);
      expect((await renderRemote(createTuiRuntime(['remote', 'discover', 'extra'], root), 'remote')).exitCode).toBe(2);
      expect((await renderRemote(createTuiRuntime(['remote', 'discover', '--', 'extra'], root), 'remote')).exitCode).toBe(2);

      // 4. Finding 6: doctor refuses unknown subcommands with usage route while keeping bare and explain/routing/hooks.
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor']))).toEqual({ kind: 'status' });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', '--strict']))).toEqual({ kind: 'status' });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'routing']))).toEqual({ kind: 'subcommand', subcommand: 'routing', args: [] });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'bogus']))).toMatchObject({ kind: 'usage' });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', '--', 'routing']))).toMatchObject({ kind: 'usage' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R13: TUI setup, status, listener, control-plane, web, service, and hooks refuse unknown subcommands and trailing args with exit 2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r13-'));
    const origLog = console.log;
    console.log = () => {};
    try {
      // 1. Finding 2: setup allows bare or single `status` with no literal args; refuses unknown/trailing/literal args.
      expect(resolveSetupCliRoute(parseGoodVibesCli(['setup']))).toEqual({ kind: 'interactive' });
      expect(resolveSetupCliRoute(parseGoodVibesCli(['setup', 'status']))).toEqual({ kind: 'status' });
      expect(resolveSetupCliRoute(parseGoodVibesCli(['setup', 'bogus']))).toMatchObject({ kind: 'usage' });
      expect(resolveSetupCliRoute(parseGoodVibesCli(['setup', 'status', 'extra']))).toMatchObject({ kind: 'usage' });
      expect(resolveSetupCliRoute(parseGoodVibesCli(['setup', '--', 'status']))).toMatchObject({ kind: 'usage' });
      expect(resolveSetupCliRoute(parseGoodVibesCli(['setup', 'status', '--', 'extra']))).toMatchObject({ kind: 'usage' });

      // 2. Finding 3: status refuses any extra positional or literal args while keeping bare and --json.
      expect(resolveStatusCliRoute(parseGoodVibesCli(['status']))).toEqual({ kind: 'status' });
      expect(resolveStatusCliRoute(parseGoodVibesCli(['status', '--json']))).toEqual({ kind: 'status' });
      expect(resolveStatusCliRoute(parseGoodVibesCli(['status', 'bogus']))).toMatchObject({ kind: 'usage' });
      expect(resolveStatusCliRoute(parseGoodVibesCli(['status', '--', 'bogus']))).toMatchObject({ kind: 'usage' });

      // 3. Finding 3: listener, control-plane, web refuse unknown subcommands and trailing/literal args with exit 2.
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['listener', 'bogus'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['listener', 'test', 'extra'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['listener', '--', 'test'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['listener', 'test', '--', 'extra'], root))).exitCode).toBe(2);
      expect([0, 1]).toContain((await handleGoodVibesCliCommand(createTuiRuntime(['listener'], root))).exitCode);
      expect([0, 1]).toContain((await handleGoodVibesCliCommand(createTuiRuntime(['listener', 'test'], root))).exitCode);

      expect((await handleGoodVibesCliCommand(createTuiRuntime(['control-plane', 'bogus'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['control-plane', 'status', 'extra'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['control-plane', '--', 'status'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['control-plane', 'status', '--', 'extra'], root))).exitCode).toBe(2);
      expect([0, 1]).toContain((await handleGoodVibesCliCommand(createTuiRuntime(['control-plane'], root))).exitCode);
      expect([0, 1]).toContain((await handleGoodVibesCliCommand(createTuiRuntime(['control-plane', 'status'], root))).exitCode);

      expect((await handleGoodVibesCliCommand(createTuiRuntime(['web', 'bogus'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['web', '--', 'bogus'], root))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['web'], root))).exitCode).toBe(0);

      // 4. Finding 3: service and hooks refuse trailing positional or literal args after valid subcommands.
      expect((await handleServiceCommand(createTuiRuntime(['service', 'status', 'extra'], root))).exitCode).toBe(2);
      expect((await handleServiceCommand(createTuiRuntime(['service', 'status', '--', 'extra'], root))).exitCode).toBe(2);
      expect((await handleServiceCommand(createTuiRuntime(['service', 'bogus'], root))).exitCode).toBe(2);

      expect((await handleHooksCommand(createTuiRuntime(['hooks', 'validate', 'extra'], root))).exitCode).toBe(2);
      expect((await handleHooksCommand(createTuiRuntime(['hooks', 'validate', '--', 'extra'], root))).exitCode).toBe(2);
      expect((await handleHooksCommand(createTuiRuntime(['hooks', 'bogus'], root))).exitCode).toBe(2);
      expect((await handleHooksCommand(createTuiRuntime(['hooks', 'validate'], root))).exitCode).toBe(0);
    } finally {
      console.log = origLog;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R14: TUI pair, doctor routing|hooks, and auth zero-arg subcommands refuse unexpected args with exit 2 without touching daemon', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r14-'));
    const recordedPaths: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        recordedPaths.push(url.pathname);
        if (url.pathname.includes('pairing.posture.get')) {
          return Response.json({
            posture: {
              ...describeOriginPosture(url.origin),
              reach: { otherDevices: false, reason: 'loopback only', fix: 'serve to LAN' },
            },
          });
        }
        if (url.pathname.includes('pairing.handoff.create')) {
          return Response.json({
            token: { id: 'tok-r14', name: 'my-phone', token: 'secret-tok', createdAt: 1 },
            offers: [],
            fragment: '#pair=secret-tok',
            deepLink: `${url.origin}/#pair=secret-tok`,
          });
        }
        return Response.json({ ok: true, data: { users: [], sessions: [] } });
      },
    });
    const origLog = console.log;
    console.log = () => {};
    try {
      // 1. Finding 4: pair refuses unexpected positional, literal, duplicate, or empty --name args before any daemon RPC.
      for (const badArgv of [
        ['pair', 'extra'],
        ['pair', '--', 'extra'],
        ['pair', '--', '--name', 'phone'],
        ['pair', '--name', 'a', '--name', 'b'],
        ['pair', '--name', ''],
        ['pair', '--name='],
        ['pair', '--name', 'phone', 'extra'],
      ]) {
        const res = await renderPairing(createTuiRuntime(['--json', ...badArgv], root, server.port));
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
      }
      expect(recordedPaths).toEqual([]);

      // Control: valid `pair --name=my-phone` succeeds.
      const pairOk = await renderPairing(createTuiRuntime(['pair', '--name=my-phone', '--json', '--non-interactive'], root, server.port));
      expect(pairOk.exitCode).toBe(0);
      expect(recordedPaths.length).toBeGreaterThan(0);

      // 2. Finding 5a: doctor routing and doctor hooks refuse trailing positional and `--` literal args.
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'routing', 'extra']))).toMatchObject({ kind: 'usage' });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'routing', '--', 'extra']))).toMatchObject({ kind: 'usage' });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'hooks', 'extra']))).toMatchObject({ kind: 'usage' });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'hooks', '--', 'extra']))).toMatchObject({ kind: 'usage' });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'routing']))).toEqual({ kind: 'subcommand', subcommand: 'routing', args: [] });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'hooks']))).toEqual({ kind: 'subcommand', subcommand: 'hooks', args: [] });
      expect(resolveDoctorCliRoute(parseGoodVibesCli(['doctor', 'explain', 'exec', 'ls']))).toEqual({ kind: 'subcommand', subcommand: 'explain', args: ['exec', 'ls'] });

      const baseRuntime = createTuiRuntime(['doctor', 'routing'], root);
      expect((await handleDoctorSubcommand({
        subcommand: 'routing',
        args: ['extra'],
        configManager: baseRuntime.configManager,
        workingDirectory: baseRuntime.workingDirectory,
        homeDirectory: baseRuntime.homeDirectory,
      }))?.exitCode).toBe(2);
      expect((await handleDoctorSubcommand({
        subcommand: 'hooks',
        args: ['extra'],
        configManager: baseRuntime.configManager,
        workingDirectory: baseRuntime.workingDirectory,
        homeDirectory: baseRuntime.homeDirectory,
      }))?.exitCode).toBe(2);

      // 3. Finding 5b: auth status|list|users|sessions|clear-bootstrap refuse trailing/literal args and unexpected flags before any daemon call.
      recordedPaths.length = 0;
      for (const badAuth of [
        ['auth', 'status', 'extra'],
        ['auth', 'status', '--', 'extra'],
        ['auth', 'list', 'extra'],
        ['auth', 'users', 'extra'],
        ['auth', 'sessions', '--', 'extra'],
        ['auth', 'clear-bootstrap', 'extra'],
        ['auth', 'clear-bootstrap', '--', 'extra'],
        ['auth', '--role', 'admin'],
        ['auth', 'status', '--password', 'secret'],
        ['auth', 'clear-bootstrap', '--password-stdin'],
      ]) {
        const res = await handleGoodVibesCliCommand(createTuiRuntime(badAuth, root, server.port));
        expect(res.exitCode).toBe(2);
      }
      expect(recordedPaths).toEqual([]);

      // Control: bare `auth status` and POSIX `--` single literal username succeed; extra positionals after `--` exit 2.
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['auth', 'status'], root, server.port))).exitCode).toBe(0);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['auth', 'add-user', 'bob', '--password', 'pw', '--', '--role', 'admin'], root, server.port))).exitCode).toBe(2);
      expect((await handleGoodVibesCliCommand(createTuiRuntime(['auth', 'add-user', '--password', 'pw', '--', '--role'], root, server.port))).exitCode).toBe(0);
    } finally {
      console.log = origLog;
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R15: TUI plugin strict flags/--ref wiring, pair --host/--port target resolution, and doctor explain / auth --json usage refusals', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r15-'));
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.includes('pairing.posture.get')) {
          return Response.json({
            posture: {
              ...describeOriginPosture(url.origin),
              reach: { otherDevices: false, reason: 'loopback only', fix: 'serve to LAN' },
            },
          });
        }
        if (url.pathname.includes('pairing.handoff.create')) {
          return Response.json({
            token: { id: 'tok-r15', name: 'r15-device', token: 'secret-r15-tok', createdAt: 1 },
            offers: [],
            fragment: '#pair=secret-r15-tok',
            deepLink: `${url.origin}/#pair=secret-r15-tok`,
          });
        }
        return Response.json({ ok: true, data: {} });
      },
    });
    const origLog = console.log;
    const logs: string[] = [];
    console.log = (line: unknown) => { logs.push(String(line)); };

    const repoDir = join(root, 'plugin-repo');
    mkdirSync(repoDir, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    writeFileSync(join(repoDir, 'manifest.json'), JSON.stringify({ name: 'r15-plug', version: '1.0.0', description: 'main', main: 'index.js' }, null, 2));
    writeFileSync(join(repoDir, 'index.js'), 'export function init() {}\n');
    expect(Bun.spawnSync(['git', '-C', repoDir, 'init', '-q'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'add', '.'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'commit', '-q', '-m', 'v1'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'checkout', '-q', '-b', 'feat-r15'], { env: gitEnv }).exitCode).toBe(0);
    writeFileSync(join(repoDir, 'manifest.json'), JSON.stringify({ name: 'r15-plug', version: '2.0.0', description: 'branch', main: 'index.js' }, null, 2));
    expect(Bun.spawnSync(['git', '-C', repoDir, 'add', '.'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'commit', '-q', '-m', 'v2'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'checkout', '-q', '-'], { env: gitEnv }).exitCode).toBe(0);

    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey = process.env.GIT_CONFIG_KEY_0;
    const prevVal = process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = `url.${repoDir}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = 'https://plugin-r15.invalid/demo.git';

    try {
      // 1. Finding 2: plugin install wires --ref, refuses --sha256, conflicts, duplicates, unknown flags, and excess positionals.
      const refPreview = await handlePluginCommand(
        createTuiRuntime(['plugin', 'install', 'git:https://plugin-r15.invalid/demo.git', '--ref', 'feat-r15', '--json'], root),
      );
      expect(refPreview.exitCode).toBe(2); // confirmation required preview
      expect(JSON.parse(refPreview.output)).toMatchObject({ status: 'confirmation_required', version: '2.0.0', ref: 'feat-r15' });

      const conflictRef = await handlePluginCommand(
        createTuiRuntime(['plugin', 'install', 'git:https://plugin-r15.invalid/demo.git@v1', '--ref', 'feat-r15', '--json'], root),
      );
      expect(conflictRef.exitCode).toBe(2);
      expect(JSON.parse(conflictRef.output)).toMatchObject({ ok: false, code: 'conflicting_ref' });

      const sha256Refused = await handlePluginCommand(
        createTuiRuntime(['plugin', 'install', 'git:https://plugin-r15.invalid/demo.git', '--sha256', 'a'.repeat(64), '--json'], root),
      );
      expect(sha256Refused.exitCode).toBe(2);
      expect(JSON.parse(sha256Refused.output)).toMatchObject({ ok: false, code: 'usage' });
      expect(sha256Refused.output).toContain('plugin bundles install');

      for (const badPlugin of [
        ['plugin', 'install', 'git:https://plugin-r15.invalid/demo.git', 'extra', '--json'],
        ['plugin', 'install', '--ref', 'a', '--ref', 'b', 'git:https://plugin-r15.invalid/demo.git', '--json'],
        ['plugin', 'init', 'demo-plug', 'dir-a', 'extra', '--json'],
        ['plugin', 'init', 'demo-plug', '--ref', 'main', '--json'],
        ['plugin', 'validate', '.', 'extra', '--json'],
        ['plugin', 'validate', '.', '--sha256', 'a'.repeat(64), '--json'],
        ['plugin', 'verify', 'demo-plug', 'extra', '--json'],
        ['plugin', 'capabilities', 'demo-plug', '--ref', 'main', '--json'],
        ['plugin', 'trust', 'demo-plug', 'limited', '--sha256', 'a'.repeat(64), '--json'],
      ]) {
        const res = await handlePluginCommand(createTuiRuntime(badPlugin, root));
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(res.output)).toMatchObject({ ok: false, code: 'usage' });
      }

      // 2. Finding 3: TUI pair --host/--port does not mutate controlPlane.* and resolves target daemon via resolveRemoteDaemonTarget.
      const pairRt = createTuiRuntime(['pair', '--port', String(server.port), '--json', '--non-interactive'], root, 1);
      expect(applyRuntimeCommandEndpointFlagOverrides(pairRt.configManager, 'pair', pairRt.cli.flags)).toEqual([]);
      expect(pairRt.configManager.get('controlPlane.port')).toBe(1);
      const pairByPort = await renderPairing(pairRt);
      expect(pairByPort.exitCode).toBe(0);
      expect(JSON.parse(pairByPort.output)).toMatchObject({ ok: true, link: `http://127.0.0.1:${server.port}/#pair=secret-r15-tok` });

      const pairSchemeless = await renderPairing(createTuiRuntime(['pair', '--host', '10.0.0.7', '--json'], root, server.port));
      expect(pairSchemeless.exitCode).toBe(2);
      expect(JSON.parse(pairSchemeless.output)).toMatchObject({ ok: false, kind: 'usage', code: 'invalid-host' });

      // 3. Finding 5: TUI doctor explain --json (0 args) and auth ... --json usage refusals emit valid JSON.
      const explainZero = await handleDoctorSubcommand({
        subcommand: 'explain',
        args: [],
        configManager: pairRt.configManager,
        workingDirectory: pairRt.workingDirectory,
        homeDirectory: pairRt.homeDirectory,
        outputFormat: 'json',
      });
      expect(explainZero?.exitCode).toBe(2);
      expect(JSON.parse(explainZero!.output)).toEqual({
        ok: false,
        kind: 'usage',
        error: 'Usage: goodvibes doctor explain <tool-name | shell command>',
      });

      logs.length = 0;
      const authBadJson = await handleGoodVibesCliCommand(createTuiRuntime(['auth', 'status', 'extra', '--json'], root, server.port));
      expect(authBadJson.exitCode).toBe(2);
      expect(JSON.parse(logs.at(-1)!)).toEqual({
        ok: false,
        kind: 'usage',
        error: 'Usage: goodvibes auth status',
      });
    } finally {
      if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = prevCount;
      if (prevKey === undefined) delete process.env.GIT_CONFIG_KEY_0; else process.env.GIT_CONFIG_KEY_0 = prevKey;
      if (prevVal === undefined) delete process.env.GIT_CONFIG_VALUE_0; else process.env.GIT_CONFIG_VALUE_0 = prevVal;
      console.log = origLog;
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R16 C-2/C-4/C-5: host --url overrides daemon.connectedHost.url, surfaces enforces arity + --json, and auth enforces strict flags/arity + --json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r16-'));
    const hostAHits: string[] = [];
    const hostBHits: Array<{ path: string; auth: string | null }> = [];
    let authMode: 'ok' | 'waiting' | 'refused' | 'not-found' = 'ok';
    const authCalls: Array<{ path: string; body: Record<string, unknown> }> = [];

    const pairedAuthReply = (principalId: string) => ({
      authenticated: true,
      authMode: 'shared-token',
      tokenPresent: true,
      authorizationHeaderPresent: true,
      sessionCookiePresent: false,
      principalId,
      principalKind: 'token',
      credential: 'device-token',
      admin: true,
      scopes: ['read:work-ledger', 'write:work-ledger'],
      roles: ['admin'],
    });
    const hostA = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        hostAHits.push(new URL(req.url).pathname);
        return Response.json(pairedAuthReply('pairing:tok-a'));
      },
    });
    const hostB = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        hostBHits.push({ path: url.pathname, auth: req.headers.get('authorization') });
        if (url.pathname === '/api/control-plane/auth' || url.pathname.includes('control.auth.current')) {
          return Response.json(pairedAuthReply('pairing:tok-b-new'));
        }
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        authCalls.push({ path: url.pathname, body });
        if (authMode === 'waiting') {
          return Response.json({ ok: false, error: 'Answer it in Waiting for you to continue.', code: 'APPROVAL_REQUIRED' }, { status: 403 });
        }
        if (authMode === 'refused') {
          return Response.json({ ok: false, error: 'daemon refused auth read', code: 'FORBIDDEN' }, { status: 403 });
        }
        if (url.pathname.includes('local_auth.status')) {
          return Response.json({
            users: [{ username: 'alice', roles: ['admin'] }],
            sessions: [{ id: 'sess-1', username: 'alice', expiresAt: 1_900_000_000_000 }],
          });
        }
        if (url.pathname.includes('local_auth.users.delete')) {
          return Response.json({ deleted: authMode !== 'not-found' });
        }
        if (url.pathname.includes('local_auth.bootstrap.delete')) {
          return Response.json({ removed: true });
        }
        return Response.json({ ok: true });
      },
    });

    const origLog = console.log;
    const logs: string[] = [];
    console.log = (line: unknown) => { logs.push(String(line)); };

    try {
      // --- C-2: goodvibes host pair/unpair --url overrides daemon.connectedHost.url ---
      const hostAUrl = `http://127.0.0.1:${hostA.port}`;
      const hostBUrl = `http://127.0.0.1:${hostB.port}`;
      const homeDirectory = join(root, 'c2-home');
      const defaultWorkingDirectory = join(root, 'c2-work');
      const tuiConfigDir = join(homeDirectory, '.goodvibes', 'tui');
      mkdirSync(defaultWorkingDirectory, { recursive: true });
      mkdirSync(tuiConfigDir, { recursive: true });
      writeFileSync(
        join(tuiConfigDir, 'settings.json'),
        JSON.stringify({ daemon: { connectedHost: { url: hostAUrl } } }, null, 2),
        'utf8',
      );

      // Seed pairings for both Host A and Host B.
      const seedA = await beginTuiHostPairing(homeDirectory, hostAUrl, { attemptId: 'att-a', name: 'HostA', startedAt: 1 });
      expect(seedA.status).toBe('begun');
      expect((await completeTuiHostPairing(homeDirectory, hostAUrl, 'att-a', { token: 'gvp_' + 'a'.repeat(20), tokenId: 'tok-a', name: 'HostA', createdAt: 2 })).status).toBe('paired');
      const seedB = await beginTuiHostPairing(homeDirectory, hostBUrl, { attemptId: 'att-b', name: 'HostB', startedAt: 1 });
      expect(seedB.status).toBe('begun');
      expect((await completeTuiHostPairing(homeDirectory, hostBUrl, 'att-b', { token: 'gvp_' + 'b'.repeat(20), tokenId: 'tok-b', name: 'HostB', createdAt: 2 })).status).toBe('paired');

      const c2Writes: string[] = [];
      const unpairExit = await runTuiHostCommand(
        ['unpair', '--url', hostBUrl],
        { homeDirectory, defaultWorkingDirectory },
        { interactive: false, write: (text) => { c2Writes.push(text); }, question: async () => '' },
      );
      expect(unpairExit).toBe(0);
      expect(c2Writes.join('\n')).toContain(`Host: ${hostBUrl}`);
      expect(readTuiHostPairing(homeDirectory, hostBUrl).status).toBe('missing');
      expect(readTuiHostPairing(homeDirectory, hostAUrl).status).toBe('paired');

      // Pairing with --url hostBUrl sends the sign-in code to Host B only, never Host A.
      const pairCode = `gvp_${'r16paircode'.repeat(2)}`;
      c2Writes.length = 0;
      const pairExit = await runTuiHostCommand(
        ['pair', '--url', hostBUrl, '--name', 'Desk'],
        { homeDirectory, defaultWorkingDirectory },
        { interactive: true, write: (text) => { c2Writes.push(text); }, question: async () => pairCode },
      );
      expect(pairExit).toBe(0);
      expect(hostAHits).toEqual([]);
      expect(hostBHits.some((hit) => hit.path === '/api/control-plane/auth' && hit.auth === `Bearer ${pairCode}`)).toBe(true);
      expect(readTuiHostPairing(homeDirectory, hostBUrl).status).toBe('paired');

      // --- C-4: surfaces --json + arity enforcement ---
      for (const badSurface of [
        ['surfaces', 'show', '--json'],
        ['surfaces', 'show', 'web', 'extra', '--json'],
        ['surfaces', 'list', 'extra', '--json'],
        ['surfaces', 'status', 'extra', '--json'],
        ['surfaces', 'check', 'web', 'extra', '--json'],
        ['surfaces', 'enable', 'slack', 'extra', '--json'],
        ['surfaces', 'disable', 'web', 'extra', '--json'],
        ['surfaces', 'show', 'toString', '--json'],
        ['surfaces', '--json', '--', 'enable', 'slack'],
        ['surfaces', 'bogus', '--json'],
      ]) {
        const rt = createTuiRuntime(badSurface, root);
        const beforeWeb = rt.configManager.get('web.enabled');
        const beforeSlack = rt.configManager.get('surfaces.slack.enabled');
        const res = await handleSurfacesCommand(rt);
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
        expect(rt.configManager.get('web.enabled')).toBe(beforeWeb);
        expect(rt.configManager.get('surfaces.slack.enabled')).toBe(beforeSlack);
      }

      // Test invalid endpoint flag refusal under --json (using unreachable local port 1 so no live host daemon is contacted).
      const badPortRt = createTuiRuntime(['surfaces', 'enable', 'web', '--json'], root, 1);
      const badPortRuntime: CliCommandRuntime = {
        ...badPortRt,
        cli: { ...badPortRt.cli, flags: { ...badPortRt.cli.flags, port: 99_999 } },
      };
      const badPortFlag = await handleSurfacesCommand(badPortRuntime);
      expect(badPortFlag.exitCode).toBe(2);
      expect(JSON.parse(badPortFlag.output)).toMatchObject({ ok: false, kind: 'usage' });

      // Test enable/disable --json success (offline local fallback on unreachable port 1).
      const enableWebJson = await handleSurfacesCommand(createTuiRuntime(['surfaces', 'enable', 'web', '--hostname', '127.0.0.1', '--json'], root, 1));
      expect(enableWebJson.exitCode).toBe(0);
      expect(JSON.parse(enableWebJson.output)).toMatchObject({ ok: true, action: 'enable', surface: 'web', enabled: true });

      const disableWebJson = await handleSurfacesCommand(createTuiRuntime(['surfaces', 'disable', 'web', '--json'], root, 1));
      expect(disableWebJson.exitCode).toBe(0);
      expect(JSON.parse(disableWebJson.output)).toMatchObject({ ok: true, action: 'disable', surface: 'web', enabled: false });

      // Test daemon-refused settings write emits valid structured JSON (never plain text appended to JSON).
      authMode = 'refused';
      const refusedSurface = await handleSurfacesCommand(createTuiRuntime(['surfaces', 'enable', 'web', '--hostname', '127.0.0.1', '--json'], root, hostB.port));
      expect(refusedSurface.exitCode).toBe(1);
      expect(JSON.parse(refusedSurface.output)).toMatchObject({ ok: false, kind: 'surface_failed', surface: 'web' });
      authMode = 'ok';

      // --- C-5: auth --json on failures/mutations + strict flags & arity ---
      authCalls.length = 0;
      for (const badAuth of [
        ['auth', 'delete-user', 'alice', 'bob', '--json'],
        ['auth', 'delete-user', 'alice', '--role', 'admin', '--json'],
        ['auth', 'delete-user', 'alice', '--password', 'pw', '--json'],
        ['auth', 'delete-user', 'alice', '--password-stdin', '--json'],
        ['auth', 'revoke-session', 'sess-1', 'extra', '--json'],
        ['auth', 'revoke-session', 'sess-1', '--password', 'pw', '--json'],
        ['auth', 'revoke-session', 'sess-1', '--role', 'admin', '--json'],
        ['auth', 'revoke-sessions', 'alice', 'bob', '--json'],
        ['auth', 'revoke-sessions', 'alice', '--role', 'admin', '--json'],
        ['auth', 'rotate-password', 'alice', 'extra', '--password', 'pw', '--json'],
        ['auth', 'rotate-password', 'alice', '--password', 'pw', '--role', 'admin', '--json'],
        ['auth', 'add-user', 'bob', 'extra', '--password', 'pw', '--json'],
      ]) {
        logs.length = 0;
        const res = await handleGoodVibesCliCommand(createTuiRuntime(badAuth, root, hostB.port));
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, kind: 'usage' });
      }
      // Unknown --* flags before -- are rejected both by the parser and directly inside renderAuth.
      expect(parseGoodVibesCli(['auth', 'add-user', 'bob', '--password', 'pw', '--bogus', '--json']).errors.length).toBeGreaterThan(0);
      for (const directCommandArgs of [
        ['add-user', 'bob', '--password', 'pw', '--bogus'],
        ['rotate-password', 'alice', '--password', 'pw', '--bogus'],
        ['delete-user', 'alice', '--bogus'],
      ]) {
        logs.length = 0;
        const baseRt = createTuiRuntime(['auth', '--json'], root, hostB.port);
        const directRt: CliCommandRuntime = {
          ...baseRt,
          cli: { ...baseRt.cli, commandArgs: directCommandArgs, literalArgs: [] },
        };
        const res = await handleGoodVibesCliCommand(directRt);
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, kind: 'usage' });
      }
      expect(authCalls).toEqual([]);

      // Daemon refusal / Waiting-for-you failures emit structured JSON with exitCode 1 and 3.
      authMode = 'refused';
      logs.length = 0;
      const statusRefused = await handleGoodVibesCliCommand(createTuiRuntime(['auth', 'status', '--json'], root, hostB.port));
      expect(statusRefused.exitCode).toBe(1);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, kind: 'auth_failed', exitCode: 1 });

      authMode = 'waiting';
      logs.length = 0;
      const deleteWaiting = await handleGoodVibesCliCommand(createTuiRuntime(['auth', 'delete-user', 'alice', '--json'], root, hostB.port));
      expect(deleteWaiting.exitCode).toBe(3);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, kind: 'auth_failed', exitCode: 3 });

      authMode = 'not-found';
      logs.length = 0;
      const deleteMissing = await handleGoodVibesCliCommand(createTuiRuntime(['auth', 'delete-user', 'ghost', '--json'], root, hostB.port));
      expect(deleteMissing.exitCode).toBe(1);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, kind: 'auth_failed', exitCode: 1 });

      // Mutating auth verbs emit structured JSON on success.
      authMode = 'ok';
      for (const [argv, expected] of [
        [['auth', 'add-user', 'bob', '--password', 'pw', '--json'], { ok: true, action: 'add-user', username: 'bob', roles: ['user'], created: true }],
        [['auth', 'rotate-password', 'bob', '--password', 'pw2', '--json'], { ok: true, action: 'rotate-password', username: 'bob', rotated: true }],
        [['auth', 'revoke-session', 'sess-1', '--json'], { ok: true, action: 'revoke-session', revoked: true }],
        [['auth', 'revoke-sessions', 'alice', '--json'], { ok: true, action: 'revoke-sessions', username: 'alice', revokedCount: 1 }],
        [['auth', 'delete-user', 'bob', '--json'], { ok: true, action: 'delete-user', username: 'bob', deleted: true }],
        [['auth', 'clear-bootstrap', '--json'], { ok: true, action: 'clear-bootstrap', removed: true }],
      ] as const) {
        logs.length = 0;
        const res = await handleGoodVibesCliCommand(createTuiRuntime(argv, root, hostB.port));
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(logs.at(-1)!)).toEqual(expected);
      }
    } finally {
      console.log = origLog;
      hostA.stop(true);
      hostB.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R18 C-3: TUI renderPairing and management catch-all emit structured JSON on runtime errors under --json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r18-c3-'));
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.includes('pairing.posture.get')) {
          return Response.json({
            posture: {
              ...describeOriginPosture(url.origin),
              reach: { otherDevices: true },
            },
          });
        }
        return Response.json({ ok: false, error: 'pairing mint exploded' }, { status: 500 });
      },
    });
    const origLog = console.log;
    const origErr = console.error;
    const logs: string[] = [];
    const errs: string[] = [];
    console.log = (line: unknown) => { logs.push(String(line)); };
    console.error = (line: unknown) => { errs.push(String(line)); };
    try {
      // 1. renderPairing catches pairing.handoff.create failures and returns pairing_failed JSON under --json.
      const pairJson = await renderPairing(
        createTuiRuntime(['pair', '--host', `http://127.0.0.1:${server.port}`, '--json'], root, server.port),
      );
      expect(pairJson.exitCode).toBe(1);
      expect(JSON.parse(pairJson.output)).toMatchObject({ ok: false, kind: 'pairing_failed' });
      expect(pairJson.output).toContain('pairing mint exploded');

      // Control: non-JSON renderPairing returns plain text error with exitCode 1.
      const pairText = await renderPairing(
        createTuiRuntime(['pair', '--host', `http://127.0.0.1:${server.port}`], root, server.port),
      );
      expect(pairText.exitCode).toBe(1);
      expect(pairText.output).toContain('pairing mint exploded');

      // 2. handleGoodVibesCliCommand catch-all emits command_failed JSON on stdout under --json and stderr text otherwise.
      const throwingRuntime = (argv: readonly string[]): CliCommandRuntime => {
        const base = createTuiRuntime(argv, root, server.port);
        return {
          ...base,
          configManager: new Proxy(base.configManager, {
            get(target, prop, receiver) {
              if (prop === 'get') return () => { throw new Error('boom from config'); };
              return Reflect.get(target, prop, receiver);
            },
          }),
        };
      };

      logs.length = 0;
      errs.length = 0;
      const jsonCatch = await handleGoodVibesCliCommand(throwingRuntime(['web', '--json']));
      expect(jsonCatch).toEqual({ handled: true, exitCode: 1 });
      expect(errs).toEqual([]);
      expect(JSON.parse(logs.at(-1)!)).toEqual({
        ok: false,
        kind: 'command_failed',
        error: 'boom from config',
      });

      logs.length = 0;
      errs.length = 0;
      const textCatch = await handleGoodVibesCliCommand(throwingRuntime(['web']));
      expect(textCatch).toEqual({ handled: true, exitCode: 1 });
      expect(logs).toEqual([]);
      expect(errs.at(-1)).toBe('boom from config');
    } finally {
      console.log = origLog;
      console.error = origErr;
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R19 C-7: TUI serve and invalid open refusals emit structured JSON on stdout under --json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r19-c7-'));
    const roots = { defaultWorkingDirectory: join(root, 'workspace'), homeDirectory: join(root, 'home') };
    mkdirSync(roots.defaultWorkingDirectory, { recursive: true });
    mkdirSync(roots.homeDirectory, { recursive: true });

    class ExitSentinel extends Error {
      readonly code: number;
      constructor(code: number) {
        super(`exit:${code}`);
        this.code = code;
      }
    }

    const origExit = process.exit;
    const origLog = console.log;
    const origErr = console.error;
    const logs: string[] = [];
    const errs: string[] = [];
    process.exit = ((code?: number) => { throw new ExitSentinel(code ?? 0); }) as typeof process.exit;
    console.log = (line: unknown) => { logs.push(String(line)); };
    console.error = (line: unknown) => { errs.push(String(line)); };

    const runExpectExit = async (argv: readonly string[]): Promise<{ code: number; out: string[]; err: string[] }> => {
      logs.length = 0;
      errs.length = 0;
      try {
        await prepareShellCliRuntime(argv, roots);
        throw new Error('Expected prepareShellCliRuntime to exit');
      } catch (error) {
        if (!(error instanceof ExitSentinel)) throw error;
        return { code: error.code, out: [...logs], err: [...errs] };
      }
    };

    try {
      const serveJson = await runExpectExit(['serve', '--json']);
      expect(serveJson.code).toBe(2);
      expect(serveJson.err).toEqual([]);
      expect(JSON.parse(serveJson.out.join('\n'))).toMatchObject({ ok: false, kind: 'usage' });
      expect(serveJson.out.join('\n')).toContain('goodvibes-daemon serve');

      const openMissingJson = await runExpectExit(['open', '--json']);
      expect(openMissingJson.code).toBe(2);
      expect(openMissingJson.err).toEqual([]);
      expect(JSON.parse(openMissingJson.out.join('\n'))).toMatchObject({ ok: false, kind: 'usage' });
      expect(openMissingJson.out.join('\n')).toContain('goodvibes://open/');

      const openBadJson = await runExpectExit(['open', 'not-a-link', '--output', 'json']);
      expect(openBadJson.code).toBe(2);
      expect(openBadJson.err).toEqual([]);
      expect(JSON.parse(openBadJson.out.join('\n'))).toMatchObject({ ok: false, kind: 'usage' });
      expect(openBadJson.out.join('\n')).toContain('not-a-link');

      // Controls: plain text mode writes refusals to stderr and leaves stdout empty.
      const serveText = await runExpectExit(['serve']);
      expect(serveText.code).toBe(2);
      expect(serveText.out).toEqual([]);
      expect(serveText.err.join('\n')).toContain('goodvibes-daemon serve');

      const openText = await runExpectExit(['open', 'not-a-link']);
      expect(openText.code).toBe(2);
      expect(openText.out).toEqual([]);
      expect(openText.err.join('\n')).toContain('not-a-link');
    } finally {
      process.exit = origExit;
      console.log = origLog;
      console.error = origErr;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R20 C2: release.read redaction & validation, hidden host pair prompt, completion literal/--json/dir flags, and deep-link Object.hasOwn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tui-r20-c2-'));
    try {
      // 1. C2-1: release.read validates ReleaseBundle shape and never leaks raw file contents or parser errors.
      const secretTextPath = join(root, 'secret.env');
      writeFileSync(secretTextPath, 'TOP_SECRET_WORKSPACE_MARKER=12345\n', 'utf8');
      const wrongJsonPath = join(root, 'wrong.json');
      writeFileSync(wrongJsonPath, JSON.stringify({ secret: 'TOP_SECRET_JSON_MARKER' }), 'utf8');
      const validBundlePath = join(root, 'release.json');
      writeFileSync(validBundlePath, JSON.stringify({
        version: 1,
        capturedAt: 1700000000000,
        runtime: { provider: 'openai', model: 'gpt-5', sessionId: 'sess-1' },
        evalSuites: ['suite-a'],
        incidentCount: 0,
        remote: { pools: 1, contracts: 2, artifacts: 3 },
        ecosystem: { pluginCatalog: 4, skillCatalog: 5, installedPlugins: 1, installedSkills: 2 },
      }), 'utf8');

      const fakeCtx = {
        workspace: {
          shellPaths: {
            workingDirectory: root,
            resolveWorkspacePath: (p: string) => join(root, p),
          },
        },
      } as unknown as CommandContext;
      const release = releaseOf(fakeCtx);

      for (const badFile of ['secret.env', 'wrong.json', 'missing.json']) {
        let caught: unknown;
        try {
          release.read(badFile);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(CapabilityRefusal);
        const refusal = caught as CapabilityRefusal;
        expect(refusal.code).toBe('BUNDLE_UNREADABLE');
        expect(refusal.message).not.toContain('TOP_SECRET_WORKSPACE_MARKER');
        expect(refusal.message).not.toContain('TOP_SECRET_JSON_MARKER');
        expect(refusal.message).not.toContain('ENOENT');
        expect(refusal.message).not.toContain('JSON');
      }
      expect(release.read('release.json')).toContain('Release Bundle Review');

      // 2. C2-2: readHiddenPairingCode never echoes the pairing code to promptOutput.
      const pairIn = new PassThrough();
      const pairOutChunks: string[] = [];
      const pairOut = new PassThrough();
      pairOut.on('data', (chunk: Buffer) => pairOutChunks.push(chunk.toString('utf8')));
      const secretCode = ['gvp', 'tuipair0123456789abc'].join('_');
      const pairPromise = readHiddenPairingCode('Code: ', new AbortController().signal, () => {}, { input: pairIn, promptOutput: pairOut });
      pairIn.end(`${secretCode}\n`);
      expect(await pairPromise).toBe(secretCode);
      expect(pairOutChunks.join('')).toBe('Code: \n');
      expect(pairOutChunks.join('')).not.toContain(secretCode);

      // 3. C2-5: TUI completion refuses literal -* args after `--` and emits JSON on --output json/--json usage refusals.
      const literalExtra = metadataCliResult(['completion', 'bash', '--', '--extra']);
      expect(literalExtra?.exitCode).toBe(2);
      const badJson = metadataCliResult(['--output', 'json', 'completion', 'badshell']);
      expect(badJson?.exitCode).toBe(2);
      expect(badJson?.stderr).toBeUndefined();
      expect(JSON.parse(badJson?.stdout ?? '')).toMatchObject({ ok: false, kind: 'usage' });
      const dashLiteralJson = metadataCliResult(['--json', 'completion', '--', '-zsh']);
      expect(dashLiteralJson?.exitCode).toBe(2);
      expect(JSON.parse(dashLiteralJson?.stdout ?? '')).toMatchObject({ ok: false, kind: 'usage' });
      expect(dashLiteralJson?.stdout).toContain("'-zsh' is not supported");

      // 4. C2-8: TUI completion marks --working-dir / --cd / -C as directory flags.
      const dirFlag = tuiCompletionTable().globalFlags.find((flag) => flag.tokens.includes('--working-dir'));
      expect(dirFlag?.directory).toBe(true);
      expect(dirFlag?.tokens).toContain('--cd');
      expect(dirFlag?.tokens).toContain('-C');
      expect(runTuiCompletion(['bash']).stdout).toContain('--working-dir|--cd|-C) COMPREPLY=( $(compgen -d');

      // 5. C2-11: openDeepLink guards PLACE_OF_OLD_VIEW with Object.hasOwn.
      const openedPlaces: string[] = [];
      const linkCtx = {
        openPlace: (id: string) => { openedPlaces.push(id); },
        openView: () => false,
      } as unknown as CommandContext;
      for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
        expect(openDeepLink(linkCtx, protoKey)).toContain(`Not opened: no view is named "${protoKey}"`);
      }
      expect(openedPlaces).toEqual([]);
      expect(openDeepLink(linkCtx, 'security')).toContain('Opened Permissions and safety');
      expect(openedPlaces).toEqual(['safety']);

      // 6. R21 C2-5: deepLinksOf(ctx).inspect validates DeepLinkBundle schema instead of casting unchecked JSON.
      const deepLinks = deepLinksOf({
        workspace: { shellPaths: { resolveWorkspacePath: (p: string) => join(root, p) } },
      } as unknown as CommandContext);
      writeFileSync(join(root, 'bad-links-type.json'), JSON.stringify({ version: 1, exportedAt: 0, links: 'not-an-array' }), 'utf8');
      writeFileSync(join(root, 'bad-links-ver.json'), JSON.stringify({ version: 99, exportedAt: 1_700_000_000_000, links: ['goodvibes://open/home'] }), 'utf8');
      writeFileSync(join(root, 'bad-links-null.json'), 'null', 'utf8');
      writeFileSync(join(root, 'good-links.json'), JSON.stringify({ version: 1, exportedAt: 1_700_000_000_000, links: ['goodvibes://open/home'] }), 'utf8');
      for (const badFile of ['bad-links-type.json', 'bad-links-ver.json', 'bad-links-null.json']) {
        let refusal: unknown;
        try { deepLinks.inspect(badFile); } catch (error) { refusal = error; }
        expect(refusal).toBeInstanceOf(CapabilityRefusal);
      }
      expect(deepLinks.inspect('good-links.json')).toContain('Saved links');
      expect(deepLinks.inspect('good-links.json')).toContain('links: 1');

      // 7. R21 C2-1 + C2-3: GistUploadTarget sets redirect: 'error' and handles JSON null cleanly without throwing.
      const origFetch = globalThis.fetch;
      let gistRedirect: RequestRedirect | undefined;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        gistRedirect = init?.redirect;
        return new Response('null', { status: 201, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      try {
        const uploader = new GistUploadTarget('test-gist-tok');
        const uploadRes = await uploader.upload('hello', 'export.md');
        expect(gistRedirect).toBe('error');
        expect(uploadRes.ok).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
      }

      // 8. R22 C2-4: view-openers.ts guards WORK_PLACE_NAMES and MODELS_PLACE_NAMES with Object.hasOwn.
      const openedViewPlaces: Array<{ id: string; list?: string }> = [];
      const openerCtx = {
        openPlace: (id: string, opts?: { list?: string }) => { openedViewPlaces.push({ id, list: opts?.list }); },
      } as unknown as CommandContext;
      const fakeInput = {
        surfaceModals: { modals: () => [], push: () => {}, close: () => {} },
        sessionPickerModal: { active: false },
      } as unknown as InputHandler;
      const fakeViews = {
        fleet: {},
        bridge: {},
        modalSurfaces: { getModalRedirect: () => undefined },
      } as unknown as ShellViews;
      const fakePanelAdapter = { setOpener: () => {} } as unknown as ViewPanelAdapter;
      wireViewOpeners({
        commandContext: openerCtx,
        input: fakeInput,
        views: fakeViews,
        viewPanelAdapter: fakePanelAdapter,
        render: () => {},
      });
      for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
        expect(openerCtx.openView?.(protoKey)).toBe(false);
      }
      expect(openedViewPlaces).toEqual([]);
      expect(openerCtx.openView?.('work')).toBe(true);
      expect(openerCtx.openView?.('models')).toBe(true);
      expect(openedViewPlaces).toEqual([
        { id: 'work', list: 'work' },
        { id: 'models', list: 'models' },
      ]);

      // 9. R22 C2-6: plugin validate uses a unique private temp dir (ignoring/not colliding with legacy fixed path) and cleans it up.
      const pluginDir = join(root, 'valid-plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, 'manifest.json'), JSON.stringify({
        name: 'valid-r22-plugin',
        version: '1.0.0',
        description: 'Valid test plugin',
      }), 'utf8');
      // Plant a colliding file at the old predictable path to prove validate no longer touches it.
      const legacyPredictable = join(tmpdir(), '__goodvibes_plugin_validate_isolate__');
      writeFileSync(legacyPredictable, 'attacker-planted-file', 'utf8');
      try {
        const beforeDirs = new Set(readdirSync(tmpdir()).filter((entry) => entry.startsWith('goodvibes-plugin-validate-')));
        const res = await handlePluginCommand(createTuiRuntime(['plugin', 'validate', pluginDir, '--json'], root));
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(res.output)).toMatchObject({ ok: true, manifestName: 'valid-r22-plugin' });
        const afterDirs = readdirSync(tmpdir()).filter((entry) => entry.startsWith('goodvibes-plugin-validate-') && !beforeDirs.has(entry));
        expect(afterDirs).toEqual([]);
      } finally {
        rmSync(legacyPredictable, { force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
