import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'fs';
import { join, resolve, isAbsolute } from 'path';
import { logger } from '../utils/logger.js';
import { createPluginAPI, PluginTierRefusalError, type PluginAPIContext } from './api.js';
import { loadLimitedPluginInSandbox } from './sandbox-worker.js';
import type { CommandRegistryLike } from '../runtime/host-ui.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { GatewayMethodCatalog } from '../control-plane/index.js';
import type { ChannelDeliveryRouter, ChannelPluginRegistry } from '../channels/index.js';
import type { MemoryEmbeddingProviderRegistry } from '../state/index.js';
import type { VoiceProviderRegistry } from '../voice/index.js';
import type { MediaProviderRegistry } from '../media/index.js';
import type { WebSearchProviderRegistry } from '../web-search/index.js';
import { summarizeError } from '../utils/error-display.js';
import { PluginInFlightTracker } from './in-flight.js';
import { PLUGIN_NAME_PATTERN, resolvePluginGrant } from '../runtime/plugins/manifest.js';
import {
  computePluginDirectorySnapshot,
  describeUnappliedTier,
  type PluginTrustTier,
  type PluginUnappliedTier,
} from '../runtime/plugins/trust.js';
import { readInstalledBundleGuard } from '../runtime/ecosystem/installed-bundle-guard.js';
import { contentDigest } from '../utils/target-ref.js';
import { sha256Base64Url } from '../utils/sha256.js';

export interface PluginPathOptions {
  readonly cwd: string;
  readonly homeDir: string;
  /** Additional plugin directories to search, appended after the standard directories. */
  readonly additionalDirectories?: readonly string[] | undefined;
}

const PLUGIN_ROOT = 'plugins';

/**
 * Plugin search directories in precedence order.
 * Project-local plugins override global plugins with the same manifest name.
 */
export function getUserPluginDirectory(options: PluginPathOptions): string {
  return join(options.homeDir, '.goodvibes', PLUGIN_ROOT);
}

export function getPluginDirectories(options: PluginPathOptions): string[] {
  const dirs: string[] = [
    join(options.cwd, '.goodvibes', PLUGIN_ROOT),
    getUserPluginDirectory(options),
  ];
  if (options.additionalDirectories) {
    dirs.push(...options.additionalDirectories);
  }
  return dirs;
}

/**
 * PluginManifest, The structure of a plugin's manifest.json.
 */
export interface PluginManifest {
  /** Unique plugin identifier (no spaces, lowercase-kebab). */
  name: string;
  version: string;
  description: string;
  author?: string | undefined;
  /** Entry point relative to plugin directory. Defaults to "index.js". */
  main?: string | undefined;
  /**
   * Capabilities the plugin needs (`register.tool`, `register.provider`,
   * `register.hook`, `register.panel`, `filesystem.read`, and the high-risk
   * `filesystem.write`, `network.outbound`, `shell.exec`). Its trust tier
   * decides which are granted; a registration it does not declare is refused.
   */
  capabilities?: string[] | undefined;
  /** Canonical SHA-256 digests (`sha256:<hex>`) of plugin JS/TS/MJS/CJS code files, signed in `signature`. */
  codeDigests?: Record<string, string> | undefined;
  /** Base64-encoded Ed25519 signature covering the canonical manifest and `codeDigests`. */
  signature?: string | undefined;
}

/**
 * PluginEntryPoint, The exports expected from a plugin's entry file.
 */
export interface PluginEntryPoint {
  /**
   * Called once after the plugin is loaded.
   * - `trusted` plugins run in-process with the capability-checked PluginAPI.
   * - `limited` plugins run inside an isolated QuickJS-WASM VM with zero host fs/process/network globals.
   */
  init(api: ReturnType<typeof createPluginAPI>): void | Promise<void>;
  /** Optional: called when the plugin is activated (after init). */
  activate?(): void | Promise<void>;
  /**
   * Optional: called when the plugin is deactivated (before cleanup), and also
   * when init completed but activate then failed, so what init started is stopped.
   */
  deactivate?(): void | Promise<void>;
}

/**
 * LoadedPlugin, Runtime state of a single loaded plugin.
 */
export interface LoadedPlugin {
  manifest: PluginManifest;
  /** Absolute path to the plugin directory. */
  pluginDir: string;
  /** Whether the plugin is currently active (init + activate completed). */
  active: boolean;
  /** Cleanup callbacks accumulated during plugin API use. */
  cleanup: Array<() => void>;
  /** The resolved entry point module (available after load). */
  entry?: PluginEntryPoint | undefined;
}

