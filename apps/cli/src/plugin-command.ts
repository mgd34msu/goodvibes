import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StoppedCallError, whyNotDone } from '@goodvibes/client-runtime';
import {
  askedCapabilities,
  asksForTrust,
  newerOnesDownLine,
  panelWithRows,
  PLUGIN_SOURCE_KINDS,
  pluginSourceKind,
  pluginStateLabel,
  pluginStateSentence,
  runsOnce,
  trustMeans,
  type PanelRowsAnswer,
  type PanelTablePart,
} from '@goodvibes/contracts';
import { acquireHomeSingleWriterLock } from '@goodvibes/kernel';
import { loadManagedPolicy, notInManagedPolicy, type ManagedPolicy } from '@goodvibes/policy';
import { realPath, type DnsLookupFn, type pinnedHttpRequestAnyAddress } from '@goodvibes/sandbox';
import {
  type BundleKind,
  type BundleManifestV1,
  BundlePinRefusal,
  checkMinRuntimeVersion,
  DEFAULT_PLUGIN_RUNTIME_VERSION,
  deletionsEnded,
  fetchAndVerifyBundle,
  fetchCatalog,
  installVerifiedBundle,
  leftOutLines,
  listInstalledBundles,
  MAX_MANIFEST_BYTES,
  type PinnedBundleSource,
  planBundleActivation,
  pluginLogFile,
  type PluginManifest,
  PLUGIN_NAME_RE,
  PluginTrustStore,
  type PluginTrustTier,
  readCatalogFile,
  removePluginFolders,
  signPluginManifest,
  uninstallBundle,
  unpackBundleArchive,
  validateBundleManifest,
  validatePluginManifest,
  validatePluginSignature,
  type PluginPanelForm,
  type PluginPanelMetric,
  type PluginPanelProgress,
  type PluginPanelTab,
  type VerifiedBundle,
} from '@goodvibes/tools-core';
import {
  buildPluginPackage,
  formatStructuredPanelWidgetsText,
  validatePluginDirectoryBundleAndLimits,
} from './plugin-build.ts';
import { readRegularFileBounded, verifyCliMarketplaceCatalog } from './plugin-catalog-policy.ts';
import { posixSingleQuote } from './ssh-remote.ts';
import { plainLines, sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import { PLUGINS_OVER_SSH } from './tui/settings-toggles.ts';
import { doStoppably } from './command-failure-text.ts';
import type { SlashCommandContext } from './commands.ts';

const MAX_KEY_FILE_BYTES = 64 * 1024;
const KNOWN_BUNDLE_TRUST_KINDS = new Set(['plugin', 'skill', 'hook-pack', 'policy-pack']);

const BUNDLE_NPM_SUPPLY_CHAIN_WARNING = [
  'Warning (--bundle-npm): Bundling third-party npm dependencies strictly from <pluginDir>/node_modules/.',
  '  - Always install third-party packages with `npm install --ignore-scripts` or `bun install --ignore-scripts`.',
  '  - Bundled npm code runs inside the plugin QuickJS sandbox and inherits all capabilities declared by the plugin manifest.',
].join('\n');

function splitQualifiedTrustId(rawId: string): { readonly kind?: string | undefined; readonly bareId: string } {
  const colonIdx = rawId.indexOf(':');
  if (colonIdx > 0) {
    const prefix = rawId.slice(0, colonIdx);
    const rest = rawId.slice(colonIdx + 1);
    if (KNOWN_BUNDLE_TRUST_KINDS.has(prefix) && rest.length > 0) {
      return { kind: prefix, bareId: rest };
    }
  }
  return { bareId: rawId };
}

/** What the service does when it runs: removes a bundle, its trust, its log, its folders, what a plugin has stored with `api.storage`, and what was chosen for its skills. */
async function uninstallWithoutService(dataDir: string, id: string, trustStore: PluginTrustStore): Promise<boolean> {
  const ecosystemDir = join(dataDir, 'ecosystem');
  const homeLock = acquireHomeSingleWriterLock(dataDir);
  try {
    const before = listInstalledBundles(ecosystemDir);
    if (!uninstallBundle(ecosystemDir, id, { trustStore })) return false;
    const left = listInstalledBundles(ecosystemDir);
    const gone = before.find((one) => !left.some((other) => other.id === one.id && other.kind === one.kind));
    if (gone && !left.some((other) => other.id === gone.id)) rmSync(pluginLogFile(dataDir, gone.id), { force: true });
    const dbPath = join(dataDir, 'goodvibes.db');
    if (gone && existsSync(dbPath)) {
      const db = new Database(dbPath);
      try {
        const has = (table: string): boolean => db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
        // An earlier version has made neither, or only the first one.
        if (gone.kind === 'plugin' && has('plugin_kv_pieces')) {
          db.query('DELETE FROM plugin_kv_pieces WHERE value_id IN (SELECT value_id FROM plugin_kv_storage WHERE plugin_id = ? AND value_id IS NOT NULL)').run(gone.id);
        }
        if (gone.kind === 'plugin' && has('plugin_kv_storage')) db.query('DELETE FROM plugin_kv_storage WHERE plugin_id = ?').run(gone.id);
        if (has('mod_skill_choices')) db.query('DELETE FROM mod_skill_choices WHERE plugin = ?').run(gone.id);
      } finally {
        db.close();
      }
    }
    if (gone) await removePluginFolders(dataDir, gone.kind, gone.id);
    await deletionsEnded();
    return true;
  } finally {
    homeLock.release();
  }
}

/** An argument in a command that is shown for copying. */
function shownArgument(value: string): string {
  const shown = sanitizeDisplayText(value);
  return /^[\w./:@%+=,-]+$/.test(shown) ? shown : posixSingleQuote(shown);
}

/** What the command for installing a plugin of a catalog says beside its address. */
function sourceOptions({ kind, location, ref }: PinnedBundleSource): string {
  const branch = kind === 'git' ? ref?.trim() : undefined;
  return `${kind === pluginSourceKind(location, branch) ? '' : ` --source ${kind}`}${branch ? ` --ref ${shownArgument(branch)}` : ''}`;
}

const readCatalogAt = (path: string): unknown => readCatalogFile(existsSync(path) ? realPath(path) : path);

function readFlag(args: readonly string[], name: string, valueFlags: ReadonlySet<string> = VALUE_FLAGS): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') break;
    if (a === name) {
      const next = args[i + 1];
      if (next === undefined || next === '--' || next.startsWith('-')) {
        return undefined;
      }
      return next;
    }
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    if (a.startsWith('-') && !a.includes('=') && valueFlags.has(a)) {
      i += 1;
    }
  }
  return undefined;
}

/** Match any form of a flag (`--name` or `--name=...`); use ONLY for forbidden-flag rejection. */
function hasAnyFlagForm(args: readonly string[], name: string, valueFlags: ReadonlySet<string> = VALUE_FLAGS): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') break;
    if (a === name || a.startsWith(`${name}=`)) return true;
    if (a.startsWith('-') && !a.includes('=') && valueFlags.has(a)) {
      i += 1;
    }
  }
  return false;
}

/**
 * Parse a strictly valueless boolean flag (matching `cli.ts` `assertNoValue()`):
 * accepts exact `--flag` / `-f`, skips values belonging to `VALUE_FLAGS`, and returns an error
 * on any `--flag=value` (e.g. `--yes=false`) so `--flag=false` can NEVER silently evaluate to `true`.
 */
function readBooleanFlag(
  args: readonly string[],
  names: readonly string[],
  valueFlags: ReadonlySet<string> = VALUE_FLAGS,
): { readonly value: boolean; readonly error?: string | undefined } {
  let present = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') break;
    let matched = false;
    for (const name of names) {
      if (a === name) {
        present = true;
        matched = true;
      } else if (a.startsWith(`${name}=`)) {
        return { value: false, error: `Flag "${name}" does not accept a value` };
      }
    }
    if (!matched && a.startsWith('-') && !a.includes('=') && valueFlags.has(a)) {
      i += 1;
    }
  }
  return { value: present };
}

function positionalArgs(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const flag = eq >= 0 ? a.slice(0, eq) : a;
      if (eq < 0 && valueFlags.has(flag)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

const VALUE_FLAGS = new Set([
  '--sha256',
  '--source',
  '--ref',
  '--id',
  '--kind',
  '--out',
  '--manifest',
  '--index',
  '--dir',
  '--key',
  '--pubkey',
  '--trust-tier',
  '--trusted-publisher',
  '--min-sequence',
  '--width',
  '--height',
]);

/** With which options each command goes, besides those for all of them. */
const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  status: [],
  reload: [],
  unload: ['--all'],
  panel: ['--width', '--height'],
  'bundles list': [],
  'bundles browse': ['--require-signed', '--trusted-publisher', '--min-sequence'],
  'bundles install': ['--sha256', '--source', '--ref'],
  'bundles uninstall': [],
  init: ['--id', '--kind', '--out'],
  build: ['--dir', '--out', '--bundle-npm'],
  validate: ['--dir', '--manifest', '--index', '--require-signed', '--trusted-publisher', '--min-sequence'],
  sign: ['--dir', '--key'],
  verify: ['--dir', '--pubkey', '--require-code-digests'],
  trust: ['--dir', '--pubkey', '--confirm-unsigned'],
};
const OPTIONS_FOR_ALL = ['--json', '--yes', '-y'];
/** They are refused with a sentence of their own. */
const REFUSED_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  'bundles browse': ['--allow-localhost'],
  'bundles install': ['--allow-localhost', '--trust-tier'],
};
const OTHER_NAMES: Readonly<Record<string, string>> = { panels: 'panel', pack: 'build', 'bundles remove': 'bundles uninstall' };

/** What is wrong with the options of a command. A misspelled one that was passed over would leave out what it asks for. */
function optionProblem(subArgs: readonly string[]): string | undefined {
  const words = subArgs[0]?.toLowerCase() === 'bundles' ? 2 : 1;
  const typed = subArgs.slice(0, words).join(' ').toLowerCase();
  const command = OTHER_NAMES[typed] ?? typed;
  const own = COMMAND_OPTIONS[command];
  // The words behind `plugin run` are for the plugin.
  if (!own) return undefined;
  const known = new Set([...own, ...OPTIONS_FOR_ALL, ...(REFUSED_OPTIONS[command] ?? [])]);
  for (let i = words; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!;
    if (arg === '--') return undefined;
    if (!arg.startsWith('-')) continue;
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (!known.has(name)) {
      return `Unknown option "${name}" for \`goodvibes plugin ${command}\`. ${own.length === 0 ? 'It has no options of its own.' : `It has ${own.join(', ')}.`}`;
    }
    if (eq >= 0 || !VALUE_FLAGS.has(name)) continue;
    const value = subArgs[i + 1];
    if (value === undefined || value.startsWith('-')) return `The option ${name} needs a value behind it.`;
    i += 1;
  }
  return undefined;
}

