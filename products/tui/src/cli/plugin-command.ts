import { closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverPlugins, getPluginDirectories, PluginManager } from '@goodvibes/engine/platform/platform/plugins';
import { validateManifestV2 } from '@/runtime/index.ts';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { formatRefusal, RefusalError } from '@goodvibes/engine/errors';
import type { CliCommandOutput, CliCommandRuntime } from '@goodvibes/engine/terminal-shell';
import { stripAllAnsi } from '@goodvibes/engine/terminal-shell/ansi-sanitize';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { handlePluginBundlesCommand } from '@goodvibes/engine/terminal-shell/plugin-bundles-command';
import { installPluginFromGitSpec } from '@goodvibes/engine/terminal-shell/plugin-git-install';
import { pluginTrustConfirmation, runPluginTrustSubcommand, type PluginTrustControls } from '@goodvibes/engine/terminal-shell/plugin-trust-command';
import { GOODVIBES_TUI_SURFACE_ROOT } from '../config/surface.ts';

// ---------------------------------------------------------------------------
// `goodvibes plugin init` / `plugin validate`, scaffold and check plugins
// against the SAME classic loader the running TUI uses (PluginManager wraps
// discoverPlugins from @goodvibes/engine/platform/platform/plugins). The pass/fail
// verdict is the real loader's acceptance: we run discoverPlugins against the
// target directory (isolated from the operator's own plugin folders) and check
// whether it accepts the directory. Reasons for a rejected manifest are sourced
// from the platform's validateManifestV2 (string|null) plus observable file facts,
// no second manifest schema is defined here.
// ---------------------------------------------------------------------------