/**
 * DiscoveredPlugin, Result of scanning the plugins directory.
 */
export interface DiscoveredPlugin {
  pluginDir: string;
  manifest: PluginManifest;
}

/**
 * discoverPlugins, Scan the configured plugin directories for valid plugin folders.
 * Each subdirectory with a readable manifest.json is a candidate.
 */
/** Manifests already warned about carrying an unread `hooks` field, so each is named once per process. */
const unreadHooksNoted = new Set<string>();

function scanPluginDirectory(rootDir: string): DiscoveredPlugin[] {
  if (!existsSync(rootDir)) return [];
  const results: DiscoveredPlugin[] = [];
  let entries: string[];
  try {
    entries = readdirSync(rootDir);
  } catch (err) {
    logger.warn(`[plugins] Could not read plugins directory '${rootDir}': ${summarizeError(err)}`);
    return [];
  }

  for (const entry of entries) {
    const pluginDir = join(rootDir, entry);
    try {
      if (!statSync(pluginDir).isDirectory()) continue;

      const manifestPath = join(pluginDir, 'manifest.json');
      if (!existsSync(manifestPath)) continue;

      const raw = readFileSync(manifestPath, 'utf-8');
      const manifest = JSON.parse(raw) as PluginManifest;

      if (!manifest.name || !manifest.version) {
        logger.warn(`[plugins] ${entry}: manifest.json missing required fields (name, version)`);
        continue;
      }

      // Validate manifest field types
      if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
        logger.warn(`[plugins] ${entry}: manifest.json 'name' and 'version' must be strings`);
        continue;
      }
      // The name becomes part of tool names, command names and gateway ids, so
      // spaces and dots would produce invalid or colliding identifiers.
      if (!PLUGIN_NAME_PATTERN.test(manifest.name)) {
        logger.warn(`[plugins] ${entry}: manifest.json 'name' must be lowercase letters, digits and hyphens, starting with a letter or digit (got '${manifest.name}'), so the plugin is not offered; rename it, for example 'my-plugin'`);
        continue;
      }
      if (manifest.main !== undefined) {
        if (typeof manifest.main !== 'string') {
          logger.warn(`[plugins] ${entry}: manifest.json 'main' must be a string`);
          continue;
        }
        if (isAbsolute(manifest.main)) {
          logger.warn(`[plugins] ${entry}: manifest.json 'main' must be a relative path, not absolute`);
          continue;
        }
      }
      // Subscriptions are made in code; a top-level `hooks` list subscribes to nothing.
      if ('hooks' in manifest && !unreadHooksNoted.has(manifestPath)) {
        unreadHooksNoted.add(manifestPath);
        logger.warn(`[plugins] ${manifestPath}: hooks is not read; subscribe with api.onEvent and declare register.hook in capabilities`);
      }

      results.push({ pluginDir, manifest });
    } catch (err) {
      logger.warn(`[plugins] ${entry}: failed to parse manifest, ${summarizeError(err)}`);
    }
  }

  return results;
}

/** Every valid plugin in every search directory, including copies a same-named earlier one shadows. */
export function discoverAllPlugins(options: PluginPathOptions): DiscoveredPlugin[] {
  return getPluginDirectories(options).flatMap((dir) => scanPluginDirectory(dir));
}

export function discoverPlugins(options: PluginPathOptions): DiscoveredPlugin[] {
  const discovered = new Map<string, DiscoveredPlugin>();
  for (const dir of getPluginDirectories(options)) {
    for (const plugin of scanPluginDirectory(dir)) {
      if (!discovered.has(plugin.manifest.name)) {
        discovered.set(plugin.manifest.name, plugin);
      }
    }
  }
  return [...discovered.values()];
}

/**
 * PluginLoaderDeps, External dependencies injected into the loader.
 */
