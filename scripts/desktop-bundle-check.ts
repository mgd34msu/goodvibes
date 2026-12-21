import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

interface TauriWindowConfig {
  readonly label?: string;
  readonly title?: string;
  readonly visible?: boolean;
}

interface TauriConfig {
  readonly build?: {
    readonly frontendDist?: string;
  };
  readonly app?: {
    readonly windows?: readonly TauriWindowConfig[];
    readonly security?: {
      readonly csp?: string | null;
    };
  };
}

interface TauriCapability {
  readonly identifier?: string;
  readonly windows?: readonly string[];
  readonly permissions?: readonly (string | { readonly identifier?: string })[];
}

function extractLocalAssetRefs(indexHtml: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const attrRe = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

  for (const match of indexHtml.matchAll(attrRe)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!raw) continue;
    if (/^(?:https?:|wss?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/)/i.test(raw)) {
      continue;
    }
    const clean = raw.split(/[?#]/)[0] ?? '';
    if (!clean) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      refs.push(clean);
    }
  }

  return refs;
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const rawPart of csp.split(';')) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const name = tokens[0]?.toLowerCase();
    if (!name) continue;
    map.set(name, tokens.slice(1));
  }
  return map;
}

function parseBuildRsCommands(buildRsSource: string): string[] {
  const commandsMatch = /\.commands\s*\(\s*&\s*\[([\s\S]*?)\]\s*\)/.exec(buildRsSource);
  if (!commandsMatch) {
    return [];
  }
  const block = commandsMatch[1] ?? '';
  const commands: string[] = [];
  for (const m of block.matchAll(/"([a-zA-Z0-9_]+)"/g)) {
    const cmd = m[1];
    if (cmd && !commands.includes(cmd)) {
      commands.push(cmd);
    }
  }
  return commands;
}

function collectPermissionIds(capability: TauriCapability): Set<string> {
  const ids = new Set<string>();
  for (const perm of capability.permissions ?? []) {
    if (typeof perm === 'string') {
      ids.add(perm);
    } else if (perm && typeof perm === 'object' && typeof perm.identifier === 'string') {
      ids.add(perm.identifier);
    }
  }
  return ids;
}