const UNTRUSTED_CLI_CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/** Strip ANSI/VT500 escape sequences, C0/C1 controls, and Unicode bidi overrides from untrusted CLI fields. */
function sanitizeCliText(raw: string): string {
  return stripAllAnsi(raw).replace(UNTRUSTED_CLI_CTRL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

interface PluginValidation {
  readonly ok: boolean;
  readonly path: string;
  readonly reasons: readonly string[];
  readonly manifestName?: string;
  readonly manifestVersion?: string;
}

function validatePluginDirectory(dirPath: string, workingDirectory?: string): PluginValidation {
  const resolved = workingDirectory ? resolve(workingDirectory, dirPath) : resolve(dirPath);
  if (!existsSync(resolved)) {
    return { ok: false, path: resolved, reasons: ['directory not found.'] };
  }
  const manifestPath = join(resolved, 'manifest.json');

  // Authoritative verdict: the real classic loader's discovery scan.
  // Use a unique private temp directory so standard plugin folders do not exist and cannot be shadowed.
  const base = mkdtempSync(join(tmpdir(), 'goodvibes-plugin-validate-'));
  let discovered: ReturnType<typeof discoverPlugins>;
  try {
    discovered = discoverPlugins({
      cwd: base,
      homeDir: base,
      additionalDirectories: [dirname(resolved)],
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  const match = discovered.find((plugin) => resolve(plugin.pluginDir) === resolved);
  if (match) {
    return {
      ok: true,
      path: resolved,
      reasons: [],
      manifestName: match.manifest.name,
      manifestVersion: match.manifest.version,
    };
  }

  // Rejected, explain why, delegating field checks to the platform validator.
  const reasons: string[] = [];
  if (!existsSync(manifestPath)) {
    reasons.push('manifest.json not found in the plugin directory.');
    return { ok: false, path: resolved, reasons };
  }
  let manifest: unknown;
  let fd: number | undefined;
  try {
    fd = openSync(manifestPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) {
      reasons.push('manifest.json is not a regular file.');
      return { ok: false, path: resolved, reasons };
    }
    manifest = JSON.parse(readFileSync(fd, 'utf-8'));
  } catch (error) {
    reasons.push(`manifest.json is not valid JSON; ${summarizeError(error)}`);
    return { ok: false, path: resolved, reasons };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const fieldReason = validateManifestV2(manifest);
  if (fieldReason) {
    reasons.push(fieldReason);
  } else {
    reasons.push('the plugin loader did not accept this directory; if "main" is set it must be a relative path.');
  }
  return { ok: false, path: resolved, reasons };
}

/**
 * Whether the apps load a plugin from this folder: the loader reads only the
 * folders directly inside its search directories (the project's
 * `.goodvibes/plugins`, searched when an app runs in this project, and the
 * user's `~/.goodvibes/plugins`).
 */
interface PluginPlacement {
  readonly searched: boolean;
  readonly searchDirectories: readonly string[];
}

function pluginPlacement(pluginDir: string, runtime: CliCommandRuntime): PluginPlacement {
  const searchDirectories = getPluginDirectories({ cwd: runtime.workingDirectory, homeDir: runtime.homeDirectory }).map((dir) => resolve(dir));
  return { searched: searchDirectories.includes(dirname(resolve(runtime.workingDirectory, pluginDir))), searchDirectories };
}

function placementLines(placement: PluginPlacement, name: string | undefined): string[] {
  if (!placement.searched) {
    return [
      `  NOT LOADED  no app loads a plugin from this folder: plugins are read only from folders directly inside ${placement.searchDirectories.map(sanitizeCliText).join(' or ')}.`,
      '  Move the folder into one of them, then enable it.',
    ];
  }
  return [`  next: a plugin starts disabled. In the terminal app or the Agent, switch ${name ? sanitizeCliText(name) : 'it'} on: o on it in the Plugins tab of Tools and extensions (no restart needed).`];
}

function renderValidation(result: PluginValidation, json: boolean, placement: PluginPlacement): CliCommandOutput {
  if (json) {
    return { output: JSON.stringify({ ...result, loadedFromHere: placement.searched, searchDirectories: placement.searchDirectories }, null, 2), exitCode: result.ok ? 0 : 1 };
  }
  const lines = ['GoodVibes plugin validation', `  path: ${sanitizeCliText(result.path)}`];
  if (result.ok) {
    lines.push(`  PASS  ${sanitizeCliText(result.manifestName ?? '')} v${sanitizeCliText(result.manifestVersion ?? '')}: the plugin loader accepts this manifest and entry.`);
    lines.push(...placementLines(placement, result.manifestName));
  } else {
    lines.push('  FAIL  the plugin loader rejects this directory:');
    for (const reason of result.reasons) lines.push(`    - ${sanitizeCliText(reason)}`);
  }
  return { output: lines.join('\n'), exitCode: result.ok ? 0 : 1 };
}

const ENTRY_FILE_CONTENTS = `// Minimal GoodVibes plugin entry point.
// The loader calls init(api) once after the plugin is loaded.
export function init(api) {
  // Register commands, tools, or hooks through the sandboxed api here. A tool,
  // provider or hook needs "capabilities" in manifest.json (e.g. "register.tool")
  // and the limited trust tier: goodvibes plugin trust <name> limited.
  void api;
}
`;

function usageRefusal(usage: string, json: boolean): CliCommandOutput {
  return {
    output: json ? JSON.stringify({ ok: false, code: 'usage', error: usage }, null, 2) : usage,
    exitCode: 2,
  };
}

function handlePluginInit(runtime: CliCommandRuntime, initArgs: readonly string[]): CliCommandOutput {
  const json = runtime.cli.flags.outputFormat === 'json';
  const name = initArgs[0];
  if (!name) {
    return usageRefusal('Usage: goodvibes plugin init <name> [directory]', json);
  }
  // The same rule the loader applies, checked before anything is written so a
  // scaffold is never created that the loader would then ignore.
  const nameProblem = validateManifestV2({ name, version: '0.1.0', description: '' });
  if (nameProblem) {
    return {
      output: json
        ? JSON.stringify({ ok: false, reason: nameProblem }, null, 2)
        : `Cannot create the plugin: ${sanitizeCliText(nameProblem)}.`,
      exitCode: 2,
    };
  }
  const dirArg = initArgs[1];
  const targetDir = dirArg
    ? resolve(runtime.workingDirectory, dirArg)
    : join(runtime.workingDirectory, '.goodvibes', 'plugins', name);
  const manifestPath = join(targetDir, 'manifest.json');
  const placement = pluginPlacement(targetDir, runtime);
  if (existsSync(manifestPath)) {
    return {
      output: json
        ? JSON.stringify({ ok: false, path: targetDir, reason: 'a plugin already exists here' }, null, 2)
        : `A plugin already exists at ${sanitizeCliText(targetDir)} (manifest.json present). Choose another name or directory.`,
      exitCode: 1,
    };
  }

  const manifest = {
    name,
    version: '0.1.0',
    description: `${name} plugin`,
    main: 'index.js',
  };
  try {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
    writeFileSync(join(targetDir, 'index.js'), ENTRY_FILE_CONTENTS, 'utf-8');
  } catch (error) {
    return {
      output: json
        ? JSON.stringify({ ok: false, path: targetDir, reason: summarizeError(error) }, null, 2)
        : `Failed to scaffold plugin at ${sanitizeCliText(targetDir)}; ${sanitizeCliText(summarizeError(error))}`,
      exitCode: 1,
    };
  }

  // Prove the freshly scaffolded plugin passes our own validation path.
  const validation = validatePluginDirectory(targetDir, runtime.workingDirectory);
  if (json) {
    return {
      output: JSON.stringify({ ok: validation.ok, path: targetDir, created: ['manifest.json', 'index.js'], validation, loadedFromHere: placement.searched, searchDirectories: placement.searchDirectories }, null, 2),
      exitCode: validation.ok ? 0 : 1,
    };
  }
  const lines = [
    `Scaffolded plugin "${sanitizeCliText(name)}" at ${sanitizeCliText(targetDir)}`,
    '  created: manifest.json, index.js',
    validation.ok
      ? '  validation: PASS; the plugin loader accepts this manifest and entry.'
      : `  validation: FAIL; ${validation.reasons.map(sanitizeCliText).join('; ')}`,
    ...(validation.ok ? placementLines(placement, name) : []),
  ];
  return { output: lines.join('\n'), exitCode: validation.ok ? 0 : 1 };
}

/**
 * `goodvibes plugin trust|verify|capabilities`: the same lines as `/plugin` in
 * the terminal and agent apps, for a machine run without them (a daemon host).
 * No plugin is loaded; the tier goes to the trust file every app shares, and
 * each app applies it the next time it starts the plugin.
 */
async function handlePluginTrustCli(runtime: CliCommandRuntime, args: readonly string[], confirmed: boolean): Promise<CliCommandOutput> {
  const json = runtime.cli.flags.outputFormat === 'json';
  const goodvibesHome = join(runtime.homeDirectory, '.goodvibes');
  const stateFilePath = join(goodvibesHome, GOODVIBES_TUI_SURFACE_ROOT, 'plugins.json');
  const manager = new PluginManager({
    pathOptions: { cwd: runtime.workingDirectory, homeDir: runtime.homeDirectory },
    stateFilePath,
    trustFilePath: join(goodvibesHome, 'plugin-trust.json'),
  });
  // The publisher keys saved as trusted publisher keys (Tools and extensions, Plugins), read without loading (or rewriting) that app's state.
  const savedKey = (name: string): string | undefined => {
    try {
      const keys = (JSON.parse(readFileSync(stateFilePath, 'utf-8')) as { publisherKeys?: Record<string, unknown> }).publisherKeys;
      const key = keys?.[name];
      return typeof key === 'string' ? key : undefined;
    } catch {
      return undefined;
    }
  };
  const controls: PluginTrustControls = {
    list: () => manager.list(),
    capabilities: (name) => manager.capabilities(name),
    verify: (name, key = savedKey(name)) => manager.verify(name, key),
    trust: (name, tier, note) => manager.trust(name, tier, note),
    trustSigned: (name, key = savedKey(name)) => manager.trustSigned(name, key),
    setPublisherKey: () => ({ ok: false, error: 'save a publisher key from the terminal or agent app: k on the plugin in the Plugins tab of Tools and extensions' }),
  };
  const question = pluginTrustConfirmation(controls, args);
  if (question && !confirmed) {
    const error = `${question.title.replace(/\?$/, '')}: not done. ${question.detail}\nRun the same line with --yes to confirm it.`;
    return {
      output: json
        ? JSON.stringify({ ok: false, code: 'confirmation_required', title: question.title, detail: question.detail, error }, null, 2)
        : error,
      exitCode: 2,
    };
  }
  const lines: string[] = [];
  try {
    const handled = await runPluginTrustSubcommand(controls, args, (text) => lines.push(text));
    if (!handled) {
      return usageRefusal('Usage: goodvibes plugin trust <name> <untrusted|limited|trusted> [note] | verify <name> | capabilities <name>', json);
    }
  } catch (error) {
    if (!(error instanceof RefusalError)) throw error;
    const text = formatRefusal(error.refusal).split('/plugin ').join('goodvibes plugin ');
    return {
      output: json
        ? JSON.stringify({
            ok: false,
            code: error.refusal.code,
            state: error.refusal.state,
            reason: error.refusal.reason,
            next: error.refusal.next.map((step) => step.split('/plugin ').join('goodvibes plugin ')),
            error: text,
          }, null, 2)
        : text,
      exitCode: error.refusal.code === 'USAGE' ? 2 : 1,
    };
  }
  const text = lines.join('\n');
  return {
    output: json ? JSON.stringify({ ok: true, subcommand: args[0], target: args[1], lines, output: text }, null, 2) : text,
    exitCode: 0,
  };
}

interface ParsedPluginOptionArgs {
  readonly positionals: readonly string[];
  readonly firstPositionalIndex: number;
  readonly yes: boolean;
  readonly ref: string | undefined;
  readonly sha256: string | undefined;
  readonly error: string | undefined;
}

function parsePluginOptionArgs(optionArgs: readonly string[]): ParsedPluginOptionArgs {
  const positionals: string[] = [];
  let firstPositionalIndex = -1;
  let yes = false;
  let ref: string | undefined;
  let sha256: string | undefined;
  for (let i = 0; i < optionArgs.length; i += 1) {
    const token = optionArgs[i]!;
    if (token === '--yes' || token === '-y') {
      yes = true;
      continue;
    }
    if (token === '--ref' || token.startsWith('--ref=')) {
      if (ref !== undefined) {
        return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--ref may only be given once.' };
      }
      if (token === '--ref') {
        const next = optionArgs[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith('-')) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--ref requires a value.' };
        }
        ref = next;
        i += 1;
      } else {
        const val = token.slice('--ref='.length);
        if (val.length === 0) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--ref requires a value.' };
        }
        ref = val;
      }
      continue;
    }
    if (token === '--sha256' || token.startsWith('--sha256=')) {
      if (sha256 !== undefined) {
        return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--sha256 may only be given once.' };
      }
      if (token === '--sha256') {
        const next = optionArgs[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith('-')) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--sha256 requires a value.' };
        }
        sha256 = next;
        i += 1;
      } else {
        const val = token.slice('--sha256='.length);
        if (val.length === 0) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--sha256 requires a value.' };
        }
        sha256 = val;
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      return { positionals, firstPositionalIndex, yes, ref, sha256, error: `Unknown option: ${sanitizeCliText(token)}` };
    }
    if (firstPositionalIndex < 0) firstPositionalIndex = i;
    positionals.push(token);
  }
  return { positionals, firstPositionalIndex, yes, ref, sha256, error: undefined };
}

export async function handlePluginCommand(runtime: CliCommandRuntime): Promise<CliCommandOutput> {
  const json = runtime.cli.flags.outputFormat === 'json';
  const optionArgs = optionArgsOf(runtime.cli);
  const literalArgs = runtime.cli.literalArgs ?? [];
  const parsed = parsePluginOptionArgs(optionArgs);
  if (parsed.error) {
    return usageRefusal(parsed.error, json);
  }
  const { positionals: preLiteralPositionals, firstPositionalIndex } = parsed;
  const [sub, ...restPositionals] = preLiteralPositionals;
  const positionals = [...restPositionals, ...literalArgs];
  const confirmed = runtime.cli.flags.yes || parsed.yes;
  if (sub === 'init') {
    if (parsed.yes || parsed.ref !== undefined || parsed.sha256 !== undefined || positionals.length < 1 || positionals.length > 2) {
      return usageRefusal('Usage: goodvibes plugin init <name> [directory]', json);
    }
    return handlePluginInit(runtime, positionals);
  }
  if (sub === 'validate') {
    if (parsed.yes || parsed.ref !== undefined || parsed.sha256 !== undefined || positionals.length !== 1) {
      return usageRefusal('Usage: goodvibes plugin validate <path>', json);
    }
    const target = positionals[0]!;
    return renderValidation(validatePluginDirectory(target, runtime.workingDirectory), json, pluginPlacement(target, runtime));
  }
  if (sub === 'install') {
    if (parsed.sha256 !== undefined) {
      return usageRefusal(
        '--sha256 is only supported by "goodvibes plugin bundles install"; "goodvibes plugin install" does not accept --sha256.',
        json,
      );
    }
    if (positionals.length !== 1) {
      return usageRefusal('Usage: goodvibes plugin install git:<url>[@ref] [--ref <ref>] [--yes]', json);
    }
    return installPluginFromGitSpec({
      spec: positionals[0]!,
      ...(parsed.ref !== undefined ? { ref: parsed.ref } : {}),
      binary: 'goodvibes',
      confirmed,
      json,
      homeDirectory: runtime.homeDirectory,
    });
  }
  if (sub === 'bundles') {
    const bundlesOptionArgs = [
      ...optionArgs.slice(0, firstPositionalIndex),
      ...optionArgs.slice(firstPositionalIndex + 1),
    ];
    const bundlesArgs = literalArgs.length > 0 ? [...bundlesOptionArgs, '--', ...literalArgs] : bundlesOptionArgs;
    return handlePluginBundlesCommand(runtime, bundlesArgs, {
      binary: 'goodvibes',
      confirmed: runtime.cli.flags.yes,
      // No /marketplace command: the script form of the capability (a person has "roll back" on Tools and extensions, Installed).
      rollbackHint: (receipt) => `goodvibes do marketplace.rollback --input kind=${sanitizeCliText(receipt.kind)} --input entry=${sanitizeCliText(receipt.entry.id)} --input scope=${sanitizeCliText(receipt.scope)}`,
    });
  }
  if (sub === 'trust' || sub === 'verify' || sub === 'capabilities') {
    if (parsed.ref !== undefined || parsed.sha256 !== undefined) {
      return usageRefusal('Usage: goodvibes plugin trust <name> <untrusted|limited|trusted> [note] | verify <name> | capabilities <name>', json);
    }
    if ((sub === 'verify' || sub === 'capabilities') && (parsed.yes || positionals.length !== 1)) {
      return usageRefusal(`Usage: goodvibes plugin ${sub} <name>`, json);
    }
    return handlePluginTrustCli(runtime, [sub, ...positionals], confirmed);
  }
  return usageRefusal('Usage: goodvibes plugin [init <name> [directory]|validate <path>|install git:<url>[@ref] [--ref <ref>] [--yes]|bundles browse|install|uninstall|list|trust <name> <tier>|verify <name>|capabilities <name>]', json);
}