export interface PluginPanelListEntry {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly hasActions?: boolean | undefined;
}

export interface RenderedPluginPanelSection {
  readonly heading?: string | undefined;
  readonly body: string;
}

export interface RenderedPluginPanelAction {
  readonly id: string;
  readonly label: string;
  readonly style?: string | undefined;
}

export interface RenderedPluginPanelData {
  readonly pluginId?: string | undefined;
  readonly id?: string | undefined;
  readonly title?: string | undefined;
  readonly content?: string | undefined;
  readonly structured?: {
    readonly title?: string | undefined;
    readonly text?: string | undefined;
    readonly sections?: readonly RenderedPluginPanelSection[] | undefined;
    readonly actions?: readonly RenderedPluginPanelAction[] | undefined;
    readonly metrics?: readonly PluginPanelMetric[] | undefined;
    readonly table?: PanelTablePart | undefined;
    readonly markdown?: string | undefined;
    readonly progress?: readonly PluginPanelProgress[] | undefined;
    readonly form?: PluginPanelForm | undefined;
    readonly tabs?: readonly PluginPanelTab[] | undefined;
    readonly uiHtml?: string | undefined;
  } | undefined;
  readonly hasActions?: boolean | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  /** The project it was made for. */
  readonly worksIn?: string | undefined;
}

export function extractPluginPanelsFromList(res: Record<string, unknown> | null | undefined): PluginPanelListEntry[] {
  const surfaces = res && typeof res === 'object' ? (res['surfaces'] as Record<string, unknown> | undefined) : undefined;
  const rawPanels = surfaces && Array.isArray(surfaces['panels']) ? (surfaces['panels'] as unknown[]) : [];
  const panels: PluginPanelListEntry[] = [];
  for (const item of rawPanels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const pluginId = typeof rec['pluginId'] === 'string' ? rec['pluginId'].trim() : '';
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    if (!id) continue;
    const title = typeof rec['title'] === 'string' && rec['title'].trim() ? rec['title'].trim() : id;
    const hasActions = rec['hasActions'] === true;
    panels.push({ pluginId, id, title, hasActions });
  }
  return panels;
}

export function formatPluginPanelList(
  panels: readonly PluginPanelListEntry[],
  commandPrefix = '/panels',
): string {
  if (panels.length === 0) {
    return 'No plugin has a page.\n';
  }
  const lines = panels.map((p) => {
    const key = p.pluginId ? `${p.pluginId}:${p.id}` : p.id;
    return `  ${sanitizeDisplayText(key)} — ${sanitizeDisplayText(p.title)}${p.hasActions ? ' (with actions)' : ''}`;
  });
  return [
    `Pages of plugins (${panels.length}):`,
    ...lines,
    `${commandPrefix} <page> shows one, ${commandPrefix} <page> <action> does one of its actions.`,
    '',
  ].join('\n');
}

/** The panel with every row of its table. */
async function renderWholePanel(
  rpc: <R>(method: string, params: Record<string, unknown>) => Promise<R>,
  params: { readonly panelId: string; readonly width: number; readonly height: number; readonly workspaceRoot: string },
): Promise<RenderedPluginPanelData> {
  for (;;) {
    const panel = await rpc<RenderedPluginPanelData>('plugins.renderPanel', params);
    const whole = await panelWithRows(panel, Infinity, (request) => rpc<PanelRowsAnswer>('plugins.panelRows', { ...request }));
    // Without it, the plugin was loaded again in between
    if (whole) return whole;
  }
}

export function formatRenderedPluginPanel(
  panel: RenderedPluginPanelData,
  commandPrefix = '/panels',
): string {
  const panelKey = panel.pluginId && panel.id
    ? `${panel.pluginId}:${panel.id}`
    : (panel.id ?? '');
  const headerTitle = sanitizeDisplayText(panel.structured?.title || panel.title || panelKey || 'Plugin Panel');
  const lines: string[] = [];
  lines.push(panelKey ? `=== ${headerTitle} (${sanitizeDisplayText(panelKey)}) ===` : `=== ${headerTitle} ===`);
  if (panel.worksIn) lines.push(`Works in ${sanitizeDisplayText(panel.worksIn)}`, '');

  const structured = panel.structured;
  const bodyParts: string[] = [];
  if (structured) {
    bodyParts.push(...formatStructuredPanelWidgetsText(structured));
  }
  if (bodyParts.length === 0 && typeof panel.content === 'string' && panel.content.length > 0) {
    bodyParts.push(plainLines(panel.content).join('\n'));
  }

  if (bodyParts.length > 0) {
    lines.push(bodyParts.join('\n\n'));
  } else {
    lines.push('This page is empty.');
  }

  const actions = Array.isArray(structured?.actions) ? structured.actions : [];
  if (actions.length > 0) {
    lines.push('');
    lines.push('Actions:');
    actions.forEach((act, idx) => {
      const styleTag = act.style && act.style !== 'default' ? ` (${sanitizeDisplayText(act.style)})` : '';
      lines.push(`  ${idx + 1}. ${sanitizeDisplayText(act.label)} [${sanitizeDisplayText(act.id)}]${styleTag}`);
    });
    if (panelKey) {
      lines.push(`${commandPrefix} ${sanitizeDisplayText(panelKey)} <action> does one.`);
    }
  } else if (panel.hasActions && panelKey) {
    lines.push('');
    lines.push(`This page has actions. ${commandPrefix} ${sanitizeDisplayText(panelKey)} <action> does one.`);
  }

  return `${lines.join('\n')}\n`;
}

export function formatPluginPanelActionResult(
  panelId: string,
  actionId: string,
  invoked: Record<string, unknown>,
): string {
  const safePanel = sanitizeDisplayText(panelId);
  const safeAction = sanitizeDisplayText(actionId);
  if (typeof invoked['message'] === 'string' && invoked['message'].trim()) {
    return `${safePanel}, ${safeAction}: ${sanitizeDisplayText(invoked['message'].trim())}\n`;
  }
  if (invoked['result'] !== undefined) {
    const formatted = typeof invoked['result'] === 'string'
      ? sanitizeDisplayText(invoked['result'])
      : sanitizeDisplayText(JSON.stringify(invoked['result'], null, 2));
    return `${safePanel}, ${safeAction}: ${formatted}\n`;
  }
  return `${safePanel}, ${safeAction}: done.\n`;
}

export interface PluginReloadSummary {
  readonly count?: number | undefined;
  readonly activeCount?: number | undefined;
  readonly failedCount: number;
  readonly quarantinedCount: number;
  /** Says how many of them run in their older versions. */
  readonly newerDown?: string | undefined;
  readonly detail?: string | undefined;
}

/**
 * Parse both the canonical daemon `plugins.reload` response (`{ plugins: PluginRuntimeStatus[] }`)
 * and legacy shapes (`{ reloaded, loaded, failed, count }`) into a consistent summary.
 */
export function summarizePluginsReloadResponse(res: Record<string, unknown>): PluginReloadSummary {
  const detail = typeof res['message'] === 'string' && res['message'].trim()
    ? sanitizeDisplayText(res['message'].trim())
    : undefined;
  if (Array.isArray(res['plugins'])) {
    const plugins = res['plugins'] as Array<Record<string, unknown>>;
    let activeCount = 0;
    let failedCount = 0;
    let quarantinedCount = 0;
    for (const p of plugins) {
      const st = String(p['state'] ?? p['status'] ?? '').toLowerCase();
      if (st === 'active' || st === 'loaded') activeCount += 1;
      else if (st === 'error' || st === 'failed') failedCount += 1;
      else if (st === 'quarantined') quarantinedCount += 1;
    }
    return {
      count: activeCount,
      activeCount,
      failedCount,
      quarantinedCount,
      newerDown: newerOnesDownLine(plugins),
      ...(detail ? { detail } : {}),
    };
  }
  const reloadedList = Array.isArray(res['reloaded']) ? res['reloaded'] : undefined;
  const loadedList = Array.isArray(res['loaded']) ? res['loaded'] : undefined;
  const failedList = Array.isArray(res['failed']) ? res['failed'] : undefined;
  const count = typeof res['count'] === 'number'
    ? res['count']
    : (reloadedList?.length ?? loadedList?.length);
  const failedCount = failedList?.length ?? 0;
  return {
    ...(count !== undefined ? { count } : {}),
    failedCount,
    quarantinedCount: 0,
    ...(detail ? { detail } : {}),
  };
}

/** What became of the plugins when they were loaded again. */
export function reloadedPluginsLine({ count, failedCount, quarantinedCount, newerDown, detail }: PluginReloadSummary): string {
  const running = count === undefined ? 'The plugins were loaded again.' : count === 1 ? '1 plugin runs again.' : `${count} plugins run again.`;
  return [
    running,
    newerDown,
    failedCount > 0 ? `${failedCount} didn't start.` : undefined,
    quarantinedCount > 0 ? `${quarantinedCount} held back.` : undefined,
    detail,
  ].filter(Boolean).join(' ');
}

interface LoadedPlugin {
  readonly isRunning: boolean;
  /** It runs, and all of it works. */
  readonly isWhole: boolean;
  readonly text: string;
}

/** What became of the one plugin (`id` or `kind:id`) that `plugins.reload` was to load. */
export function loadedPluginText(res: Record<string, unknown>, id: string, shownName = id): LoadedPlugin {
  const plugins = Array.isArray(res['plugins']) ? (res['plugins'] as Array<Record<string, unknown>>) : [];
  const own = plugins.filter((p) => p['id'] === id || `${String(p['kind'] ?? 'plugin')}:${String(p['id'])}` === id);
  if (own.length === 0) return { isRunning: false, isWhole: false, text: `"${sanitizeDisplayText(shownName)}" is not installed.` };
  const { state, reason } = own.find((p) => p['state'] !== 'active') ?? own.find((p) => p['reason']) ?? own[0]!;
  const why = typeof reason === 'string' ? reason.trim() : '';
  const isRunning = state === 'active';
  return { isRunning, isWhole: isRunning && !why, text: sanitizeDisplayText(pluginStateSentence(shownName, String(state), why)) };
}

/** Says why a plugin with this trust will not run, as far as its manifest tells. */
function heldBackText(shownName: string, manifest: BundleManifestV1, trustTier: PluginTrustTier): string | undefined {
  const runtime = checkMinRuntimeVersion(DEFAULT_PLUGIN_RUNTIME_VERSION, manifest.minRuntimeVersion);
  const { quarantine } = planBundleActivation(manifest, { trustTier });
  const why = !runtime.ok ? runtime.reason : quarantine.required ? quarantine.reason : undefined;
  return why === undefined ? undefined : sanitizeDisplayText(pluginStateSentence(shownName, 'quarantined', why));
}