export interface PluginLoaderDeps {
  runtimeBus: RuntimeEventBus;
  commandRegistry: CommandRegistryLike;
  providerRegistry: ProviderRegistry;
  toolRegistry: ToolRegistry;
  gatewayMethods: GatewayMethodCatalog;
  channelRegistry: ChannelPluginRegistry;
  channelDeliveryRouter: ChannelDeliveryRouter;
  memoryEmbeddingRegistry: MemoryEmbeddingProviderRegistry;
  voiceProviderRegistry: VoiceProviderRegistry;
  mediaProviderRegistry: MediaProviderRegistry;
  webSearchProviderRegistry: WebSearchProviderRegistry;
  /** Optional hook dispatcher for plugins declaring `register.hook`. */
  hookDispatcher?: import('../hooks/dispatcher.js').HookDispatcher | undefined;
  /** Optional declarative UI host for plugins declaring `register.panel`. */
  uiHost?: import('./api.js').PluginUIHost | undefined;
  /** Optional resolver for branch-scoped virtual-model routing state on the active conversation. */
  resolveConversation?: import('./api.js').PluginAPIContext['resolveConversation'];
  /** Returns plugin-specific config given a plugin name. */
  getPluginConfig(name: string): Record<string, unknown>;
  /** Returns whether a plugin is enabled in persistent state. */
  isEnabled(name: string): boolean;
  /**
   * In-flight accounting for calls into loaded plugins. A reload drains a
   * plugin through it before unloading it, and leaves loaded a plugin whose
   * calls are still running. PluginManager.init supplies one.
   */
  inFlight?: PluginInFlightTracker | undefined;
  /**
   * The plugin's current trust tier, read at each start. PluginManager.init
   * supplies its trust store; without one every plugin starts `untrusted`.
   */
  trustTier?: ((pluginName: string, copy: DiscoveredPlugin) => PluginTrustTier) | undefined;
  /**
   * A tier the owner set that is not applied to this copy, and why; read only
   * when a refusal is worded, so a refused plugin says its tier was set for
   * other files or another folder instead of reading as never trusted.
   */
  unappliedTier?: ((pluginName: string, copy: DiscoveredPlugin) => PluginUnappliedTier | undefined) | undefined;
}

/**
 * The content of one copy of a plugin, as trust is bound to it: the digest of
 * the manifest and every file in the plugin directory (its node_modules
 * included, since the entry's imports resolve there), each by its path and
 * the digest of its bytes. A symbolic link is recorded by where it points and
 * never followed, so nothing outside the directory is read. Null when a file
 * cannot be read (that copy then has no trust to apply). One read of the
 * plugin's files per start or trust change.
 */
export function pluginContentDigest(discovered: DiscoveredPlugin): string | null {
  const root = resolve(discovered.pluginDir);
  const files: Array<readonly [string, string]> = [];
  const walk = (relativeDir: string): void => {
    for (const entry of readdirSync(join(root, relativeDir), { withFileTypes: true })) {
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
      const path = join(root, relativePath);
      if (entry.isSymbolicLink()) files.push([relativePath, `link:${readlinkSync(path)}`]);
      else if (entry.isDirectory()) walk(relativePath);
      else if (entry.isFile()) files.push([relativePath, sha256Base64Url(readFileSync(path))]);
    }
  };
  try {
    walk('');
  } catch {
    return null;
  }
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return contentDigest({ manifest: discovered.manifest, files });
}

/**
 * Single-pass atomic snapshot of a discovered plugin copy: reads every file
 * once into memory and derives BOTH the full-tree `contentDigest` and the
 * `codeDigests` map from the exact same file bytes (zero ABA TOCTOU window).
 */
