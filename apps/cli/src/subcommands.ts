import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { FleetNodeRecord } from '@goodvibes/contracts';
import { renderAgentCockpitPane } from './tui/renderer.ts';

/** Generate a user-level systemd unit or macOS launchd plist for `goodvibes daemon`. */
export function generateServiceConfig(kind: 'systemd' | 'launchd', binPath = 'goodvibes'): string {
  if (kind === 'launchd') {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key><string>dev.goodvibes.daemon</string>',
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${binPath}</string>`,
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
    `ExecStart=${binPath} daemon`,
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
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
  readonly timeoutMs?: number | undefined;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly cwd: string;
  readonly client: GoodVibesClient;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number | null> {
  const { command, subArgs, showAll, timeoutMs, output, cwd, client, out, errOut } = input;
  const printVal = (val: unknown): void => {
    out(`${JSON.stringify(val, null, 2)}\n`);
  };

  if (command === 'setup') {
    const [provs, drvs, snap] = await Promise.all([
      client.call<{ providers: Array<{ id: string; configured: boolean }> }>('providers.list', {}),
      client.call<{ drivers: Array<{ id: string; installed: boolean; authenticated: boolean }> }>('drivers.status', {}),
      client.call<{ permissionMode: string; defaultDriver: string }>('shell.snapshot', {}),
    ]);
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
        `  Default Driver:       ${summary.defaultDriver}`,
        `  Permission Mode:      ${summary.permissionMode}`,
        `  Installed Drivers:    ${installedDrivers.join(', ') || 'native'}`,
        `  Configured Providers: ${configuredProviders.join(', ') || '(none yet)'}`,
        ...summary.nextSteps.map((s) => `  Next: ${s}`),
        '',
      ].join('\n'));
    }
    return 0;
  }

  if (command === 'auth') {
    const action = subArgs[0] ?? 'status';
    if (action === 'set' && subArgs[1] && subArgs[2]) {
      await client.call('secrets.set', { key: subArgs[1], value: subArgs.slice(2).join(' ') });
      out(output === 'json' ? `${JSON.stringify({ ok: true, key: subArgs[1] })}\n` : `Stored encrypted credential "${subArgs[1]}".\n`);
      return 0;
    }
    if (action === 'delete' && subArgs[1]) {
      await client.call('secrets.delete', { key: subArgs[1] });
      out(output === 'json' ? `${JSON.stringify({ ok: true, deleted: subArgs[1] })}\n` : `Deleted credential "${subArgs[1]}".\n`);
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
      out(`Stored Secrets (${secs.secrets.length}): ${secs.secrets.map((s) => s.key).join(', ') || '(none)'}\n`);
      out(`Configured Providers (${report.configuredProviders.length}): ${report.configuredProviders.join(', ') || '(none)'}\n`);
      for (const d of report.drivers) {
        out(`  driver ${d.id.padEnd(13)} installed=${d.installed} authenticated=${d.authenticated}\n`);
      }
    }
    return 0;
  }

  if (command === 'fleet') {
    const action = subArgs[0] ?? 'list';
    if (action === 'stop' && subArgs[1]) {
      const res = await client.call('fleet.stop', { nodeId: subArgs[1] });
      out(output === 'json' ? `${JSON.stringify(res)}\n` : `Stopped fleet node ${subArgs[1]}.\n`);
      return 0;
    }
    if (action === 'clean') {
      const res = await client.call<{ cleaned: number }>('fleet.clean', {});
      out(output === 'json' ? `${JSON.stringify(res)}\n` : `Fleet clean: removed ${res.cleaned} finished node(s).\n`);
      return 0;
    }
    if (action === 'wait' && subArgs[1]) {
      const targetId = subArgs[1];
      let settledWait = false;
      let finishWait!: (code: number, msg?: string) => void;
      const waitPromise = new Promise<{ readonly code: number; readonly msg?: string }>((resolveWait) => {
        finishWait = (code, msg) => {
          if (settledWait) return;
          settledWait = true;
          resolveWait(msg ? { code, msg } : { code });
        };
      });
      // Subscribe BEFORE calling fleet.list to eliminate lost-wakeup races
      const unsubEvents = client.subscribeEvents((env) => {
        if (env.event.type === 'fleet.upserted' && env.event.node.id === targetId && env.event.node.status !== 'running' && env.event.node.status !== 'waiting') {
          finishWait(0);
        } else if (env.event.type === 'fleet.removed' && env.event.nodeId === targetId) {
          finishWait(0);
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
        ? setTimeout(() => finishWait(124, `Timed out waiting on fleet node ${targetId}`), timeoutMs)
        : null;
      try {
        const check = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground: true });
        const node = check.nodes.find((n) => n.id === targetId);
        if (!node) {
          if (output === 'json' || output === 'stream-json') {
            out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'usage_error', error: `Fleet node not found: ${targetId}` })}\n`);
          } else {
            errOut(`Fleet node not found: ${targetId}\n`);
          }
          return 2;
        }
        if (node.status !== 'running' && node.status !== 'waiting') {
          out(output === 'json' ? `${JSON.stringify(node)}\n` : `Node ${targetId} already settled (${node.status}).\n`);
          return 0;
        }
        const waited = await waitPromise;
        if (waited.code !== 0) {
          if (output === 'json' || output === 'stream-json') {
            out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: waited.code === 124 ? 'timeout' : waited.code === 130 ? 'cancelled' : 'disconnected', error: waited.msg })}\n`);
          } else if (waited.msg) {
            errOut(`${waited.msg}\n`);
          }
          return waited.code;
        }
        out(output === 'json' ? `${JSON.stringify({ ok: true, nodeId: targetId })}\n` : `Node ${targetId} completed.\n`);
        return 0;
      } finally {
        if (timer) clearTimeout(timer);
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
        unsubEvents();
        unsubState();
      }
    }
    const includeBackground = Boolean(showAll) || subArgs.includes('--all');
    const res = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground });
    if (output === 'json') printVal(res);
    else out(renderAgentCockpitPane(true, res.nodes));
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