/** What `plugins.unload` ended: `id` alone, or all of them. */
function stoppedPluginsLine(stopped: readonly string[], id: string | undefined): string {
  if (stopped.length > 0) return `Stopped: ${stopped.join(', ')}.`;
  return id ? `"${sanitizeDisplayText(id)}" was not running.` : 'No plugin was running.';
}

/** A plugin in a list: what it is, whether it runs, how far it is trusted, and why it doesn't run. */
function pluginLine(p: Readonly<Record<string, unknown>>): string {
  const state = pluginStateLabel(String(p['state'] ?? p['status'] ?? (p['enabled'] === false ? 'disabled' : 'loaded')));
  const reason = typeof p['reason'] === 'string' ? p['reason'].trim() : '';
  return sanitizeDisplayText(
    `${String(p['id'] ?? p['name'] ?? 'unknown')}${p['version'] ? `@${String(p['version'])}` : ''}`
    + ` [${state}${p['trustTier'] ? `, ${String(p['trustTier'])}` : ''}]${reason ? ` (${reason})` : ''}`,
  );
}

/** What a plugin's command wrote, or else what it returned, with the lines it has. */
export function saidByPluginCommand(name: string, answer: { readonly output?: unknown; readonly result?: unknown } | undefined): string {
  const result = answer?.result;
  const written = Array.isArray(answer?.output) ? answer.output.map(String).join('\n') : '';
  const returned = typeof result === 'string' ? result : result === undefined ? '' : JSON.stringify(result, null, 2);
  const said = plainLines(written.trim() ? written : returned).join('\n');
  return said || `The command "${sanitizeDisplayText(name)}" is done.`;
}

const NEEDS_SERVICE = 'GoodVibes has to be running for this.';

/**
 * Local CLI handler for `goodvibes plugin ...` and `goodvibes plugin bundles ...`.
 * What is installed, trusted or removed stands in `~/.goodvibes/v4/` and needs no running service (never touches v3
 * `~/.goodvibes/v3/`). `status`, `reload`, `run`, `panel` and `unload` are about the plugins that run, and need one.
 *
 * What always holds:
 * - Bundles ALWAYS install at `untrusted` (`--trust-tier` on `install` is forbidden).
 * - Public marketplace/bundle URLs NEVER bypass SSRF guards (`--allow-localhost` is forbidden).
 * - Escalating to `trusted` via `plugin trust <id> trusted` requires either verified Ed25519 signature
 *   (`--pubkey` + `--dir`) or explicit `--yes`/`--confirm-unsigned` acknowledgement.
 * - All untrusted manifest/index/receipt/error fields pass through fixed-point `sanitizeDisplayText()`.
 */