function main(): void {
  const violations: string[] = [];

  const distRoot = resolve('apps/web/dist');
  const indexHtmlPath = join(distRoot, 'index.html');
  const tauriConfPath = resolve('apps/desktop/src-tauri/tauri.conf.json');
  const capabilityPath = resolve('apps/desktop/src-tauri/capabilities/default.json');
  const buildRsPath = resolve('apps/desktop/src-tauri/build.rs');

  // 1. Verify apps/web/dist/index.html and every local src= / href= asset
  let verifiedAssetCount = 0;
  if (!existsSync(indexHtmlPath)) {
    violations.push(`Missing built frontend entry at ${indexHtmlPath} (run \`bun run build:web\` first)`);
  } else {
    const indexHtml = readFileSync(indexHtmlPath, 'utf8');
    const localRefs = extractLocalAssetRefs(indexHtml);
    if (localRefs.length === 0) {
      violations.push('apps/web/dist/index.html contains zero local src=/href= asset references');
    }
    const normalizedRoot = `${distRoot}${sep}`;
    for (const ref of localRefs) {
      const stripped = ref.replace(/^\/+/, '');
      const fullPath = resolve(distRoot, stripped);
      if (fullPath !== distRoot && !fullPath.startsWith(normalizedRoot)) {
        violations.push(`index.html asset reference "${ref}" escapes ${distRoot}`);
        continue;
      }
      if (!existsSync(fullPath)) {
        violations.push(`index.html references missing asset "${ref}" (expected at ${fullPath})`);
        continue;
      }
      const st = statSync(fullPath);
      if (!st.isFile() || st.size <= 0) {
        violations.push(`index.html asset "${ref}" is not a non-empty file (size=${st.size})`);
        continue;
      }
      verifiedAssetCount += 1;
    }
  }

  // 2. Parse apps/desktop/src-tauri/tauri.conf.json
  if (!existsSync(tauriConfPath)) {
    violations.push(`Missing Tauri config: ${tauriConfPath}`);
  } else {
    const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf8')) as TauriConfig;

    // Confirm frontendDist resolves to apps/web/dist
    const configuredDist = tauriConf.build?.frontendDist;
    if (!configuredDist) {
      violations.push('tauri.conf.json missing build.frontendDist');
    } else {
      const resolvedConfiguredDist = resolve(dirname(tauriConfPath), configuredDist);
      if (resolvedConfiguredDist !== distRoot) {
        violations.push(
          `tauri.conf.json build.frontendDist resolves to ${resolvedConfiguredDist}, expected ${distRoot}`,
        );
      }
    }

    // Confirm "main" window (explicit label === "main" or Tauri v2 default unlabeled window) has visible: false
    const windows = tauriConf.app?.windows ?? [];
    const mainWindow = windows.find((w) => w.label === 'main' || w.label === undefined);
    if (!mainWindow) {
      violations.push('tauri.conf.json missing "main" window definition under app.windows');
    } else if (mainWindow.visible !== false) {
      violations.push(
        `tauri.conf.json "main" window must set "visible": false to prevent first-paint flash (got ${String(mainWindow.visible)})`,
      );
    }

    // Verify CSP directives
    const csp = tauriConf.app?.security?.csp;
    if (typeof csp !== 'string' || csp.trim().length === 0) {
      violations.push('tauri.conf.json missing non-empty app.security.csp');
    } else {
      const directives = parseCspDirectives(csp);
      const defaultSrc = directives.get('default-src') ?? [];
      const scriptSrc = directives.get('script-src') ?? [];
      const connectSrc = directives.get('connect-src') ?? [];
      const objectSrc = directives.get('object-src') ?? [];

      if (!defaultSrc.includes("'self'")) {
        violations.push("tauri.conf.json CSP default-src must permit 'self'");
      }
      if (!scriptSrc.includes("'self'")) {
        violations.push("tauri.conf.json CSP script-src must permit 'self'");
      }

      const requiredConnectTokens = [
        "'self'",
        'ws://127.0.0.1:*',
        'http://127.0.0.1:*',
        'wss:',
        'https:',
      ] as const;
      for (const token of requiredConnectTokens) {
        if (!connectSrc.includes(token)) {
          violations.push(`tauri.conf.json CSP connect-src must permit "${token}"`);
        }
      }

      if (objectSrc.length !== 1 || objectSrc[0] !== "'none'") {
        violations.push(
          `tauri.conf.json CSP must forbid object-src with "'none'" (got: ${objectSrc.join(' ') || '<missing>'})`,
        );
      }
    }
  }

  // 3. Verify every IPC command in build.rs is permitted in capabilities/default.json
  let ipcCommandCount = 0;
  if (!existsSync(buildRsPath)) {
    violations.push(`Missing Tauri build script: ${buildRsPath}`);
  } else if (!existsSync(capabilityPath)) {
    violations.push(`Missing Tauri capability file: ${capabilityPath}`);
  } else {
    const buildRs = readFileSync(buildRsPath, 'utf8');
    const commands = parseBuildRsCommands(buildRs);
    ipcCommandCount = commands.length;
    if (commands.length === 0) {
      violations.push('Failed to parse any IPC commands from apps/desktop/src-tauri/build.rs');
    }

    const requiredCommands = [
      'get_daemon_boot_diagnostics',
      'restart_local_daemon',
      'open_preview_window',
      'close_preview_window',
      'capture_desktop_screenshot',
      'transcribe_desktop_speech',
      'reveal_in_file_manager',
      'open_workspace_file',
    ] as const;
    for (const reqCmd of requiredCommands) {
      if (!commands.includes(reqCmd)) {
        violations.push(`apps/desktop/src-tauri/build.rs missing required IPC command "${reqCmd}"`);
      }
    }
    for (const removedCmd of ['load_window_state', 'save_window_state'] as const) {
      if (commands.includes(removedCmd)) {
        violations.push(`apps/desktop/src-tauri/build.rs still declares removed dead IPC command "${removedCmd}"`);
      }
    }

    const capability = JSON.parse(readFileSync(capabilityPath, 'utf8')) as TauriCapability;
    const permIds = collectPermissionIds(capability);
    if (!permIds.has('core:window:allow-show')) {
      violations.push(
        'apps/desktop/src-tauri/capabilities/default.json must include "core:window:allow-show" when main window starts with visible: false',
      );
    }

    for (const cmd of commands) {
      const expectedPerm = `allow-${cmd.replace(/_/g, '-')}`;
      if (!permIds.has(expectedPerm)) {
        violations.push(
          `IPC command "${cmd}" declared in build.rs is missing permission "${expectedPerm}" in capabilities/default.json`,
        );
      }
    }
  }

  if (violations.length > 0) {
    console.error(`desktop-bundle:check FAILED (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(
    `desktop-bundle:check OK (${verifiedAssetCount} index.html assets verified non-empty; main window visible=false; CSP hardened; ${ipcCommandCount}/${ipcCommandCount} build.rs IPC commands permitted in capabilities/default.json).`,
  );
}

main();
