import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { DriverId, FleetNodeRecord, PermissionMode } from '@goodvibes/contracts';
import { runContained } from '@goodvibes/sandbox';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import { runInteractivePicker } from './tui/palette.ts';
import { renderAgentCockpitPane } from './tui/renderer.ts';
import { resolveTuiTheme } from './tui/themes.ts';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeSystemdExecArg(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Service binary path contains invalid control characters');
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, () => '$$');
  return /[\s'"]/.test(value) ? `"${escaped}"` : escaped;
}

/** Generate a user-level systemd unit or macOS launchd plist for `goodvibes daemon`. */
export function generateServiceConfig(kind: 'systemd' | 'launchd', binPath = 'goodvibes'): string {
  if (/[\x00-\x1f\x7f]/.test(binPath) || !binPath.trim()) {
    throw new Error('Invalid service binary path');
  }
  if (kind === 'launchd') {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key><string>dev.goodvibes.daemon</string>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${escapeXml(binPath)}</string>`,
      '    <string>daemon</string>',
      '  </array>',
      '  <key>RunAtLoad</key><true/>',
      '  <key>KeepAlive</key><true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
  }
  return [
    '[Unit]',
    'Description=GoodVibes v4 Local Daemon',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${escapeSystemdExecArg(binPath)} daemon`,
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** Resolve default user-level systemd unit or macOS launchd plist path. */
export function resolveServiceFilePath(kind: 'systemd' | 'launchd'): string {
  if (kind === 'launchd') {
    return join(homedir(), 'Library', 'LaunchAgents', 'dev.goodvibes.daemon.plist');
  }
  return join(homedir(), '.config', 'systemd', 'user', 'goodvibes-daemon.service');
}

/** Manage user-level daemon service (`print|status|check|install|start|stop|restart|uninstall`). */
export async function handleServiceSubcommand(
  subArgs: readonly string[],
  cwd: string,
  out: (s: string) => void,
  errOut: (s: string) => void,
): Promise<number> {
  const action = (subArgs[0] ?? 'print').toLowerCase();
  const explicitKind = subArgs.find((a) => a === 'systemd' || a === 'launchd') as 'systemd' | 'launchd' | undefined;
  const kind: 'systemd' | 'launchd' = explicitKind ?? (process.platform === 'darwin' ? 'launchd' : 'systemd');
  const unitPath = resolveServiceFilePath(kind);
  const binPath = Bun.which('goodvibes') ?? 'goodvibes';

  if (action === 'print' || action === 'systemd' || action === 'launchd') {
    out(generateServiceConfig(kind, binPath));
    return 0;
  }
  if (action === 'check') {
    const installed = existsSync(unitPath);
    out(`Service (${kind}): ${installed ? `installed at ${unitPath}` : `not installed (${unitPath})`}\n`);
    return installed ? 0 : 1;
  }
  if (action === 'install') {
    const resolvedBin = Bun.which('goodvibes');
    if (!resolvedBin || !resolvedBin.startsWith('/')) {
      errOut('Cannot install service: `goodvibes` executable not found as an absolute path in PATH.\n');
      return 1;
    }
    mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
    writeFileSync(unitPath, generateServiceConfig(kind, resolvedBin), { encoding: 'utf8', mode: 0o600 });
    if (kind === 'systemd' && Bun.which('systemctl')) {
      await runContained(['systemctl', '--user', 'daemon-reload'], { cwd, useBubblewrap: false, timeoutMs: 10_000 }).catch(() => {});
    }
    out(`Installed ${kind} service at ${unitPath}\n`);
    return 0;
  }
  if (action === 'uninstall') {
    if (kind === 'systemd' && Bun.which('systemctl')) {
      await runContained(['systemctl', '--user', 'disable', '--now', 'goodvibes-daemon.service'], { cwd, useBubblewrap: false, timeoutMs: 10_000 }).catch(() => {});
    } else if (kind === 'launchd' && Bun.which('launchctl') && existsSync(unitPath)) {
      await runContained(['launchctl', 'unload', unitPath], { cwd, useBubblewrap: false, timeoutMs: 10_000 }).catch(() => {});
    }
    if (existsSync(unitPath)) rmSync(unitPath, { force: true });
    out(`Removed ${kind} service (${unitPath}).\n`);
    return 0;
  }
  if (action === 'status' || action === 'start' || action === 'stop' || action === 'restart') {
    if (kind === 'systemd') {
      if (!Bun.which('systemctl')) { errOut('systemctl not found in PATH\n'); return 1; }
      const res = await runContained(['systemctl', '--user', action, 'goodvibes-daemon.service'], { cwd, useBubblewrap: false, timeoutMs: 15_000 });
      if (res.stdout) out(res.stdout);
      if (res.stderr) errOut(res.stderr);
      return res.exitCode;
    }
    if (!Bun.which('launchctl')) { errOut('launchctl not found in PATH\n'); return 1; }
    if (action === 'restart') {
      await runContained(['launchctl', 'unload', unitPath], { cwd, useBubblewrap: false, timeoutMs: 15_000 }).catch(() => {});
      const loadRes = await runContained(['launchctl', 'load', '-w', unitPath], { cwd, useBubblewrap: false, timeoutMs: 15_000 });
      if (loadRes.stdout) out(loadRes.stdout);
      if (loadRes.stderr) errOut(loadRes.stderr);
      return loadRes.exitCode;
    }
    const cmdArgs = action === 'start'
      ? ['launchctl', 'load', '-w', unitPath]
      : action === 'stop'
        ? ['launchctl', 'unload', unitPath]
        : ['launchctl', 'list', 'dev.goodvibes.daemon'];
    const res = await runContained(cmdArgs, { cwd, useBubblewrap: false, timeoutMs: 15_000 });
    if (res.stdout) out(res.stdout);
    if (res.stderr) errOut(res.stderr);
    return res.exitCode;
  }
  errOut(`Unknown service action "${sanitizeDisplayText(action)}" (expected print|status|check|install|start|stop|restart|uninstall)\n`);
  return 2;
}

async function ensureModuleRpc<T>(
  client: GoodVibesClient,
  moduleId: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  try {
    return await client.call<T>(method, params);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found')) {
      await client.call('modules.setEnabled', { moduleId, enabled: true });
      return client.call<T>(method, params);
    }
    throw err;
  }
}

/**
 * Dispatch extended CLI management & opt-in module subcommands
 * (`setup`, `auth`, `ps`/`fleet`, `memory`, `knowledge`, `skills`, `hooks`,
 * `schedules`, `workflows`, `channels`, `tailscale`, `ssh`, `cluster`, `browser`, `ci`).
 */
export async function handleExtendedSubcommand(input: {
  readonly command: string;
  readonly subArgs: readonly string[];
  readonly showAll?: boolean | undefined;
  readonly wide?: boolean | undefined;
  readonly flat?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly watch?: boolean | undefined;
  readonly sortBy?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly readStdin?: boolean | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly isTty?: boolean | undefined;
  readonly accessible?: boolean | undefined;
  readonly noColor?: boolean | undefined;
  readonly pickerImpl?: typeof runInteractivePicker | undefined;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly cwd: string;
  readonly client: GoodVibesClient;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number | null> {
  const { command, subArgs, showAll, wide, flat, quiet, watch, sortBy, timeoutMs, readStdin, stdin, stdinText, isTty, accessible, noColor, pickerImpl, output, cwd, client, out, errOut } = input;
  const printVal = (val: unknown): void => {
    out(`${JSON.stringify(val, null, 2)}\n`);
  };

  if (command === 'setup') {
    let [provs, drvs, snap] = await Promise.all([
      client.call<{ providers: Array<{ id: string; configured: boolean }> }>('providers.list', {}),
      client.call<{ drivers: Array<{ id: string; installed: boolean; authenticated: boolean }> }>('drivers.status', {}),
      client.call<{ permissionMode: string; defaultDriver: string }>('shell.snapshot', {}),
    ]);
    const interactive = Boolean(isTty && output === 'text' && (subArgs[0] ?? '').toLowerCase() !== 'status');
    if (interactive) {
      const effectiveAccessible = Boolean(accessible || process.env['TERM'] === 'dumb');
      const invokeSetupPicker = pickerImpl ?? runInteractivePicker;
      const setupTheme = (noColor || effectiveAccessible)
        ? resolveTuiTheme('plain', { ...process.env, NO_COLOR: '1' })
        : undefined;
      let sharedSetupRl: ReturnType<typeof createInterface> | null = null;
      let sharedReadLine: (() => Promise<string | null>) | undefined;
      let closeAccessibleReader: (() => void) | undefined;
      let setupAborted = false;
      const onSetupAbort = (): void => {
        setupAborted = true;
        closeAccessibleReader?.();
      };
      process.once('SIGINT', onSetupAbort);
      process.once('SIGTERM', onSetupAbort);
      if (effectiveAccessible && !pickerImpl) {
        const queuedLines: string[] = [];
        let pendingResolver: ((line: string | null) => void) | null = null;
        let rlClosed = false;
        const closeReader = (): void => {
          setupAborted = true;
          if (rlClosed) return;
          rlClosed = true;
          queuedLines.length = 0;
          if (pendingResolver) {
            const resolve = pendingResolver;
            pendingResolver = null;
            resolve(null);
          }
          try { sharedSetupRl?.close(); } catch { /* ignore */ }
        };
        closeAccessibleReader = closeReader;
        sharedSetupRl = createInterface({ input: stdin ?? process.stdin, terminal: false });
        sharedSetupRl.on('line', (line) => {
          if (rlClosed) return;
          if (pendingResolver) {
            const resolve = pendingResolver;
            pendingResolver = null;
            resolve(line);
          } else {
            queuedLines.push(line);
          }
        });
        sharedSetupRl.on('close', () => {
          rlClosed = true;
          if (pendingResolver) {
            const resolve = pendingResolver;
            pendingResolver = null;
            resolve(null);
          }
        });
        sharedReadLine = () => {
          if (queuedLines.length > 0) {
            return Promise.resolve(queuedLines.shift()!);
          }
          if (rlClosed) {
            return Promise.resolve(null);
          }
          return new Promise<string | null>((resolve) => {
            pendingResolver = resolve;
          });
        };
      }
      try {
        const driverChoices = drvs.drivers
          .filter((d) => d.id !== 'antigravity' && (d.id === 'native' || d.installed))
          .map((d) => ({
            id: d.id,
            label: d.id === 'native' ? 'GoodVibes Native (recommended default)' : `${d.id} (CLI harness)`,
            category: d.authenticated ? 'Ready' : 'Installed',
            detail: d.id === snap.defaultDriver ? 'current' : undefined,
          }));
        const pickedDriver = await invokeSetupPicker({
          title: 'GoodVibes Quick Setup (1/2) — Default Driver',
          items: driverChoices,
          out,
          accessible: effectiveAccessible,
          onAbort: () => { setupAborted = true; },
          ...(setupTheme ? { theme: setupTheme } : {}),
          ...(sharedReadLine ? { readLine: sharedReadLine } : stdin ? { stdin } : {}),
        });
        if (!setupAborted && pickedDriver && pickedDriver.id !== snap.defaultDriver) {
          await client.call('drivers.setDefault', { driverId: pickedDriver.id as DriverId });
        }
        if (!setupAborted) {
          const pickedMode = await invokeSetupPicker({
            title: 'GoodVibes Quick Setup (2/2) — Permission Mode',
            items: [
              { id: 'jev-decides', label: 'jev-decides (recommended)', category: 'Policy', detail: 'System One decision model' },
              { id: 'ask', label: 'ask', category: 'Policy', detail: 'Prompt on writes, commands, and network' },
              { id: 'just-vibes', label: 'just-vibes', category: 'Policy', detail: 'Auto-allow in-workspace writes and commands' },
              { id: 'plan', label: 'plan', category: 'Policy', detail: 'Read-only planning mode' },
            ],
            out,
            accessible: effectiveAccessible,
            onAbort: () => { setupAborted = true; },
            ...(setupTheme ? { theme: setupTheme } : {}),
            ...(sharedReadLine ? { readLine: sharedReadLine } : stdin ? { stdin } : {}),
          });
          if (!setupAborted && pickedMode && pickedMode.id !== snap.permissionMode) {
            await client.call('permissions.setMode', { mode: pickedMode.id as PermissionMode });
          }
        }
      } finally {
        process.off('SIGINT', onSetupAbort);
        process.off('SIGTERM', onSetupAbort);
        if (sharedSetupRl) {
          try { sharedSetupRl.close(); } catch { /* ignore */ }
        }
      }
      if (setupAborted) {
        return 130;
      }
      [provs, drvs, snap] = await Promise.all([
        client.call<{ providers: Array<{ id: string; configured: boolean }> }>('providers.list', {}),
        client.call<{ drivers: Array<{ id: string; installed: boolean; authenticated: boolean }> }>('drivers.status', {}),
        client.call<{ permissionMode: string; defaultDriver: string }>('shell.snapshot', {}),
      ]);
    }
    const configuredProviders = provs.providers.filter((p) => p.configured).map((p) => p.id);
    const installedDrivers = drvs.drivers.filter((d) => d.installed).map((d) => d.id);
    const summary = {
      ok: true,
      permissionMode: snap.permissionMode,
      defaultDriver: snap.defaultDriver,
      configuredProviders,
      installedDrivers,
      nextSteps: configuredProviders.length === 0
        ? ['Run `goodvibes auth set OPENAI_API_KEY <key>` (or another provider key) to configure GoodVibes Native.']
        : ['GoodVibes is ready. Launch `goodvibes` for TUI or `goodvibes web` for the WebUI.'],
    };
    if (output === 'json') printVal(summary);
    else {
      out([
        'GoodVibes v4 Setup Check:',
        `  Default Driver:       ${sanitizeDisplayText(summary.defaultDriver)}`,
        `  Permission Mode:      ${sanitizeDisplayText(summary.permissionMode)}`,
        `  Installed Drivers:    ${installedDrivers.map(sanitizeDisplayText).join(', ') || 'native'}`,
        `  Configured Providers: ${configuredProviders.map(sanitizeDisplayText).join(', ') || '(none yet)'}`,
        ...summary.nextSteps.map((s) => `  Next: ${s}`),
        '',
      ].join('\n'));
    }
    return 0;
  }

  if (command === 'auth') {
    const action = subArgs[0] ?? 'status';
    if (action === 'set' && subArgs[1]) {
      const val = readStdin
        ? (stdinText ?? await new Response(Bun.stdin.stream()).text()).trim()
        : subArgs.slice(2).join(' ').trim();
      if (!val) {
        errOut('Usage: goodvibes auth set <KEY> <VALUE> (or pipe value with --stdin)\n');
        return 2;
      }
      await client.call('secrets.set', { key: subArgs[1], value: val });
      out(output === 'json' ? `${JSON.stringify({ ok: true, key: subArgs[1] })}\n` : `Stored encrypted credential "${sanitizeDisplayText(subArgs[1])}".\n`);
      return 0;
    }
    if (action === 'login') {
      const provider = subArgs[1]?.trim() || 'github-copilot';
      if (provider !== 'github-copilot') {
        errOut(`Interactive OAuth device flow currently supports "github-copilot" (got "${sanitizeDisplayText(provider)}"). Use \`goodvibes auth set <KEY> --stdin\` for API keys.\n`);
        return 2;
      }
      const flow = await client.call<{ deviceCode: string; userCode: string; verificationUri: string; expiresInSec: number }>(
        'auth.deviceFlow.start',
        { provider: 'github-copilot' },
      );
      if (output === 'json') {
        printVal(flow);
      } else {
        out(`Open ${sanitizeDisplayText(flow.verificationUri)} and enter code: ${sanitizeDisplayText(flow.userCode)} (expires in ${flow.expiresInSec}s)\n`);
        out(`Then run: goodvibes auth poll github-copilot ${sanitizeDisplayText(flow.deviceCode)}\n`);
      }
      return 0;
    }
    if (action === 'poll' && subArgs[1] === 'github-copilot' && subArgs[2]) {
      const poll = await client.call<{ status: string; storedKey?: string; error?: string }>('auth.deviceFlow.poll', {
        provider: 'github-copilot',
        deviceCode: subArgs[2],
      });
      if (output === 'json') printVal(poll);
      else out(poll.status === 'authorized'
        ? `Authenticated GitHub Copilot and stored encrypted token (${sanitizeDisplayText(poll.storedKey ?? 'GITHUB_COPILOT_TOKEN')}).\n`
        : `Authorization status: ${sanitizeDisplayText(poll.status)}${poll.error ? ` (${sanitizeDisplayText(poll.error)})` : ''}\n`);
      return poll.status === 'authorized' ? 0 : 1;
    }
    if (action === 'delete' && subArgs[1]) {
      await client.call('secrets.delete', { key: subArgs[1] });
      out(output === 'json' ? `${JSON.stringify({ ok: true, deleted: subArgs[1] })}\n` : `Deleted credential "${sanitizeDisplayText(subArgs[1])}".\n`);
      return 0;
    }
    const [secs, provs, drvs] = await Promise.all([
      client.call<{ secrets: Array<{ key: string; scope: string }> }>('secrets.list', {}),
      client.call<{ providers: Array<{ id: string; configured: boolean; apiKeyEnv?: string }> }>('providers.list', {}),
      client.call<{ drivers: Array<{ id: string; installed: boolean; authenticated: boolean }> }>('drivers.status', {}),
    ]);
    const report = {
      storedSecrets: secs.secrets,
      configuredProviders: provs.providers.filter((p) => p.configured).map((p) => p.id),
      drivers: drvs.drivers.map((d) => ({ id: d.id, installed: d.installed, authenticated: d.authenticated })),
    };
    if (output === 'json') printVal(report);
    else {
      out(`Stored Secrets (${secs.secrets.length}): ${secs.secrets.map((s) => sanitizeDisplayText(s.key)).join(', ') || '(none)'}\n`);
      out(`Configured Providers (${report.configuredProviders.length}): ${report.configuredProviders.map(sanitizeDisplayText).join(', ') || '(none)'}\n`);
      for (const d of report.drivers) {
        out(`  driver ${sanitizeDisplayText(d.id).padEnd(13)} installed=${d.installed} authenticated=${d.authenticated}\n`);
      }
    }
    return 0;
  }

  if (command === 'fleet') {
    const action = subArgs[0] ?? 'list';
    const resolveNodePrefix = async (prefix: string): Promise<FleetNodeRecord | { ambiguous: string[] } | null> => {
      const list = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground: true });
      const exact = list.nodes.find((n) => n.id === prefix);
      if (exact) return exact;
      const matches = list.nodes.filter((n) => n.id.startsWith(prefix));
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) return { ambiguous: matches.map((m) => m.id) };
      return null;
    };

    if (action === 'inspect' && subArgs[1]) {
      const found = await resolveNodePrefix(subArgs[1]);
      if (!found) { errOut(`Fleet node not found: ${sanitizeDisplayText(subArgs[1])}\n`); return 2; }
      if ('ambiguous' in found) { errOut(`Ambiguous node prefix "${sanitizeDisplayText(subArgs[1])}": ${found.ambiguous.map(sanitizeDisplayText).join(', ')}\n`); return 2; }
      printVal(found);
      return 0;
    }
    if (action === 'stop' && subArgs[1]) {
      const found = await resolveNodePrefix(subArgs[1]);
      if (!found) { errOut(`Fleet node not found: ${sanitizeDisplayText(subArgs[1])}\n`); return 2; }
      if ('ambiguous' in found) { errOut(`Ambiguous node prefix "${sanitizeDisplayText(subArgs[1])}": ${found.ambiguous.map(sanitizeDisplayText).join(', ')}\n`); return 2; }
      const res = await client.call('fleet.stop', { nodeId: found.id });
      out(output === 'json' ? `${JSON.stringify(res)}\n` : `Stopped fleet node ${sanitizeDisplayText(found.id)}.\n`);
      return 0;
    }
    if (action === 'clean') {
      const res = await client.call<{ cleaned: number }>('fleet.clean', {});
      out(output === 'json' ? `${JSON.stringify(res)}\n` : `Fleet clean: removed ${res.cleaned} finished node(s).\n`);
      return 0;
    }
    if (action === 'wait' && subArgs[1]) {
      const prefix = subArgs[1];
      let resolvedTargetId: string | null = null;
      const bufferedEvents: Array<{ readonly kind: 'upserted'; readonly id: string; readonly status: string } | { readonly kind: 'removed'; readonly id: string }> = [];
      let settledWait = false;
      let finishWait!: (code: number, msg?: string) => void;
      const waitPromise = new Promise<{ readonly code: number; readonly msg?: string }>((resolveWait) => {
        finishWait = (code, msg) => {
          if (settledWait) return;
          settledWait = true;
          resolveWait(msg ? { code, msg } : { code });
        };
      });
      const checkBufferedEvent = (ev: { readonly kind: 'upserted'; readonly id: string; readonly status: string } | { readonly kind: 'removed'; readonly id: string }): void => {
        if (!resolvedTargetId || ev.id !== resolvedTargetId) return;
        if (ev.kind === 'removed') {
          finishWait(0);
          return;
        }
        if (ev.status !== 'running' && ev.status !== 'waiting') {
          finishWait(ev.status === 'error' ? 1 : 0, ev.status === 'error' ? `Fleet node ${ev.id} failed` : undefined);
        }
      };
      // Subscribe BEFORE calling fleet.list to eliminate lost-wakeup races, buffering until exact targetId resolves
      const unsubEvents = client.subscribeEvents((env) => {
        if (env.event.type === 'fleet.upserted') {
          const item = { kind: 'upserted' as const, id: env.event.node.id, status: env.event.node.status };
          if (resolvedTargetId) checkBufferedEvent(item);
          else bufferedEvents.push(item);
        } else if (env.event.type === 'fleet.removed') {
          const item = { kind: 'removed' as const, id: env.event.nodeId };
          if (resolvedTargetId) checkBufferedEvent(item);
          else bufferedEvents.push(item);
        }
      });
      const unsubState = client.subscribeState((st) => {
        if (st.connection === 'disconnected') {
          finishWait(3, 'Daemon disconnected while waiting on fleet node');
        }
      });
      const onSig = (): void => { finishWait(130, 'Interrupted while waiting on fleet node'); };
      process.on('SIGINT', onSig);
      process.on('SIGTERM', onSig);
      const timer = timeoutMs && timeoutMs > 0
        ? setTimeout(() => finishWait(124, `Timed out waiting on fleet node ${prefix}`), timeoutMs)
        : null;
      try {
        const found = await resolveNodePrefix(prefix);
        if (!found) {
          if (output === 'json' || output === 'stream-json') {
            out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'usage_error', error: `Fleet node not found: ${prefix}` })}\n`);
          } else {
            errOut(`Fleet node not found: ${sanitizeDisplayText(prefix)}\n`);
          }
          return 2;
        }
        if ('ambiguous' in found) {
          errOut(`Ambiguous node prefix "${sanitizeDisplayText(prefix)}": ${found.ambiguous.map(sanitizeDisplayText).join(', ')}\n`);
          return 2;
        }
        resolvedTargetId = found.id;
        for (const ev of bufferedEvents) checkBufferedEvent(ev);
        bufferedEvents.length = 0;
        if (found.status !== 'running' && found.status !== 'waiting') {
          const exitCode = found.status === 'error' ? 1 : 0;
          out(output === 'json' ? `${JSON.stringify(found)}\n` : `Node ${sanitizeDisplayText(resolvedTargetId)} already settled (${sanitizeDisplayText(found.status)}).\n`);
          return exitCode;
        }
        const waited = await waitPromise;
        if (waited.code !== 0) {
          if (output === 'json' || output === 'stream-json') {
            out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: waited.code === 124 ? 'timeout' : waited.code === 130 ? 'cancelled' : waited.code === 1 ? 'failed' : 'disconnected', error: waited.msg })}\n`);
          } else if (waited.msg) {
            errOut(`${sanitizeDisplayText(waited.msg)}\n`);
          }
          return waited.code;
        }
        out(output === 'json' ? `${JSON.stringify({ ok: true, nodeId: resolvedTargetId })}\n` : `Node ${sanitizeDisplayText(resolvedTargetId)} completed.\n`);
        return 0;
      } finally {
        if (timer) clearTimeout(timer);
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
        unsubEvents();
        unsubState();
      }
    }
    const includeBackground = Boolean(showAll) || subArgs.includes('--all') || subArgs.includes('-a');
    const fleetTheme = (noColor || accessible)
      ? resolveTuiTheme('plain', { ...process.env, NO_COLOR: '1' })
      : undefined;
    const renderFleetOnce = (nodes: readonly FleetNodeRecord[]): void => {
      const sorted = [...nodes].sort((a, b) => {
        if (sortBy === 'label') return a.label.localeCompare(b.label);
        if (sortBy === 'kind') return a.kind.localeCompare(b.kind);
        if (sortBy === 'status') return a.status.localeCompare(b.status);
        return 0;
      });
      if (output === 'json') { printVal({ nodes: sorted }); return; }
      if (quiet) {
        for (const n of sorted) out(`${sanitizeDisplayText(n.id)}\n`);
        return;
      }
      if (wide || flat) {
        for (const n of sorted) {
          const prefix = !flat && n.parentId ? '  └─ ' : '';
          const safeId = sanitizeDisplayText(n.id);
          const safeStatus = sanitizeDisplayText(n.status);
          const safeDriverOrKind = sanitizeDisplayText(n.driverId ?? n.kind);
          const safeLabel = sanitizeDisplayText(n.label);
          const safeSessionId = n.sessionId ? sanitizeDisplayText(n.sessionId) : '';
          out(`${prefix}${safeId.padEnd(20)} ${safeStatus.padEnd(10)} ${safeDriverOrKind.padEnd(14)} ${safeLabel}${wide && safeSessionId ? ` [session:${safeSessionId}]` : ''}\n`);
        }
        if (sorted.length === 0) out('(no active fleet nodes)\n');
        return;
      }
      out(renderAgentCockpitPane(true, sorted, { theme: fleetTheme }));
    };

    const res = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground });
    renderFleetOnce(res.nodes);

    if (watch) {
      await new Promise<void>((resolveWatch) => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finishWatch = (): void => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          unsub();
          unsubState();
          process.off('SIGINT', finishWatch);
          process.off('SIGTERM', finishWatch);
          resolveWatch();
        };
        const unsub = client.subscribeEvents((env) => {
          if (env.event.type === 'fleet.upserted' || env.event.type === 'fleet.removed') {
            void client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground })
              .then((next) => {
                if (!done) {
                  if (output === 'text' && isTty && !accessible && process.env['TERM'] !== 'dumb') out('\x1b[2J\x1b[H');
                  renderFleetOnce(next.nodes);
                }
              })
              .catch(() => {});
          }
        });
        const unsubState = client.subscribeState((st) => {
          if (st.connection === 'disconnected') finishWatch();
        });
        process.on('SIGINT', finishWatch);
        process.on('SIGTERM', finishWatch);
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(finishWatch, timeoutMs);
        }
      });
    }
    return 0;
  }

  if (command === 'memory') {
    const act = subArgs[0] ?? 'list';
    if (act === 'save' && subArgs[1] && subArgs[2]) {
      printVal(await ensureModuleRpc(client, 'mod-memory', 'memory.save', { title: subArgs[1], content: subArgs.slice(2).join(' ') }));
      return 0;
    }
    if (act === 'delete' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-memory', 'memory.delete', { id: subArgs[1] }));
      return 0;
    }
    if (act === 'search' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-memory', 'memory.search', { query: subArgs.slice(1).join(' ') }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-memory', 'memory.list', {}));
    return 0;
  }

  if (command === 'knowledge') {
    const act = subArgs[0] ?? 'search';
    if (act === 'save' && subArgs[1] && subArgs[2]) {
      printVal(await ensureModuleRpc(client, 'mod-knowledge', 'knowledge.upsertNode', { title: subArgs[1], body: subArgs.slice(2).join(' ') }));
      return 0;
    }
    if (act === 'delete' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-knowledge', 'knowledge.deleteNode', { id: subArgs[1] }));
      return 0;
    }
    const q = act === 'search' ? subArgs.slice(1).join(' ') : subArgs.join(' ');
    printVal(await ensureModuleRpc(client, 'mod-knowledge', 'knowledge.search', { query: q }));
    return 0;
  }

  if (command === 'skills') {
    if (subArgs[0] === 'discover') {
      printVal(await ensureModuleRpc(client, 'mod-skills', 'skills.discover', { rootDir: cwd }));
      return 0;
    }
    if (subArgs[0] === 'read' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-skills', 'skills.read', { id: subArgs[1] }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-skills', 'skills.list', {}));
    return 0;
  }

  if (command === 'hooks') {
    if (subArgs[0] === 'remove' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-hooks', 'hooks.remove', { id: subArgs[1] }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-hooks', 'hooks.list', {}));
    return 0;
  }

  if (command === 'schedules') {
    if (subArgs[0] === 'delete' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-schedules', 'schedules.delete', { id: subArgs[1] }));
      return 0;
    }
    if (subArgs[0] === 'toggle' && subArgs[1] && subArgs[2]) {
      printVal(await ensureModuleRpc(client, 'mod-schedules', 'schedules.toggle', { id: subArgs[1], enabled: subArgs[2] === 'on' }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-schedules', 'schedules.list', {}));
    return 0;
  }

  if (command === 'workflows') {
    if (subArgs[0] === 'run' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-workflows', 'workflows.run', { workflowId: subArgs[1] }));
      return 0;
    }
    if (subArgs[0] === 'runs') {
      printVal(await ensureModuleRpc(client, 'mod-workflows', 'workflows.runs', {}));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-workflows', 'workflows.list', {}));
    return 0;
  }

  if (command === 'channels') {
    if (subArgs[0] === 'send' && subArgs[1] && subArgs.length >= 3) {
      printVal(await ensureModuleRpc(client, 'mod-channels', 'channels.send', { channelId: subArgs[1], text: subArgs.slice(2).join(' ') }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-channels', 'channels.listProfiles', {}));
    return 0;
  }

  if (command === 'tailscale') {
    if (subArgs[0] === 'peers') {
      printVal(await ensureModuleRpc(client, 'mod-tailscale', 'tailscale.peers', {}));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-tailscale', 'tailscale.status', {}));
    return 0;
  }

  if (command === 'ssh') {
    if (subArgs[0] === 'exec' && subArgs[1] && subArgs.length >= 3) {
      printVal(await ensureModuleRpc(client, 'mod-ssh', 'ssh.exec', { hostId: subArgs[1], command: subArgs.slice(2).join(' ') }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-ssh', 'ssh.hosts.list', {}));
    return 0;
  }

  if (command === 'cluster') {
    if (subArgs[0] === 'route') {
      printVal(await ensureModuleRpc(client, 'mod-cluster', 'cluster.routeJob', { requiredCapabilities: subArgs.slice(1) }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-cluster', 'cluster.listNodes', {}));
    return 0;
  }

  if (command === 'browser') {
    if (subArgs[0] === 'open' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-browser', 'browser.open', { url: subArgs[1] }));
      return 0;
    }
    if (subArgs[0] === 'close' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-browser', 'browser.close', { pageId: subArgs[1] }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-browser', 'browser.list', {}));
    return 0;
  }

  if (command === 'ci') {
    if (subArgs[0] === 'add' && subArgs[1] && subArgs[2] && subArgs[3]) {
      printVal(await ensureModuleRpc(client, 'mod-ci-watch', 'ci.watch.add', { owner: subArgs[1], repo: subArgs[2], ref: subArgs[3] }));
      return 0;
    }
    if (subArgs[0] === 'check' && subArgs[1]) {
      printVal(await ensureModuleRpc(client, 'mod-ci-watch', 'ci.watch.check', { id: subArgs[1] }));
      return 0;
    }
    printVal(await ensureModuleRpc(client, 'mod-ci-watch', 'ci.watch.list', {}));
    return 0;
  }

  return null;
}