export async function handlePluginSubcommand(input: {
  readonly subArgs: readonly string[];
  readonly cwd: string;
  readonly dataDir: string;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly yes?: boolean | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly pinnedRequestImpl?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly managedPolicy?: ManagedPolicy | null | undefined;
  readonly managedPolicyPath?: string | undefined;
  readonly callDaemonRpc?: (<T>(method: string, params: Record<string, unknown>) => Promise<T>) | undefined;
  readonly withDaemonRpc?: (<T>(fn: (callRpc: <R>(method: string, params: Record<string, unknown>) => Promise<R>) => Promise<T>) => Promise<T>) | undefined;
  /** Asks the running service; nothing when none is running, and none is started for it. */
  readonly callRunningService?: (<T>(method: string, params: Record<string, unknown>) => Promise<{ readonly result: T } | undefined>) | undefined;
}): Promise<number> {
  const { subArgs, cwd, dataDir, output, out, errOut } = input;
  const jsonFlag = readBooleanFlag(subArgs, ['--json']);
  const isJson = output === 'json' || output === 'stream-json' || jsonFlag.value;
  const ecosystemDir = join(dataDir, 'ecosystem');
  const trustStore = new PluginTrustStore(join(dataDir, 'plugin-trust.json'));

  const emit = (val: unknown, textFallback: string): void => {
    if (isJson) {
      out(`${JSON.stringify(val, null, 2)}\n`);
    } else {
      out(textFallback);
    }
  };

  const emitError = (rawMessage: string, exitCode: number, code = 'error'): number => {
    const safeMsg = sanitizeDisplayText(rawMessage);
    if (isJson) {
      out(`${JSON.stringify({ ok: false, error: safeMsg, code }, null, 2)}\n`);
    } else {
      errOut(`${safeMsg}\n`);
    }
    return exitCode;
  };

  /** `what` was not done. One that the person stopped has not failed. */
  const emitNotDone = (what: string, err: unknown, code: string, exitCode = 1): number => (
    err instanceof StoppedCallError ? emitError(err.message, 130, 'stopped') : emitError(whyNotDone(what, err), exitCode, code)
  );

  const stoppable = <T>(what: string, work: (stop: AbortSignal) => Promise<T>): Promise<T> =>
    doStoppably(work, () => errOut(`Loading ${what}. Ctrl+C stops it.\n`));

  if (jsonFlag.error) {
    return emitError(jsonFlag.error, 2, 'usage_error');
  }

  let managedPolicy: ManagedPolicy | null = null;
  try {
    managedPolicy = input.managedPolicy !== undefined
      ? input.managedPolicy
      : loadManagedPolicy(input.managedPolicyPath ? { policyPath: input.managedPolicyPath } : undefined);
  } catch (err) {
    return emitError(err instanceof Error ? err.message : String(err), 1, 'managed_policy_error');
  }

  const enforceThirdPartyPluginsAllowed = (pluginId?: string): number | null => {
    if (managedPolicy?.limits?.allowThirdPartyPlugins === false) {
      return emitError(notInManagedPolicy(managedPolicy, 'any plugins'), 1, 'managed_policy_refusal');
    }
    if (pluginId && managedPolicy?.lockedSettings && (Object.hasOwn(managedPolicy.lockedSettings, 'plugins.allowed') || Object.hasOwn(managedPolicy.lockedSettings, 'plugins.allowlist'))) {
      const rawAllowlist = managedPolicy.lockedSettings['plugins.allowed'] ?? managedPolicy.lockedSettings['plugins.allowlist'];
      const denyAllowlist = () => emitError(notInManagedPolicy(managedPolicy, `the plugin "${pluginId}"`), 1, 'managed_policy_refusal');
      if (!Array.isArray(rawAllowlist) || !rawAllowlist.every((entry): entry is string => typeof entry === 'string')) return denyAllowlist();
      const allowSet = new Set(rawAllowlist.map((entry) => entry.trim().toLowerCase()).filter((s) => s.length > 0));
      const { kind, bareId } = splitQualifiedTrustId(pluginId);
      const lowerBare = bareId.toLowerCase();
      if (!allowSet.has(lowerBare) && !allowSet.has(`${(kind ?? 'plugin').toLowerCase()}:${lowerBare}`)) return denyAllowlist();
    }
    return null;
  };

  const resolveCatalogVerifyOptions = (
    flagArgs: readonly string[],
    rawParsed: unknown,
    recordSequenceFloor: boolean,
  ) => verifyCliMarketplaceCatalog({
    flagArgs,
    rawParsed,
    dataDir,
    managedPolicy,
    valueFlags: VALUE_FLAGS,
    readFlag,
    readBooleanFlag,
    recordSequenceFloor,
  });

  const hasDaemonRpc = Boolean(input.withDaemonRpc || input.callDaemonRpc);
  const runDaemonSession = async <T>(
    fn: (rpc: <R>(method: string, params: Record<string, unknown>) => Promise<R>) => Promise<T>,
  ): Promise<T> => {
    if (input.withDaemonRpc) return input.withDaemonRpc(fn);
    if (input.callDaemonRpc) return fn(input.callDaemonRpc);
    throw new Error(NEEDS_SERVICE);
  };

  /**
   * Tell what was changed with the installed plugins, once a running service goes by it. With `isToRun` also what of it doesn't
   * work then. `heldBack` is what is known of that without a service.
   */
  const emitPluginChange = async (
    id: string,
    value: Readonly<Record<string, unknown>>,
    text: string,
    { isToRun = false, heldBack = '' }: { readonly isToRun?: boolean; readonly heldBack?: string | undefined } = {},
  ): Promise<void> => {
    let warning = '';
    try {
      const reloaded = await input.callRunningService?.<Record<string, unknown>>('plugins.reload', { id });
      const now = isToRun && reloaded ? loadedPluginText(reloaded.result, id) : undefined;
      if (now && !now.isWhole) warning = now.text;
      if (!reloaded) warning = heldBack;
    } catch (err) {
      warning = `The running service does not go by it yet (${sanitizeDisplayText(err instanceof Error ? err.message : String(err))}). Run "goodvibes plugin reload".`;
    }
    emit({ ...value, ...(warning ? { warning } : {}) }, `${text}\n${warning ? `${warning}\n` : ''}`);
  };

  const action = (subArgs[0] ?? 'help').toLowerCase();
  const rest = subArgs.slice(1);

  if (action === 'help' || action === '--help' || action === '-h') {
    out((await import('./cli/help-texts.ts')).helpForCommand('plugin') ?? '');
    return 0;
  }

  const problem = optionProblem(subArgs);
  if (problem) return emitError(problem, 2, 'usage_error');

  if (action === 'status') {
    if (!hasDaemonRpc) {
      return emitError(NEEDS_SERVICE, 1, 'daemon_unavailable');
    }
    try {
      const res = await runDaemonSession((rpc) => rpc<Record<string, unknown>>('plugins.status', {}));
      const pluginsList = Array.isArray(res['plugins']) ? (res['plugins'] as Array<Record<string, unknown>>) : [];
      const lines = pluginsList.length === 0
        ? 'No plugins are installed.\n'
        : `${pluginsList.map(pluginLine).join('\n')}\n`;
      emit({ ok: true, ...res }, lines);
      return 0;
    } catch (err) {
      return emitNotDone('The plugins could not be read', err, 'plugin_status_failed');
    }
  }

  if (action === 'reload') {
    if (!hasDaemonRpc) {
      return emitError(NEEDS_SERVICE, 1, 'daemon_unavailable');
    }
    const id = positionalArgs(rest, VALUE_FLAGS)[0]?.trim();
    try {
      const res = await runDaemonSession((rpc) => rpc<Record<string, unknown>>('plugins.reload', id ? { id } : {}));
      const { isRunning, text } = id ? loadedPluginText(res, id) : { isRunning: true, text: reloadedPluginsLine(summarizePluginsReloadResponse(res)) };
      if (!isRunning) return emitError(text, 1, 'plugin_reload_failed');
      emit({ ok: true, ...res }, `${text}\n`);
      return 0;
    } catch (err) {
      return emitNotDone('The plugins could not be loaded again', err, 'plugin_reload_failed');
    }
  }

  if (action === 'run' || action === 'invoke') {
    const policyRefusal = enforceThirdPartyPluginsAllowed();
    if (policyRefusal !== null) return policyRefusal;
    if (!hasDaemonRpc) {
      return emitError(NEEDS_SERVICE, 1, 'daemon_unavailable');
    }
    const filteredArgs: string[] = [];
    let afterSeparator = false;
    for (const a of rest) {
      if (!afterSeparator && a === '--') {
        afterSeparator = true;
        continue;
      }
      if (!afterSeparator && a === '--json') continue;
      filteredArgs.push(a);
    }
    const rawName = filteredArgs[0]?.trim().replace(/^\/+/, '');
    if (!rawName) {
      return emitError('Usage: goodvibes plugin run <command-name> [args...]', 2, 'usage_error');
    }
    const cmdArgs = filteredArgs.slice(1).join(' ');
    try {
      const res = await runDaemonSession((rpc) => rpc<Record<string, unknown>>('plugins.invokeCommand', {
        name: rawName,
        ...(cmdArgs ? { args: cmdArgs } : {}),
        workspaceRoot: cwd,
      }));
      emit({ ok: true, ...res }, `${saidByPluginCommand(rawName, res)}\n`);
      return 0;
    } catch (err) {
      return emitNotDone(`The command "${rawName}" failed`, err, 'plugin_command_failed');
    }
  }

  if (action === 'panel' || action === 'panels') {
    if (!hasDaemonRpc) {
      return emitError(NEEDS_SERVICE, 1, 'daemon_unavailable');
    }
    const rawWidth = readFlag(rest, '--width');
    const rawHeight = readFlag(rest, '--height');
    let width = 80;
    let height = 24;
    if (rawWidth !== undefined) {
      const parsedW = Number.parseInt(rawWidth, 10);
      if (!Number.isFinite(parsedW) || parsedW < 10 || parsedW > 400) {
        return emitError('--width takes a whole number from 10 to 400.', 2, 'usage_error');
      }
      width = parsedW;
    }
    if (rawHeight !== undefined) {
      const parsedH = Number.parseInt(rawHeight, 10);
      if (!Number.isFinite(parsedH) || parsedH < 4 || parsedH > 200) {
        return emitError('--height takes a whole number from 4 to 200.', 2, 'usage_error');
      }
      height = parsedH;
    }
    const pos = positionalArgs(rest, VALUE_FLAGS);
    const panelId = pos[0]?.trim();
    const actionId = pos[1]?.trim();

    if (!panelId) {
      try {
        const res = await runDaemonSession((rpc) => rpc<Record<string, unknown>>('plugins.list', {}));
        const panels = extractPluginPanelsFromList(res);
        emit({ ok: true, panels }, formatPluginPanelList(panels, 'goodvibes plugin panel'));
        return 0;
      } catch (err) {
        return emitNotDone('The pages of the plugins could not be read', err, 'plugin_panel_list_failed');
      }
    }

    if (!actionId) {
      try {
        const rendered = await runDaemonSession((rpc) => renderWholePanel(rpc, { panelId, width, height, workspaceRoot: cwd }));
        emit({ ok: true, ...rendered }, formatRenderedPluginPanel(rendered, 'goodvibes plugin panel'));
        return 0;
      } catch (err) {
        return emitNotDone(`The page "${panelId}" could not be shown`, err, 'plugin_panel_render_failed');
      }
    }

    const panelPolicyRefusal = enforceThirdPartyPluginsAllowed();
    if (panelPolicyRefusal !== null) return panelPolicyRefusal;

    try {
      const { invoked, rendered } = await runDaemonSession(async (rpc) => {
        const actionRes = await rpc<Record<string, unknown>>('plugins.invokePanelAction', {
          panelId,
          actionId,
          workspaceRoot: cwd,
        });
        let panelRes: RenderedPluginPanelData | undefined;
        try {
          panelRes = await renderWholePanel(rpc, { panelId, width, height, workspaceRoot: cwd });
        } catch {
          // Panel may have been unregistered or closed by the action itself
        }
        return { invoked: actionRes, rendered: panelRes };
      });
      const actionText = formatPluginPanelActionResult(panelId, actionId, invoked);
      const renderedText = rendered ? `\n${formatRenderedPluginPanel(rendered, 'goodvibes plugin panel')}` : '';
      emit(
        { ok: true, action: invoked, ...(rendered ? { panel: rendered } : {}) },
        `${actionText}${renderedText}`,
      );
      return 0;
    } catch (err) {
      return emitNotDone(`"${actionId}" on the page "${panelId}" failed`, err, 'plugin_panel_action_failed');
    }
  }

  if (action === 'unload') {
    if (!hasDaemonRpc) {
      return emitError(NEEDS_SERVICE, 1, 'daemon_unavailable');
    }
    const allFlag = readBooleanFlag(rest, ['--all']);
    if (allFlag.error) {
      return emitError(allFlag.error, 2, 'usage_error');
    }
    const pos = positionalArgs(rest, VALUE_FLAGS);
    const pluginId = pos[0]?.trim();
    if (!pluginId && !allFlag.value) {
      return emitError('Usage: goodvibes plugin unload <id> | --all', 2, 'usage_error');
    }
    try {
      const res = await runDaemonSession((rpc) => rpc<Record<string, unknown>>(
        'plugins.unload',
        pluginId ? { id: pluginId } : {},
      ));
      const unloaded = Array.isArray(res['unloaded'])
        ? (res['unloaded'] as unknown[]).map((id) => sanitizeDisplayText(String(id)))
        : [];
      emit({ ok: true, ...res }, `${stoppedPluginsLine(unloaded, pluginId)}\n`);
      return 0;
    } catch (err) {
      return emitNotDone(pluginId ? `"${pluginId}" could not be stopped` : 'The plugins could not be stopped', err, 'plugin_unload_failed');
    }
  }

  if (action === 'bundles') {
    const sub = (rest[0] ?? 'list').toLowerCase();
    const subRest = rest.slice(1);

    if (sub === 'list') {
      // The receipt holds the trust at the install, which is always "untrusted".
      const installed = listInstalledBundles(ecosystemDir).map((b) => {
        const { effectiveTier } = trustStore.tierFor(b.id, b.installDir, undefined, b.kind);
        const isHeldBack = effectiveTier === 'untrusted' || (effectiveTier === 'limited' && asksForTrust(askedCapabilities(b)) !== undefined);
        return { ...b, trustTier: effectiveTier, quarantined: isHeldBack };
      });
      const whyHeldBack = (b: (typeof installed)[number]): string =>
        (b.trustTier === 'untrusted' ? runsOnce(askedCapabilities(b)) : trustMeans(b.trustTier, askedCapabilities(b)));
      const lines =
        installed.length === 0
          ? 'No bundle is installed.\n'
          : `${installed.map((b) => `${sanitizeDisplayText(b.id)}@${sanitizeDisplayText(b.version)} (${sanitizeDisplayText(b.kind)}), ${b.trustTier}, checksum ${sanitizeDisplayText(b.sha256.slice(0, 12))}…${b.quarantined ? ` ${whyHeldBack(b)}` : ''}`).join('\n')}\n`;
      emit({ ok: true, bundles: installed }, lines);
      return 0;
    }

    if (sub === 'uninstall' || sub === 'remove') {
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const id = pos[0]?.trim();
      if (!id) {
        return emitError('Usage: goodvibes plugin bundles uninstall <id>', 2, 'usage_error');
      }
      try {
        const byService = await input.callRunningService?.<{ readonly removed: boolean }>('plugins.bundles.uninstall', { id });
        const removed = byService ? byService.result.removed : await uninstallWithoutService(dataDir, id, trustStore);
        if (!removed) {
          return emitError(`"${sanitizeDisplayText(id)}" is not installed.`, 1, 'not_found');
        }
        emit({ ok: true, removed: id }, `"${sanitizeDisplayText(id)}" is uninstalled.\n`);
        return 0;
      } catch (err) {
        return emitNotDone(`"${id}" could not be uninstalled`, err, 'uninstall_failed');
      }
    }

    if (sub === 'browse') {
      const policyRefusal = enforceThirdPartyPluginsAllowed();
      if (policyRefusal !== null) return policyRefusal;
      if (hasAnyFlagForm(subRest, '--allow-localhost')) {
        return emitError(
          '--allow-localhost does not work here: a catalog comes from a public address, or from a file.',
          2,
          'security_refusal',
        );
      }
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const target = pos[0]?.trim();
      if (!target) {
        return emitError('Usage: goodvibes plugin bundles browse <address or file of a catalog>', 2, 'usage_error');
      }
      try {
        const rawParsed = /^https?:\/\//i.test(target)
          ? await stoppable('the catalog', (stop) => fetchCatalog(target, { stop, dnsLookupFn: input.dnsLookupFn, request: input.pinnedRequestImpl }))
          : readCatalogAt(resolve(cwd, target));
        const verifiedCatalog = resolveCatalogVerifyOptions(subRest, rawParsed, true);
        if (!verifiedCatalog.ok) {
          return emitError(verifiedCatalog.error, verifiedCatalog.exitCode, verifiedCatalog.code);
        }
        const index = verifiedCatalog.index;
        const lines =
          index.bundles.length === 0
            ? 'The catalog is empty.\n'
            : `${index.bundles
                .map(({ id, version, kind, capabilities, description, source }) => [
                  `${sanitizeDisplayText(id)}@${sanitizeDisplayText(version)} (${kind})${capabilities.highRisk ? ' [high risk]' : ''}: ${sanitizeDisplayText(description)}`,
                  `    goodvibes plugin bundles install ${shownArgument(source.location)}${sourceOptions(source)} --sha256 ${source.sha256}`,
                ].join('\n'))
                .join('\n')}\n`;
        emit({ ok: true, index }, lines);
        return 0;
      } catch (err) {
        return emitNotDone('The catalog could not be read', err, 'browse_failed');
      }
    }

    if (sub === 'install') {
      const policyRefusal = enforceThirdPartyPluginsAllowed();
      if (policyRefusal !== null) return policyRefusal;
      if (hasAnyFlagForm(subRest, '--allow-localhost')) {
        return emitError(
          '--allow-localhost does not work here: a bundle comes from a public address, or from a file.',
          2,
          'security_refusal',
        );
      }
      if (hasAnyFlagForm(subRest, '--trust-tier')) {
        return emitError(
          'Nothing is trusted while it is installed, so --trust-tier does not work here. Afterwards: goodvibes plugin trust <id> <limited|trusted>',
          2,
          'security_refusal',
        );
      }
      const yesFlag = readBooleanFlag(subRest, ['--yes', '-y']);
      if (yesFlag.error) {
        return emitError(yesFlag.error, 2, 'usage_error');
      }
      const pos = positionalArgs(subRest, VALUE_FLAGS);
      const refLoc = pos[0]?.trim();
      const sha256 = readFlag(subRest, '--sha256')?.trim() ?? '';
      const gitRef = readFlag(subRest, '--ref')?.trim();
      const confirmYes = yesFlag.value || Boolean(input.yes);
      if (!refLoc) {
        return emitError('Usage: goodvibes plugin bundles install <from> --sha256 <checksum> [--source <git|url|file>] [--ref <branch or tag>] [--yes]', 2, 'usage_error');
      }
      // Fail-closed security invariant: newly installed bundles ALWAYS start at `untrusted`.
      const trustTier: PluginTrustTier = 'untrusted';
      const named = readFlag(subRest, '--source')?.trim().toLowerCase();
      const kind = named === undefined ? pluginSourceKind(refLoc, gitRef) : PLUGIN_SOURCE_KINDS.find((one) => one === named);
      if (!kind) {
        return emitError('--source takes git for a repository, url for an archive on the web, or file for a file of this computer.', 2, 'usage_error');
      }
      if (gitRef && kind !== 'git') {
        return emitError('--ref names a branch or tag of a Git repository. It does not go with --source url or --source file.', 2, 'usage_error');
      }
      const source: PinnedBundleSource = kind === 'git'
        ? { kind, location: refLoc, sha256, ref: gitRef }
        : { kind, location: kind === 'file' ? resolve(cwd, refLoc) : refLoc, sha256 };

      let arrived: VerifiedBundle | undefined;
      try {
        const verified = await stoppable('the plugin', (stop) => fetchAndVerifyBundle(source, { ecosystemDir, stop, dnsLookupFn: input.dnsLookupFn }));
        arrived = verified;
        const unpacked = unpackBundleArchive(verified);
        const qualifiedBundleId = `${unpacked.manifest.kind}:${unpacked.manifest.id}`;
        const allowlistRefusal = enforceThirdPartyPluginsAllowed(qualifiedBundleId);
        if (allowlistRefusal !== null) return allowlistRefusal;
        const plan = planBundleActivation(unpacked.manifest, { trustTier });
        const runtime = checkMinRuntimeVersion(DEFAULT_PLUGIN_RUNTIME_VERSION, unpacked.manifest.minRuntimeVersion);
        const itRuns = `${runtime.ok ? '' : `${sanitizeDisplayText(runtime.reason)} `}${runsOnce(unpacked.manifest.capabilities.runtime)}`;

        if (!confirmYes) {
          const wanted = plan.manifest.capabilities.runtime.map((c) => sanitizeDisplayText(c)).join(', ') || 'nothing';
          const previewText = [
            `${sanitizeDisplayText(plan.manifest.id)}@${sanitizeDisplayText(plan.manifest.version)} (${sanitizeDisplayText(plan.manifest.kind)}) is not installed yet.`,
            `  The checksum is right: ${sanitizeDisplayText(verified.sha256)}`,
            `  Asks for: ${wanted}`,
            `  ${itRuns}`,
            'To install it, run this again with --yes.',
            '',
          ].join('\n');
          emit({ ok: true, preview: true, sha256: verified.sha256, plan }, previewText);
          return 0;
        }

        const receipt = installVerifiedBundle({
          unpacked,
          source,
          sha256: verified.sha256,
          ecosystemDir,
          trustTier,
        });
        const asked = unpacked.manifest.capabilities.runtime;
        const text = `"${sanitizeDisplayText(receipt.id)}@${sanitizeDisplayText(receipt.version)}" is installed in ${sanitizeDisplayText(receipt.installDir)}. ${itRuns} To set that: goodvibes plugin trust ${sanitizeDisplayText(receipt.id)} ${asksForTrust(asked) ? 'trusted' : 'limited'}`;
        await emitPluginChange(`${receipt.kind}:${receipt.id}`, { ok: true, installed: true, receipt }, text);
        return 0;
      } catch (err) {
        const isPin = err instanceof BundlePinRefusal;
        return emitNotDone('Nothing was installed', err, isPin ? 'pin_refusal' : 'install_failed', isPin ? 2 : 1);
      } finally {
        arrived?.close();
        await deletionsEnded();
      }
    }

    return emitError(`Unknown plugin bundles subcommand "${sub}" (expected browse|install|list|uninstall)`, 2, 'usage_error');
  }

  if (action === 'init') {
    const id = readFlag(rest, '--id')?.trim() ?? '';
    const kindRaw = (readFlag(rest, '--kind') ?? 'plugin').trim();
    const outDir = resolve(cwd, readFlag(rest, '--out') ?? id);
    if (!PLUGIN_NAME_RE.test(id)) {
      return emitError('Usage: goodvibes plugin init --id <id> [--kind plugin|skill|hook-pack|policy-pack] [--out <dir>]', 2, 'usage_error');
    }
    if (!['plugin', 'skill', 'hook-pack', 'policy-pack'].includes(kindRaw)) {
      return emitError(`Invalid --kind "${kindRaw}"`, 2, 'usage_error');
    }
    try {
      const files: { readonly path: string; readonly content: string | Uint8Array }[] = [];
      const add = (path: string, content: string | Uint8Array): void => {
        files.push({ path, content });
      };
      const toolName = `${id.replace(/-/g, '_')}_status`.slice(0, 64);
      const defaultPluginCaps = ['register.panel', 'register.command', 'register.tool', 'filesystem.read'] as const;
      const skillRelPath = `skills/${id}/SKILL.md`;
      const bundleFiles: readonly string[] | undefined =
        kindRaw === 'skill'
          ? [skillRelPath]
          : kindRaw === 'hook-pack'
            ? ['hooks.json']
            : kindRaw === 'policy-pack'
              ? ['policy.json']
              : undefined;
      const bundleManifest: BundleManifestV1 & { readonly files?: readonly string[] } = {
        schemaVersion: 1,
        id,
        name: id,
        version: '0.1.0',
        description: `GoodVibes ${kindRaw} bundle ${id}`,
        kind: kindRaw as BundleKind,
        author: 'local',
        ...(bundleFiles ? { files: bundleFiles } : {}),
        capabilities: {
          runtime:
            kindRaw === 'plugin'
              ? [...defaultPluginCaps]
              : kindRaw === 'hook-pack'
                ? ['register.hook']
                : [],
          tools: kindRaw === 'plugin' ? [toolName] : [],
          hooks: kindRaw === 'hook-pack' ? ['pre-tool:*'] : [],
          configDomains: [],
          channels: [],
        },
      };
      add('goodvibes-bundle.json', `${JSON.stringify(bundleManifest, null, 2)}\n`);
      if (kindRaw === 'skill') {
        add(
          skillRelPath,
          [
            '---',
            `name: ${id}`,
            `description: ${bundleManifest.description}`,
            '---',
            '',
            `# ${id}`,
            '',
            `Describe when and how the assistant should apply the ${id} skill.`,
            '',
          ].join('\n'),
        );
      } else if (kindRaw === 'hook-pack') {
        add(
          'hooks.json',
          `${JSON.stringify(
            {
              hooks: [
                {
                  id: `${id}-pre-tool-warn`,
                  stage: 'pre-tool',
                  pattern: 'pre-tool:*',
                  type: 'warn',
                  action: 'warn',
                  message: `Starter hook-pack rule from ${id}`,
                },
              ],
            },
            null,
            2,
          )}\n`,
        );
      } else if (kindRaw === 'policy-pack') {
        add(
          'policy.json',
          `${JSON.stringify(
            {
              version: 1,
              name: id,
              rules: [
                {
                  id: `${id}-default-rule`,
                  action: 'warn',
                  toolPattern: '*',
                  message: `Starter policy-pack rule from ${id}`,
                },
              ],
            },
            null,
            2,
          )}\n`,
        );
      }
      if (kindRaw === 'plugin') {
        const sdkCandidates: string[] = [];
        const envRuntimeDir = process.env['GOODVIBES_RUNTIME_DIR']?.trim() || process.env['GOODVIBES_INSTALL_DIR']?.trim();
        if (envRuntimeDir) sdkCandidates.push(join(envRuntimeDir, 'sdk'));
        const execDir = dirname(resolve(process.execPath));
        sdkCandidates.push(join(execDir, 'sdk'), join(execDir, '..', 'sdk'));
        const goodvibesHome = process.env['GOODVIBES_HOME']?.trim() || join(homedir(), '.goodvibes', 'v4');
        sdkCandidates.push(join(goodvibesHome, 'runtime', 'sdk'));
        // Monorepo source checkout fallback
        sdkCandidates.push(resolve(import.meta.dir, '..', '..', '..', 'packages', 'plugin-sdk'));

        let resolvedSdkDir: string | undefined;
        let resolvedSdkDts: string | undefined;
        for (const candidate of sdkCandidates) {
          const pkgJson = join(candidate, 'package.json');
          if (!existsSync(pkgJson)) continue;
          const dtsDist = join(candidate, 'dist', 'index.d.ts');
          const tsSrc = join(candidate, 'src', 'index.ts');
          if (existsSync(dtsDist)) {
            resolvedSdkDir = candidate;
            resolvedSdkDts = dtsDist;
            break;
          }
          if (existsSync(tsSrc)) {
            resolvedSdkDir = candidate;
            resolvedSdkDts = tsSrc;
            break;
          }
        }

        let localSdkTypesRelPath: string | undefined;
        if (resolvedSdkDts) {
          const targetName = resolvedSdkDts.endsWith('.d.ts') ? 'goodvibes-plugin-sdk.d.ts' : 'goodvibes-plugin-sdk.ts';
          add(`types/${targetName}`, readFileSync(resolvedSdkDts));
          localSdkTypesRelPath = `./types/${targetName}`;
        }

        const sdkDepSpec = resolvedSdkDir
          ? `file:${resolvedSdkDir}`
          : 'https://github.com/mgd34msu/goodvibes/releases/latest/download/goodvibes-plugin-sdk-v4.tgz';

        add(
          'manifest.json',
          `${JSON.stringify(
            {
              name: id,
              version: '0.1.0',
              description: bundleManifest.description,
              main: 'index.ts',
              capabilities: [...defaultPluginCaps],
            },
            null,
            2,
          )}\n`,
        );
        add(
          'package.json',
          `${JSON.stringify({ name: `@goodvibes-plugin/${id}`, version: '0.1.0', private: true, type: 'module', main: 'index.ts', devDependencies: { '@goodvibes/plugin-sdk': sdkDepSpec } }, null, 2)}\n`,
        );
        add(
          'tsconfig.json',
          `${JSON.stringify(
            {
              compilerOptions: {
                target: 'ES2022',
                module: 'ESNext',
                moduleResolution: 'bundler',
                strict: true,
                noEmit: true,
                skipLibCheck: true,
                ...(localSdkTypesRelPath
                  ? { baseUrl: '.', paths: { '@goodvibes/plugin-sdk': [localSdkTypesRelPath] } }
                  : {}),
              },
              include: localSdkTypesRelPath ? ['index.ts', localSdkTypesRelPath] : ['index.ts'],
            },
            null,
            2,
          )}\n`,
        );
        const pluginSource = [
          `/**`,
          ` * GoodVibes v4 Plugin: ${id}`,
          ` *`,
          ` * Imports \`definePlugin\` directly from \`@goodvibes/plugin-sdk\` (provided as an immutable`,
          ` * virtual module inside the QuickJS-WASM sandbox and kept external by \`goodvibes plugin build\`).`,
          ` *`,
          ` * Trust tiers:`,
          ` * - untrusted: never runs, until its trust is set to \`limited\` or \`trusted\``,
          ` * - limited:   isolated QuickJS-WASM sandbox (register.panel, filesystem.read, register.command, register.tool, register.hook, register.provider, register.gateway, register.channel)`,
          ` * - trusted:   + filesystem.write, network.outbound, shell.exec, events:read`,
          ` */`,
          `import { definePlugin, type PluginAPI, type PluginCommandContext, type PluginPanelRenderValue } from '@goodvibes/plugin-sdk';`,
          ``,
          `let actionCount = 0;`,
          `let lastMessage = 'Ready';`,
          ``,
          `const plugin = definePlugin({`,
          `  name: '${id}',`,
          `  version: '0.1.0',`,
          `  description: ${JSON.stringify(bundleManifest.description)},`,
          `  activate(api: PluginAPI) {`,
          `    api.log('info', '${id} activated');`,
          `    // 1. Interactive Panel (\`register.panel\`; active once granted \`limited\` or \`trusted\` tier)`,
          `    api.registerPanel({`,
          `      id: 'overview',`,
          `      title: '${id}',`,
          `      render(_width: number, _height: number): PluginPanelRenderValue {`,
          `        return {`,
          `          title: '${id} Overview',`,
          `          text: \`Status: \${lastMessage} (actions run: \${actionCount})\`,`,
          `          sections: [{ heading: 'Capabilities', body: 'Panel active. Grant \`limited\` trust for sandboxed tools/commands/panels, or verified \`trusted\` for outbound network.' }],`,
          `          actions: [`,
          `            { id: 'ping', label: 'Ping Plugin', style: 'primary' },`,
          `            { id: 'reset', label: 'Reset Counter', style: 'default' },`,
          `          ],`,
          `        };`,
          `      },`,
          `      async onAction(actionId: string) {`,
          `        if (actionId === 'ping') { actionCount += 1; lastMessage = \`Ping #\${actionCount} handled\`; return { ok: true, message: lastMessage }; }`,
          `        if (actionId === 'reset') { actionCount = 0; lastMessage = 'Counter reset'; return { ok: true, message: lastMessage }; }`,
          `        return { ok: false, message: \`Unknown action: \${actionId}\` };`,
          `      },`,
          `    });`,
          `    // 2. Slash Command (requires \`register.command\` + \`limited\` or \`trusted\` tier)`,
          `    try {`,
          `      api.registerCommand('${id}', 'Show status for ${id}', async (args: string, ctx: PluginCommandContext) => {`,
          `        const note = args.trim(); if (note) lastMessage = note;`,
          `        const line = \`${id}: \${lastMessage} (actions: \${actionCount})\`; ctx.print(line); return line;`,
          `      });`,
          `    } catch { api.log('info', 'registerCommand skipped until plugin is granted "limited" trust tier'); }`,
          `    // 3. Agent Tool (requires \`register.tool\` + tool name in goodvibes-bundle.json + \`limited\`/\`trusted\` tier)`,
          `    try {`,
          `      api.registerTool('${toolName}', { type: 'object', properties: { readPath: { type: 'string', description: 'Optional relative workspace file to inspect via api.fs.readText' } } }, async (input: Readonly<Record<string, unknown>>) => {`,
          `        const readPath = typeof input['readPath'] === 'string' ? input['readPath'].trim() : '';`,
          `        let preview: string | undefined;`,
          `        if (readPath && await api.fs.exists(readPath)) { preview = (await api.fs.readText(readPath)).slice(0, 200); }`,
          `        return { plugin: '${id}', status: lastMessage, actionCount, ...(preview !== undefined ? { preview } : {}) };`,
          `      }, { description: 'Inspect ${id} plugin state and optional workspace file metadata.', riskClass: 'read' });`,
          `    } catch { api.log('info', 'registerTool skipped until plugin is granted "limited" trust tier'); }`,
          `  },`,
          `  deactivate() { lastMessage = 'Deactivated'; },`,
          `});`,
          `export const activate = plugin.activate;`,
          `export const deactivate = plugin.deactivate;`,
          `export default plugin;`,
          ``,
        ].join('\n');
        add('index.ts', pluginSource);
      }
      const existing = files.map((f) => f.path).filter((path) => lstatSync(join(outDir, path), { throwIfNoEntry: false }));
      if (existing.length > 0) {
        return emitError(
          `Nothing was written. These files already exist in ${outDir}: ${existing.join(', ')}. Choose another folder with --out, or move them away.`,
          1,
          'files_exist',
        );
      }
      for (const file of files) {
        const target = join(outDir, file.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.content, { flag: 'wx' });
      }
      emit({ ok: true, id, kind: kindRaw, dir: outDir }, `Initialized ${kindRaw} "${sanitizeDisplayText(id)}" in ${sanitizeDisplayText(outDir)}\n`);
      return 0;
    } catch (err) {
      return emitError(`Failed to initialize ${kindRaw}: ${err instanceof Error ? err.message : String(err)}`, 1, 'init_failed');
    }
  }

  if (action === 'build' || action === 'pack') {
    const bundleNpmFlag = readBooleanFlag(rest, ['--bundle-npm']);
    if (bundleNpmFlag.error) {
      return emitError(bundleNpmFlag.error, 2, 'usage_error');
    }
    const bundleNpm = bundleNpmFlag.value;
    const dirFlag = readFlag(rest, '--dir');
    const outFlag = readFlag(rest, '--out');
    const pos = positionalArgs(rest, VALUE_FLAGS);
    const rawSrcDir = dirFlag ?? pos[0];
    if (!rawSrcDir) {
      return emitError('Usage: goodvibes plugin build <dir> [--out <outDir>] [--bundle-npm]', 2, 'usage_error');
    }
    const srcDir = resolve(cwd, rawSrcDir);
    const outDir = outFlag ? resolve(cwd, outFlag) : join(srcDir, 'dist');
    if (bundleNpm) {
      errOut(`${BUNDLE_NPM_SUPPLY_CHAIN_WARNING}\n`);
    }
    try {
      const built = await buildPluginPackage({ srcDir, outDir, bundleNpm, recordFile: join(dataDir, 'plugin-builds.json') });
      const others = built.otherFiles;
      const othersNote = others.length > 0
        ? `Left as it was in that folder: ${sanitizeDisplayText(others.slice(0, 8).join(', '))}${others.length > 8 ? ` and ${others.length - 8} more` : ''}.\n`
        : '';
      const leftOutNote = leftOutLines(built.leftOut).map((line) => `${sanitizeDisplayText(line)}\n`).join('');
      emit(
        { ok: true, ...built, ...(bundleNpm ? { warnings: [BUNDLE_NPM_SUPPLY_CHAIN_WARNING] } : {}) },
        `Built plugin "${sanitizeDisplayText(built.srcDir)}" -> "${sanitizeDisplayText(built.outDir)}" (${built.files.length} files, ${built.bundledBytes} bytes bundled${bundleNpm ? ', --bundle-npm' : ''}).\n${leftOutNote}${othersNote}`,
      );
      return 0;
    } catch (err) {
      return emitError(`Plugin build failed: ${err instanceof Error ? err.message : String(err)}`, 1, 'build_failed');
    }
  }

  if (action === 'validate') {
    const manifestPath = readFlag(rest, '--manifest');
    const indexPath = readFlag(rest, '--index');
    const dirFlag = readFlag(rest, '--dir');
    const pos = positionalArgs(rest, VALUE_FLAGS);
    const targetDirOrPath = dirFlag ?? pos[0];
    if (!manifestPath && !indexPath && !targetDirOrPath) {
      return emitError('Usage: goodvibes plugin validate [<dir>] | --manifest <path> | --index <path>', 2, 'usage_error');
    }
    try {
      if (indexPath) {
        const verifiedCatalog = resolveCatalogVerifyOptions(rest, readCatalogAt(resolve(cwd, indexPath)), false);
        if (!verifiedCatalog.ok) {
          return emitError(verifiedCatalog.error, verifiedCatalog.exitCode, verifiedCatalog.code);
        }
        const parsed = verifiedCatalog.index;
        emit({ ok: true, kind: 'index', version: parsed.version, bundleCount: parsed.bundles.length }, `Valid marketplace index (${parsed.bundles.length} bundles).\n`);
        return 0;
      }

      if (targetDirOrPath && !manifestPath) {
        const absTarget = resolve(cwd, targetDirOrPath);
        if (!existsSync(absTarget)) {
          return emitError(`Plugin path does not exist: ${absTarget}`, 1, 'not_found');
        }
        const st = statSync(absTarget);
        if (st.isDirectory()) {
          const bundleFile = join(absTarget, 'goodvibes-bundle.json');
          const pluginFile = join(absTarget, 'manifest.json');
          const checks: Record<string, unknown> = {};
          const errors: string[] = [];
          let foundAny = false;
          let isPack = false;

          if (existsSync(bundleFile)) {
            foundAny = true;
            const rawBundle = JSON.parse(readRegularFileBounded(bundleFile, MAX_MANIFEST_BYTES)) as Record<string, unknown>;
            const bRes = validateBundleManifest(rawBundle);
            if (!bRes.ok) {
              errors.push(...bRes.errors.map((e) => `goodvibes-bundle.json: ${e}`));
            } else {
              checks['bundleManifest'] = bRes.manifest;
              isPack = bRes.manifest.kind !== 'plugin';
            }
          }
          if (existsSync(pluginFile)) {
            foundAny = true;
            const rawPlugin = JSON.parse(readRegularFileBounded(pluginFile, MAX_MANIFEST_BYTES)) as Record<string, unknown>;
            const pRes = validatePluginManifest(rawPlugin);
            if (!pRes.ok) {
              errors.push(...pRes.errors.map((e) => `manifest.json: ${e}`));
            } else {
              checks['pluginManifest'] = pRes.manifest;
              const mainEntry = pRes.manifest.main ?? 'index.js';
              const entryAbs = resolve(absTarget, mainEntry);
              // The manifest.json of a pack only holds its signature.
              if (!isPack && !existsSync(entryAbs)) {
                errors.push(`manifest.json: entrypoint "${mainEntry}" does not exist`);
              } else if (!isPack) {
                const dryRun = await validatePluginDirectoryBundleAndLimits(absTarget, mainEntry);
                checks['snapshot'] = {
                  fileCount: Object.keys(dryRun.snapshot.files).length,
                  aggregateDigest: dryRun.snapshot.aggregateDigest,
                  totalCapturedBytes: dryRun.totalCapturedBytes,
                };
                checks['bundleDryRun'] = {
                  entry: dryRun.entry,
                  bundledFiles: dryRun.bundledFiles,
                  bundledBytes: dryRun.bundledBytes,
                };
              }
            }
          }
          if (!foundAny) {
            return emitError(`Directory "${absTarget}" contains neither manifest.json nor goodvibes-bundle.json`, 1, 'invalid_plugin');
          }
          if (errors.length > 0) {
            return emitError(`Invalid plugin directory:\n${errors.map((e) => `  - ${e}`).join('\n')}`, 1, 'invalid_plugin');
          }
          emit(
            { ok: true, kind: 'plugin-directory', dir: absTarget, ...checks },
            `Valid plugin directory "${sanitizeDisplayText(absTarget)}".\n`,
          );
          return 0;
        }
        // Positional file path falls through to manifest validation
        const raw = JSON.parse(readRegularFileBounded(absTarget, MAX_MANIFEST_BYTES)) as Record<string, unknown>;
        if (raw && typeof raw === 'object' && 'schemaVersion' in raw) {
          const res = validateBundleManifest(raw);
          if (!res.ok) {
            return emitError(`Invalid bundle manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
          }
          emit({ ok: true, kind: 'bundle-manifest', manifest: res.manifest }, `Valid bundle manifest "${sanitizeDisplayText(res.manifest.id)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
          return 0;
        }
        const res = validatePluginManifest(raw);
        if (!res.ok) {
          return emitError(`Invalid plugin manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
        }
        emit({ ok: true, kind: 'plugin-manifest', manifest: res.manifest }, `Valid plugin manifest "${sanitizeDisplayText(res.manifest.name)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
        return 0;
      }

      const abs = resolve(cwd, manifestPath!);
      const raw = JSON.parse(readRegularFileBounded(abs, MAX_MANIFEST_BYTES)) as Record<string, unknown>;
      if (raw && typeof raw === 'object' && 'schemaVersion' in raw) {
        const res = validateBundleManifest(raw);
        if (!res.ok) {
          return emitError(`Invalid bundle manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
        }
        emit({ ok: true, kind: 'bundle-manifest', manifest: res.manifest }, `Valid bundle manifest "${sanitizeDisplayText(res.manifest.id)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
        return 0;
      }
      const res = validatePluginManifest(raw);
      if (!res.ok) {
        return emitError(`Invalid plugin manifest: ${res.errors.join('; ')}`, 1, 'invalid_manifest');
      }
      emit({ ok: true, kind: 'plugin-manifest', manifest: res.manifest }, `Valid plugin manifest "${sanitizeDisplayText(res.manifest.name)}@${sanitizeDisplayText(res.manifest.version)}".\n`);
      return 0;
    } catch (err) {
      return emitError(`Validation failed: ${err instanceof Error ? err.message : String(err)}`, 1, 'validation_failed');
    }
  }

  if (action === 'sign') {
    const dir = readFlag(rest, '--dir');
    const keyPath = readFlag(rest, '--key');
    if (!dir || !keyPath) {
      return emitError('Usage: goodvibes plugin sign --dir <dir> --key <ed25519.pem>', 2, 'usage_error');
    }
    try {
      const absDir = resolve(cwd, dir);
      const manifestPath = join(absDir, 'manifest.json');
      const bundlePath = join(absDir, 'goodvibes-bundle.json');
      let own: PluginManifest | undefined;
      if (existsSync(manifestPath)) {
        const rawPlugin = JSON.parse(readRegularFileBounded(manifestPath, MAX_MANIFEST_BYTES)) as Record<string, unknown>;
        const pRes = validatePluginManifest(rawPlugin);
        if (!pRes.ok) {
          return emitError(`Signing refused: invalid manifest.json (${pRes.errors.join('; ')})`, 1, 'sign_failed');
        }
        own = pRes.manifest;
      }
      let bundle: BundleManifestV1 | undefined;
      if (existsSync(bundlePath)) {
        const bRes = validateBundleManifest(JSON.parse(readRegularFileBounded(bundlePath, MAX_MANIFEST_BYTES)));
        if (bRes.ok) bundle = bRes.manifest;
        else if (!own) return emitError(`Signing refused: invalid goodvibes-bundle.json (${bRes.errors.join('; ')})`, 1, 'sign_failed');
      }
      const isPack = bundle !== undefined && bundle.kind !== 'plugin';
      if (!own && !isPack) {
        return emitError(`Nothing was signed. There is no manifest.json in ${absDir}.`, 1, 'not_found');
      }
      if (own && !isPack) await validatePluginDirectoryBundleAndLimits(absDir, own.main ?? 'index.js');
      const privateKeyPem = readRegularFileBounded(resolve(cwd, keyPath), MAX_KEY_FILE_BYTES);
      // The signature stands in manifest.json. Packs have none of their own, so theirs follows goodvibes-bundle.json.
      const res = bundle && isPack
        ? signPluginManifest(absDir, privateKeyPem, { description: bundle.description, ...own, name: bundle.id, version: bundle.version })
        : signPluginManifest(absDir, privateKeyPem);
      emit(
        { ok: true, name: res.manifest.name, aggregateDigest: res.aggregateDigest, codeDigestCount: Object.keys(res.manifest.codeDigests ?? {}).length },
        `Signed ${bundle?.kind ?? 'plugin'} "${sanitizeDisplayText(res.manifest.name)}" (${Object.keys(res.manifest.codeDigests ?? {}).length} files hashed, digest=${sanitizeDisplayText(res.aggregateDigest.slice(0, 19))}).\n`,
      );
      return 0;
    } catch (err) {
      return emitError(`Signing failed: ${err instanceof Error ? err.message : String(err)}`, 1, 'sign_failed');
    }
  }

  if (action === 'verify') {
    const dir = readFlag(rest, '--dir');
    const pubKeyPath = readFlag(rest, '--pubkey');
    const requireCodeDigestsFlag = readBooleanFlag(rest, ['--require-code-digests']);
    if (requireCodeDigestsFlag.error) {
      return emitError(requireCodeDigestsFlag.error, 2, 'usage_error');
    }
    const requireCodeDigests = requireCodeDigestsFlag.value;
    if (!dir || !pubKeyPath) {
      return emitError('Usage: goodvibes plugin verify --dir <dir> --pubkey <ed25519.pub.pem> [--require-code-digests]', 2, 'usage_error');
    }
    try {
      const pubPem = readRegularFileBounded(resolve(cwd, pubKeyPath), MAX_KEY_FILE_BYTES);
      const res = validatePluginSignature(resolve(cwd, dir), pubPem, { requireCodeDigests });
      if (!res.valid) {
        emit({ ok: false, verification: res }, `Verification failed: ${sanitizeDisplayText(res.reason ?? 'invalid signature')}\n`);
        return 1;
      }
      emit({ ok: true, verification: res }, `Verified Ed25519 signature (codeVerified=${res.codeVerified}).\n`);
      return 0;
    } catch (err) {
      return emitError(`Verification error: ${err instanceof Error ? err.message : String(err)}`, 1, 'verify_failed');
    }
  }

  if (action === 'trust') {
    const pos = positionalArgs(rest, VALUE_FLAGS);
    if (pos[0] === 'list' || pos.length === 0) {
      const records = trustStore.list();
      const lines =
        records.length === 0
          ? 'You have not set the trust of a plugin yet.\n'
          : `${records.map((r) => `${sanitizeDisplayText(r.pluginName)}: ${r.tier}${r.grantedBy === 'signed-manifest' ? ', by its signature' : ''}${r.boundDir ? `, in ${sanitizeDisplayText(r.boundDir)}` : ''}`).join('\n')}\n`;
      emit({ ok: true, records }, lines);
      return 0;
    }
    if (pos[0] === 'revoke' && pos[1]) {
      try {
        const removed = trustStore.revoke(pos[1]);
        if (!removed) {
          return emitError(`You have not set the trust of "${sanitizeDisplayText(pos[1])}".`, 1, 'not_found');
        }
        await emitPluginChange(pos[1], { ok: true, revoked: pos[1] }, `"${sanitizeDisplayText(pos[1])}" is no longer trusted.`);
        return 0;
      } catch (err) {
        return emitError(whyNotDone(`The trust of "${pos[1]}" was not taken back`, err), 1, 'trust_revoke_failed');
      }
    }
    const id = pos[0]?.trim() ?? '';
    const tier = pos[1]?.trim().toLowerCase() ?? '';
    if (!id || (tier !== 'untrusted' && tier !== 'limited' && tier !== 'trusted')) {
      return emitError('Usage: goodvibes plugin trust <id> <untrusted|limited|trusted> [--dir <pluginDir>] [--pubkey <ed25519.pub.pem>] [--yes]', 2, 'usage_error');
    }
    if (tier !== 'untrusted') {
      const policyRefusal = enforceThirdPartyPluginsAllowed();
      if (policyRefusal !== null) return policyRefusal;
    }
    const dirFlag = readFlag(rest, '--dir');
    const pubKeyFlag = readFlag(rest, '--pubkey');
    const confirmFlag = readBooleanFlag(rest, ['--yes', '-y', '--confirm-unsigned']);
    if (confirmFlag.error) {
      return emitError(confirmFlag.error, 2, 'usage_error');
    }
    const confirmYes = confirmFlag.value || Boolean(input.yes);
    const { kind: qualifiedKind, bareId } = splitQualifiedTrustId(id);
    const notSet = `The trust of "${id}" was not changed.`;
    let pluginDir = dirFlag ? resolve(cwd, dirFlag) : undefined;
    if (pluginDir && !existsSync(pluginDir)) {
      return emitError(`There is no folder ${pluginDir}`, 1, 'not_found');
    }
    const installedMatches = listInstalledBundles(ecosystemDir).filter(
      (b) => b.id === bareId && (qualifiedKind === undefined || b.kind === qualifiedKind),
    );
    const dirAsGiven = pluginDir;
    if (dirAsGiven && tier !== 'untrusted' && installedMatches.length > 0
      && !installedMatches.some(({ installDir }) => existsSync(installDir) && realpathSync(installDir) === realpathSync(dirAsGiven))) {
      return emitError(
        `${notSet} It is installed in ${installedMatches.map(({ installDir }) => installDir).join(' and in ')}, and would not run with a trust for ${dirAsGiven}. Leave out --dir to trust the installed one.`,
        2,
        'not_the_installed_one',
      );
    }
    // Auto-resolve installed bundle directory when `--dir` is omitted so CLI `plugin trust <id> <tier>`
    // produces a content-bound grant (matching daemon `plugins.trust.set`) that activates cleanly on load.
    if (!pluginDir) {
      // What was stored for a plugin that is gone can still be taken back.
      if (installedMatches.length === 0 && (tier !== 'untrusted' || trustStore.getTrust(id) === undefined)) {
        return emitError(
          `No plugin "${sanitizeDisplayText(id)}" is installed. "goodvibes plugin bundles list" shows the installed ones; for a plugin in another folder, add --dir <pluginDir>.`,
          1,
          'not_found',
        );
      }
      if (tier !== 'untrusted' && installedMatches.length > 1) {
        const kinds = installedMatches.map((b) => b.kind).join(', ');
        return emitError(
          `More than one with the ID "${id}" is installed (${kinds}). Say which one, such as ${installedMatches[0]!.kind}:${bareId}, or give its folder with --dir.`,
          2,
          'ambiguous_bundle_id',
        );
      }
      if (tier !== 'untrusted') {
        pluginDir = installedMatches[0]!.installDir;
        if (!existsSync(pluginDir)) {
          return emitError(`The folder of the plugin "${sanitizeDisplayText(id)}" is gone: ${pluginDir}. Install it again.`, 1, 'not_found');
        }
      }
    }

    let mainFile: string | undefined;
    let manifestName: string | undefined;
    let bundleManifest: BundleManifestV1 | undefined;
    if (pluginDir) {
      const manifestPath = join(pluginDir, 'manifest.json');
      if (existsSync(manifestPath)) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(readRegularFileBounded(manifestPath, MAX_MANIFEST_BYTES));
        } catch (err) {
          return emitError(
            `${notSet} The manifest.json in ${pluginDir} can't be read: ${err instanceof Error ? err.message : String(err)}`,
            1,
            'invalid_manifest',
          );
        }
        const parsedManifest = validatePluginManifest(parsedJson);
        if (!parsedManifest.ok) {
          return emitError(
            `${notSet} The manifest.json in ${pluginDir} is wrong: ${parsedManifest.errors.join('; ')}`,
            1,
            'invalid_manifest',
          );
        }
        manifestName = parsedManifest.manifest.name;
        if (parsedManifest.manifest.main) {
          mainFile = parsedManifest.manifest.main;
        }
      }
      const bundleManifestPath = join(pluginDir, 'goodvibes-bundle.json');
      if (existsSync(bundleManifestPath)) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(readRegularFileBounded(bundleManifestPath, MAX_MANIFEST_BYTES));
        } catch (err) {
          return emitError(
            `${notSet} The goodvibes-bundle.json in ${pluginDir} can't be read: ${err instanceof Error ? err.message : String(err)}`,
            1,
            'invalid_manifest',
          );
        }
        const parsedBundle = validateBundleManifest(parsedJson);
        if (!parsedBundle.ok) {
          return emitError(
            `${notSet} The goodvibes-bundle.json in ${pluginDir} is wrong: ${parsedBundle.errors.join('; ')}`,
            1,
            'invalid_manifest',
          );
        }
        bundleManifest = parsedBundle.manifest;
      }
    }
    const bundleManifestId = bundleManifest?.id;
    const bundleManifestKind = bundleManifest?.kind;

    if (pluginDir && tier !== 'untrusted' && manifestName === undefined && bundleManifestId === undefined) {
      return emitError(
        `${notSet} In ${pluginDir} is neither a manifest.json nor a goodvibes-bundle.json.`,
        1,
        'manifest_name_mismatch',
      );
    }
    if (manifestName !== undefined && manifestName !== bareId) {
      return emitError(
        `${notSet} The manifest.json in ${pluginDir ?? 'its folder'} is that of "${manifestName}".`,
        1,
        'manifest_name_mismatch',
      );
    }
    if (bundleManifestId !== undefined && bundleManifestId !== bareId) {
      return emitError(
        `${notSet} The goodvibes-bundle.json in ${pluginDir ?? 'its folder'} is that of "${bundleManifestId}".`,
        1,
        'manifest_name_mismatch',
      );
    }
    if (qualifiedKind !== undefined && bundleManifestKind !== undefined && bundleManifestKind !== qualifiedKind) {
      return emitError(
        `${notSet} It is a ${bundleManifestKind}, not a ${qualifiedKind}.`,
        1,
        'manifest_name_mismatch',
      );
    }
    if (qualifiedKind !== undefined && qualifiedKind !== 'plugin' && manifestName !== undefined && bundleManifestKind === undefined) {
      return emitError(
        `${notSet} It is a plugin, not a ${qualifiedKind}.`,
        1,
        'manifest_name_mismatch',
      );
    }

    if (tier !== 'untrusted') {
      const allowlistRefusal = enforceThirdPartyPluginsAllowed(`${qualifiedKind ?? bundleManifestKind ?? 'plugin'}:${bareId}`);
      if (allowlistRefusal !== null) return allowlistRefusal;
    }

    let grantedBy: 'operator' | 'signed-manifest' = 'operator';
    let signatureFingerprint: string | undefined;
    let codeVerified: boolean | undefined;
    let operatorConfirmed: boolean | undefined;
    let verifiedSnapshot: ReturnType<typeof validatePluginSignature>['snapshot'];
    let verifiedAggregateDigest: string | undefined;

    if (tier === 'trusted') {
      let signatureVerified = false;
      if (pubKeyFlag) {
        if (!pluginDir) {
          return emitError('With --pubkey, give the folder of the plugin too: --dir <folder>', 2, 'usage_error');
        }
        try {
          const pubPem = readRegularFileBounded(resolve(cwd, pubKeyFlag), MAX_KEY_FILE_BYTES);
          const sigRes = validatePluginSignature(pluginDir, pubPem, { requireCodeDigests: true });
          if (!sigRes.valid || !sigRes.aggregateDigest) {
            return emitError(
              `${notSet} Its signature is not right${sigRes.reason ? ` (${sigRes.reason})` : ''}.`,
              1,
              'signature_invalid',
            );
          }
          signatureVerified = true;
          grantedBy = 'signed-manifest';
          signatureFingerprint = sigRes.signatureFingerprint;
          codeVerified = sigRes.codeVerified;
          verifiedSnapshot = sigRes.snapshot;
          verifiedAggregateDigest = sigRes.aggregateDigest;
        } catch (err) {
          return emitError(
            `${notSet} ${err instanceof Error ? err.message : String(err)}`,
            1,
            'signature_error',
          );
        }
      }
      if (!signatureVerified && !confirmYes) {
        return emitError(
          `${notSet} A trusted plugin can do everything it asks for. Name the public key it is signed with, with --pubkey <file.pem>, or confirm it with --yes.`,
          2,
          'trust_confirmation_required',
        );
      }
      if (!signatureVerified && confirmYes) {
        codeVerified = false;
        operatorConfirmed = true;
      }
    }

    try {
      const record = trustStore.setTrust(id, tier as PluginTrustTier, {
        pluginDir,
        ...(mainFile ? { mainFile } : {}),
        ...(verifiedSnapshot ? { snapshot: verifiedSnapshot } : {}),
        ...(verifiedAggregateDigest ? { expectedAggregateDigest: verifiedAggregateDigest } : {}),
        grantedBy,
        ...(signatureFingerprint ? { signatureFingerprint } : {}),
        ...(codeVerified !== undefined ? { codeVerified } : {}),
        ...(operatorConfirmed !== undefined ? { operatorConfirmed } : {}),
      });
      await emitPluginChange(
        id,
        { ok: true, record },
        `"${sanitizeDisplayText(id)}" is ${tier} now${record.contentDigest ? ', as long as its files stay as they are' : ''}.`,
        { isToRun: tier !== 'untrusted', heldBack: bundleManifest && tier !== 'untrusted' ? heldBackText(id, bundleManifest, tier) : undefined },
      );
      return 0;
    } catch (err) {
      return emitError(`${notSet} ${err instanceof Error ? err.message : String(err)}`, 1, 'trust_set_failed');
    }
  }

  return emitError(`Unknown plugin subcommand "${action}". Run "goodvibes plugin help" for usage.`, 2, 'usage_error');
}

/** Shared slash-command handler for `/plugins` (keeps `commands.ts` within its LOC baseline). */
export async function runPluginsSlashCommand(args: readonly string[], ctx: SlashCommandContext): Promise<void> {
  const sub = args[0]?.trim().toLowerCase();
  if (!sub && ctx.openWorkspaceModal) {
    await ctx.openWorkspaceModal('plugins');
    return;
  }
  if (!sub || sub === 'status' || sub === 'list') {
    const res = await ctx.client.call<Record<string, unknown>>('plugins.status', {});
    const list = Array.isArray(res['plugins']) ? (res['plugins'] as Array<Record<string, unknown>>) : [];
    if (list.length === 0) {
      ctx.write('No plugins are installed. You start one of your own with `goodvibes plugin init`.\n');
      return;
    }
    ctx.write(`Plugins (${list.length}):\n${list.map((p) => `  ${pluginLine(p)}`).join('\n')}\n`);
    return;
  }
  if (sub === 'reload' || sub === 'unload') {
    if (ctx.sshActive) {
      ctx.write(`${PLUGINS_OVER_SSH}\n`);
      return;
    }
    const targetId = args[1]?.trim();
    if (sub === 'reload') {
      const res = await ctx.client.call<Record<string, unknown>>('plugins.reload', targetId ? { id: targetId } : {});
      await ctx.onPluginsReloaded?.();
      ctx.refreshStatus?.();
      ctx.write(`${targetId ? loadedPluginText(res, targetId).text : reloadedPluginsLine(summarizePluginsReloadResponse(res))}\n`);
      return;
    }
    if (!targetId) {
      ctx.write('Usage: /plugins unload <id> stops one plugin, and /plugins unload --all stops all of them.\n');
      return;
    }
    const res = await ctx.client.call<Record<string, unknown>>('plugins.unload', targetId === '--all' ? {} : { id: targetId });
    const unloaded = Array.isArray(res['unloaded']) ? (res['unloaded'] as unknown[]).map((v) => sanitizeDisplayText(String(v))) : [];
    await ctx.onPluginsReloaded?.();
    ctx.write(`${stoppedPluginsLine(unloaded, targetId === '--all' ? undefined : targetId)}\n`);
    return;
  }
  ctx.write('Usage: /plugins [status|reload [<id>]|unload <id>|unload --all]\n');
}