export function snapshotPluginCopyIdentity(discovered: DiscoveredPlugin): {
  readonly dir: string;
  readonly digest: string | null;
  readonly codeDigests: Readonly<Record<string, string>> | null;
  readonly error?: string | undefined;
} {
  const dir = resolve(discovered.pluginDir);
  try {
    const snap = computePluginDirectorySnapshot(dir, {
      main: typeof discovered.manifest.main === 'string' ? discovered.manifest.main : undefined,
    });
    const digest = contentDigest({ manifest: discovered.manifest, files: snap.allFiles });
    return { dir, digest, codeDigests: snap.codeDigests };
  } catch (err) {
    return {
      dir,
      digest: null,
      codeDigests: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Cleanup failures remain observable to an awaited lifetime owner. */
export class PluginCleanupError extends AggregateError {
  constructor(pluginName: string, errors: unknown[]) {
    super(errors, `Plugin '${pluginName}' cleanup did not complete`);
    this.name = 'PluginCleanupError';
  }
}

export interface PluginCleanupOptions {
  /** Keep legacy best-effort behavior by default; owners can require evidence. */
  readonly throwOnCleanupError?: boolean;
}

export interface PluginLoadOptions extends PluginCleanupOptions {
  /**
   * Told why the plugin did not load, in words a person can act on, and whether its trust tier
   * was the reason (a higher tier lets it start).
   */
  readonly onFailure?: ((reason: string, refusedByTier: boolean) => void) | undefined;
}

const registrationLifetimes = new WeakMap<LoadedPlugin, PluginInFlightTracker>();

/**
 * loadPlugin, Load, init, and activate a single plugin.
 * Returns a LoadedPlugin on success, or null on failure.
 *
 * @param cacheBust - Optional timestamp suffix appended to the import URL to bypass
 *   Bun's module cache. Pass `Date.now()` on reload to force fresh execution.
 */
export async function loadPlugin(
  discovered: DiscoveredPlugin,
  deps: PluginLoaderDeps,
  cacheBust?: number,
  options: PluginLoadOptions = {},
): Promise<LoadedPlugin | null> {
  const { manifest, pluginDir } = discovered;
  const fail = (reason: string, level: 'warn' | 'error' = 'warn', refusedByTier = false): null => {
    logger[level](`[plugins] ${manifest.name}: ${reason}`);
    options.onFailure?.(reason, refusedByTier);
    return null;
  };
  const entryFile = manifest.main ?? 'index.js';
  const entryPath = join(pluginDir, entryFile);

  // Path traversal guard: resolved entry must remain within pluginDir
  const resolvedEntry = resolve(entryPath);
  const resolvedPluginDir = resolve(pluginDir);
  if (!resolvedEntry.startsWith(resolvedPluginDir + '/') && resolvedEntry !== resolvedPluginDir) {
    return fail(`entry '${entryFile}' resolves outside the plugin directory`, 'error');
  }

  if (!existsSync(entryPath)) {
    return fail(`entry file not found: ${entryPath}`);
  }

  // A plugin installed from a pinned bundle registers only what its recorded grant allows.
  const bundle = readInstalledBundleGuard(pluginDir);
  if (bundle.kind === 'unreadable') {
    return fail(`not loaded: ${bundle.reason}, so what it is allowed to register is unknown; reinstall it to record its grant again`, 'error');
  }

  // The tier is read at every start, so a change of trust applies at the next one.
  // The tier given to THIS copy (its directory and content): another same-named copy, or this one changed, is untrusted.
  const tier = deps.trustTier?.(manifest.name, discovered) ?? 'untrusted';
  const grant = resolvePluginGrant(manifest.name, manifest, tier);
  // A tier set for other files or another folder is read only to word a refusal.
  let unapplied: { readonly value: PluginUnappliedTier | undefined } | undefined;
  const unappliedTier = (): PluginUnappliedTier | undefined => {
    unapplied ??= { value: tier === 'untrusted' ? deps.unappliedTier?.(manifest.name, discovered) : undefined };
    return unapplied.value;
  };
  if (grant.withheldHighRisk.length > 0) {
    // Code in this process cannot be held to a capability it was refused, so a
    // withheld high-risk capability is enforced by not running the plugin.
    const named = grant.withheldHighRisk.join(', ');
    const set = unappliedTier();
    return fail(`not started: it declares ${named}, which only a trusted plugin may use, and `
      + (set !== undefined
        ? describeUnappliedTier(manifest.name, set)
        : `its trust tier is '${tier}'. Set what ${manifest.name} may do to trusted (s on it in the Plugins tab of Tools and extensions) to allow it, or remove ${named} from its manifest`), 'warn', true);
  }

  const useIsolatedSandbox = tier !== 'trusted';
  logger.info(
    useIsolatedSandbox
      ? `[plugins] Loading '${manifest.name}' at trust tier '${tier}' inside QuickJS-WASM isolated sandbox (granted: ${[...grant.granted].join(', ') || 'none'})`
      : `[plugins] Loading '${manifest.name}' at trust tier 'trusted' in-process (granted: ${[...grant.granted].join(', ') || 'none'})`,
  );

  const loaded: LoadedPlugin = {
    manifest,
    pluginDir,
    active: false,
    cleanup: [],
  };

  const registrations = new PluginInFlightTracker();
  registrationLifetimes.set(loaded, registrations);
  // Once init has completed, a failure after it calls the plugin's deactivate, so what init started is stopped.
  let initialized = false;
  try {
    let entry: PluginEntryPoint;
    if (useIsolatedSandbox) {
      const sandboxed = await loadLimitedPluginInSandbox(entryPath, pluginDir);
      loaded.cleanup.push(sandboxed.dispose);
      entry = sandboxed.entry;
    } else {
      // Trusted plugins run in-process; Bun supports TS imports directly.
      // Append cache-bust query param on reload so Bun re-executes the module.
      const importPath = cacheBust !== undefined ? `${entryPath}?t=${cacheBust}` : entryPath;
      const mod = await import(importPath) as unknown;

      // Validate module shape before casting
      if (!mod || typeof mod !== 'object') {
        return fail('entry file did not export a module object');
      }
      const modObj = mod as Record<string, unknown>;
      if (typeof modObj['init'] !== 'function') {
        return fail('entry file must export an init() function');
      }
      if (modObj['activate'] !== undefined && typeof modObj['activate'] !== 'function') {
        return fail("entry file 'activate' export must be a function");
      }
      if (modObj['deactivate'] !== undefined && typeof modObj['deactivate'] !== 'function') {
        return fail("entry file 'deactivate' export must be a function");
      }
      entry = mod as PluginEntryPoint;
    }

    loaded.entry = entry;

    const ctx: PluginAPIContext = {
      pluginName: manifest.name,
      runtimeBus: deps.runtimeBus,
      commandRegistry: deps.commandRegistry,
      providerRegistry: deps.providerRegistry,
      toolRegistry: deps.toolRegistry,
      gatewayMethods: deps.gatewayMethods,
      channelRegistry: deps.channelRegistry,
      channelDeliveryRouter: deps.channelDeliveryRouter,
      memoryEmbeddingRegistry: deps.memoryEmbeddingRegistry,
      voiceProviderRegistry: deps.voiceProviderRegistry,
      mediaProviderRegistry: deps.mediaProviderRegistry,
      webSearchProviderRegistry: deps.webSearchProviderRegistry,
      ...(deps.hookDispatcher ? { hookDispatcher: deps.hookDispatcher } : {}),
      ...(deps.uiHost ? { uiHost: deps.uiHost } : {}),
      ...(deps.resolveConversation ? { resolveConversation: deps.resolveConversation } : {}),
      pluginConfig: deps.getPluginConfig(manifest.name),
      cleanup: loaded.cleanup,
      inFlight: deps.inFlight,
      registrations,
      ...(bundle.kind === 'bundle' ? { bundleGuard: bundle.guard } : {}),
      grant,
      unappliedTier,
    };

    const api = createPluginAPI(ctx);

    // Lifecycle: init
    await entry.init(api);
    initialized = true;

    // Lifecycle: activate
    if (typeof entry.activate === 'function') {
      await entry.activate();
    }

    loaded.active = true;
    logger.info(`[plugins] ${manifest.name} v${manifest.version} activated`);
    return loaded;
  } catch (err) {
    fail(`start failed: ${summarizeError(err)}`, 'error', err instanceof PluginTierRefusalError);
    // Stop retained APIs and drain admitted async registrations before cleanup.
    await registrations.close();
    const cleanupErrors: unknown[] = [];
    // The same order as unloadPlugin: the plugin's own deactivate, then the host's cleanup.
    if (initialized && typeof loaded.entry?.deactivate === 'function') {
      try {
        await loaded.entry.deactivate();
      } catch (deactivateError) {
        cleanupErrors.push(deactivateError);
        logger.warn(`[plugins] ${manifest.name}: deactivate after failed start threw, ${summarizeError(deactivateError)}`);
      }
    }
    // Run cleanup in LIFO order so tool/command/hook/panel unregisters run before sandbox VM disposal.
    for (const fn of [...loaded.cleanup].reverse()) {
      try {
        fn();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
        logger.warn(`[plugins] ${manifest.name}: cleanup after failed load threw, ${summarizeError(cleanupError)}`);
      }
    }
    loaded.cleanup.length = 0;
    if (options.throwOnCleanupError && cleanupErrors.length > 0) {
      throw new PluginCleanupError(manifest.name, cleanupErrors);
    }
    return null;
  }
}

/**
 * unloadPlugin, Deactivate a plugin and run all cleanup callbacks.
 */
export async function unloadPlugin(plugin: LoadedPlugin, options: PluginCleanupOptions = {}): Promise<void> {
  await registrationLifetimes.get(plugin)?.close();
  if (!plugin.active) return;
  const errors: unknown[] = [];

  try {
    if (typeof plugin.entry?.deactivate === 'function') {
      await plugin.entry.deactivate();
    }
  } catch (err) {
    errors.push(err);
    logger.warn(`[plugins] ${plugin.manifest.name}: deactivate threw, ${summarizeError(err)}`);
  }

  // Run cleanup in LIFO order so registrations unregister before sandbox VM disposal.
  for (const fn of [...plugin.cleanup].reverse()) {
    try {
      fn();
    } catch (err) {
      errors.push(err);
      logger.warn(`[plugins] ${plugin.manifest.name}: cleanup threw, ${summarizeError(err)}`);
    }
  }
  plugin.cleanup.length = 0;
  plugin.active = false;
  if (options.throwOnCleanupError && errors.length > 0) {
    throw new PluginCleanupError(plugin.manifest.name, errors);
  }
  logger.info(`[plugins] ${plugin.manifest.name} deactivated`);
}
