import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

interface TauriWindowConfig {
  readonly label?: string;
  readonly title?: string;
  readonly visible?: boolean;
}

interface TauriBundleConfig {
  readonly active?: boolean;
  readonly targets?: string | readonly string[];
  readonly icon?: readonly string[];
  readonly category?: string;
  readonly shortDescription?: string;
  readonly longDescription?: string;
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
  readonly bundle?: TauriBundleConfig;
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
  let verifiedIconCount = 0;
  let verifiedBundleTargets = '';
  if (!existsSync(tauriConfPath)) {
    violations.push(`Missing Tauri config: ${tauriConfPath}`);
  } else {
    const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf8')) as TauriConfig;
    const tauriRoot = dirname(tauriConfPath);
    const normalizedTauriRoot = `${tauriRoot}${sep}`;

    // Confirm frontendDist resolves to apps/web/dist
    const configuredDist = tauriConf.build?.frontendDist;
    if (!configuredDist) {
      violations.push('tauri.conf.json missing build.frontendDist');
    } else {
      const resolvedConfiguredDist = resolve(tauriRoot, configuredDist);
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

    // Verify Tauri v2 bundle metadata, targets, and icon assets
    const bundle = tauriConf.bundle;
    if (!bundle) {
      violations.push('tauri.conf.json missing "bundle" section');
    } else {
      if (bundle.active !== true) {
        violations.push(
          `tauri.conf.json bundle.active must be true for packaged desktop install images (got ${String(bundle.active)})`,
        );
      }

      const targets = bundle.targets;
      if (targets === 'all') {
        verifiedBundleTargets = 'all';
      } else if (Array.isArray(targets) && targets.length > 0) {
        const lowerTargets = new Set(targets.map((t) => t.toLowerCase()));
        const requiredTargets = ['appimage', 'deb', 'dmg'] as const;
        for (const reqTarget of requiredTargets) {
          if (!lowerTargets.has(reqTarget)) {
            violations.push(
              `tauri.conf.json bundle.targets must include "${reqTarget}" for Linux/macOS packaging`,
            );
          }
        }
        verifiedBundleTargets = targets.join(',');
      } else {
        violations.push(
          'tauri.conf.json bundle.targets must be "all" or an array including Linux (appimage, deb) and macOS (dmg) targets',
        );
      }

      const icons = bundle.icon ?? [];
      if (icons.length === 0) {
        violations.push('tauri.conf.json bundle.icon must list desktop icon assets');
      } else {
        const hasPng = icons.some((p) => p.toLowerCase().endsWith('.png'));
        const hasIcns = icons.some((p) => p.toLowerCase().endsWith('.icns'));
        const hasIco = icons.some((p) => p.toLowerCase().endsWith('.ico'));
        if (!hasPng || !hasIcns || !hasIco) {
          violations.push(
            'tauri.conf.json bundle.icon must include PNG, .icns (macOS), and .ico icon assets',
          );
        }

        for (const iconRel of icons) {
          const iconPath = resolve(tauriRoot, iconRel);
          if (iconPath !== tauriRoot && !iconPath.startsWith(normalizedTauriRoot)) {
            violations.push(`tauri.conf.json bundle.icon entry "${iconRel}" escapes ${tauriRoot}`);
            continue;
          }
          if (!existsSync(iconPath)) {
            violations.push(`tauri.conf.json bundle.icon references missing file "${iconRel}" (expected at ${iconPath})`);
            continue;
          }
          const st = statSync(iconPath);
          if (!st.isFile() || st.size <= 0) {
            violations.push(`tauri.conf.json bundle.icon file "${iconRel}" is empty or not a regular file`);
            continue;
          }
          const header = readFileSync(iconPath).subarray(0, 8);
          const lower = iconRel.toLowerCase();
          if (lower.endsWith('.png')) {
            const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
            if (header.length < 8 || !header.equals(pngMagic)) {
              violations.push(`tauri.conf.json bundle.icon "${iconRel}" does not have a valid PNG header`);
              continue;
            }
          } else if (lower.endsWith('.icns')) {
            if (header.subarray(0, 4).toString('ascii') !== 'icns') {
              violations.push(`tauri.conf.json bundle.icon "${iconRel}" does not have a valid ICNS header`);
              continue;
            }
          } else if (lower.endsWith('.ico')) {
            if (header.length < 4 || header[0] !== 0 || header[1] !== 0 || header[2] !== 1 || header[3] !== 0) {
              violations.push(`tauri.conf.json bundle.icon "${iconRel}" does not have a valid ICO header`);
              continue;
            }
          }
          verifiedIconCount += 1;
        }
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
    `desktop-bundle:check OK (${verifiedAssetCount} index.html assets verified non-empty; bundle active [${verifiedBundleTargets}] with ${verifiedIconCount} valid icons; main window visible=false; CSP hardened; ${ipcCommandCount}/${ipcCommandCount} build.rs IPC commands permitted in capabilities/default.json).`,
  );
}

main();
