import { lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import { listInstalledBundles, type InstalledBundleReceipt } from './bundles.ts';
import { resolveConfinedInstallDir } from './confinement.ts';
import { capturePluginDirectorySnapshot, MAX_MANIFEST_BYTES, PluginTrustStore } from './trust.ts';
import { ALLOWED_PLUGIN_EXTENSIONS, MAX_LIMITED_PLUGIN_FILE_BYTES } from './validators.ts';
import { posix } from 'node:path';

export const DEFAULT_DEV_HOT_RELOAD_DEBOUNCE_MS = 250;

const IGNORED_PATH_SEGMENTS = new Set(['.git', 'node_modules', '.DS_Store']);
const IGNORED_TEMP_FILE_RE = /(?:^|\/)(?:\.#|\.[^/]*\.sw[pxo]$|.*~$|.*\.tmp$)/i;

export function isIgnoredDevWatchPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return false;
  const segments = normalized.split('/').filter((s) => s.length > 0);
  for (const seg of segments) {
    if (IGNORED_PATH_SEGMENTS.has(seg)) return true;
  }
  if (IGNORED_TEMP_FILE_RE.test(normalized)) return true;
  return false;
}

export interface DevPluginHotReloadWatcherOptions {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly debounceMs?: number | undefined;
  readonly onTriggerReload: (changedPluginIds: readonly string[]) => Promise<void>;
  readonly onLog?: ((pluginId: string, level: string, message: string) => void) | undefined;
}

/**
 * Opt-in file-watch hot reloader for locally installed dev plugins.
 *
 * Security invariants:
 * - Strictly opt-in (never active unless explicitly enabled).
 * - Watches only regular, non-symlink directories confined inside `ecosystemDir`.
 * - Ignores `.git/`, `node_modules/`, editor swap/temp files, and symlinks (`lstatSync().isSymbolicLink()`).
 * - Never auto-trusts `'untrusted'` plugins and NEVER silently rebinds `'trusted'` high-risk plugins;
 *   only already-approved `'limited'` plugins have their content-bound snapshot digest refreshed
 *   on local source edits before reloading into a fresh Worker isolate.
 */
export class DevPluginHotReloadWatcher {
  private readonly ecosystemDir: string;
  private readonly trustStorePath: string;
  private readonly debounceMs: number;
  private readonly onTriggerReload: (changedPluginIds: readonly string[]) => Promise<void>;
  private readonly onLog?: ((pluginId: string, level: string, message: string) => void) | undefined;

  private readonly watchersByPlugin = new Map<string, FSWatcher[]>();
  private readonly installDirByPlugin = new Map<string, string>();
  private readonly pendingChangedPlugins = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private reloadInFlight = false;
  private reloadQueued = false;
  private closed = false;

  constructor(options: DevPluginHotReloadWatcherOptions) {
    this.ecosystemDir = options.ecosystemDir;
    this.trustStorePath = options.trustStorePath;
    this.debounceMs = Math.max(20, Math.floor(options.debounceMs ?? DEFAULT_DEV_HOT_RELOAD_DEBOUNCE_MS));
    this.onTriggerReload = options.onTriggerReload;
    this.onLog = options.onLog;
  }

  /**
   * Synchronize active `fs.watch` handles with the currently installed plugin receipts.
   */
  syncWatches(): void {
    if (this.closed) return;
    const installed = listInstalledBundles(this.ecosystemDir).filter(
      (r): r is InstalledBundleReceipt => r.kind === 'plugin',
    );
    const desiredDirs = new Map<string, string>();
    for (const receipt of installed) {
      const confined = resolveConfinedInstallDir(this.ecosystemDir, receipt.installDir);
      if (!confined) continue;
      try {
        const st = lstatSync(confined);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
      } catch {
        continue;
      }
      desiredDirs.set(receipt.id, confined);
    }

    // Tear down watches for removed or moved plugins
    for (const [pluginId, prevDir] of [...this.installDirByPlugin.entries()]) {
      if (desiredDirs.get(pluginId) !== prevDir) {
        this.closePluginWatchers(pluginId);
      }
    }

    // Add watches for newly installed plugins
    for (const [pluginId, installDir] of desiredDirs.entries()) {
      if (this.watchersByPlugin.has(pluginId)) continue;
      this.watchPluginDirectory(pluginId, installDir);
    }
  }

  private closePluginWatchers(pluginId: string): void {
    const list = this.watchersByPlugin.get(pluginId);
    if (list) {
      for (const w of list) {
        try { w.close(); } catch { /* ignore */ }
      }
      this.watchersByPlugin.delete(pluginId);
    }
    this.installDirByPlugin.delete(pluginId);
  }

  private watchPluginDirectory(pluginId: string, installDir: string): void {
    const watchers: FSWatcher[] = [];
    const handleFsEvent = (baseDir: string, filename: string | Buffer | null): void => {
      if (this.closed) return;
      const rawName = typeof filename === 'string'
        ? filename
        : filename instanceof Buffer
          ? filename.toString('utf8')
          : '';
      if (rawName) {
        const full = resolve(baseDir, rawName);
        const rel = relative(installDir, full);
        if (rel.startsWith('..') || rel.includes(`..${sep}`) || isIgnoredDevWatchPath(rel)) {
          return;
        }
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink()) return;
        } catch {
          // File may have been deleted/renamed — still trigger reload so deleted entry is detected
        }
      }
      this.schedulePluginReload(pluginId);
    };

    try {
      const w = watch(installDir, { recursive: true }, (_eventType, filename) => {
        handleFsEvent(installDir, filename);
      });
      w.on('error', () => {
        // Ignore transient watch errors instead of crashing daemon
      });
      unrefTimer(w);
      watchers.push(w);
    } catch {
      // Fallback for platforms/filesystems without recursive fs.watch: watch top-level & non-symlink subdirs
      const dirsToWatch: string[] = [installDir];
      const collectSubdirs = (dir: string, depth: number): void => {
        if (depth > 4 || dirsToWatch.length >= 64) return;
        let entries: string[];
        try {
          entries = readdirSync(dir);
        } catch {
          return;
        }
        for (const name of entries) {
          if (IGNORED_PATH_SEGMENTS.has(name)) continue;
          const child = join(dir, name);
          try {
            const st = lstatSync(child);
            if (st.isSymbolicLink() || !st.isDirectory()) continue;
            dirsToWatch.push(child);
            collectSubdirs(child, depth + 1);
          } catch {
            continue;
          }
        }
      };
      collectSubdirs(installDir, 0);
      for (const dir of dirsToWatch) {
        try {
          const w = watch(dir, (_eventType, filename) => {
            handleFsEvent(dir, filename);
          });
          w.on('error', () => {});
          unrefTimer(w);
          watchers.push(w);
        } catch {
          continue;
        }
      }
    }

    if (watchers.length > 0) {
      this.watchersByPlugin.set(pluginId, watchers);
      this.installDirByPlugin.set(pluginId, installDir);
    }
  }

  private schedulePluginReload(pluginId: string): void {
    if (this.closed) return;
    this.pendingChangedPlugins.add(pluginId);
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.flushPendingReload();
    }, this.debounceMs);
    unrefTimer(this.debounceTimer);
  }

  private refreshLimitedDevTrust(changedIds: readonly string[]): void {
    const trustStore = new PluginTrustStore(this.trustStorePath);
    for (const pluginId of changedIds) {
      const installDir = this.installDirByPlugin.get(pluginId);
      if (!installDir) continue;
      const existing = trustStore.getTrust(pluginId, 'plugin');
      // Only re-bind already-approved 'limited' local dev plugins.
      // NEVER escalate 'untrusted' plugins and NEVER silently re-bind high-risk 'trusted' plugins!
      if (!existing || existing.tier !== 'limited') continue;
      try {
        const snapshot = capturePluginDirectorySnapshot(installDir, 'index.js', {
          maxFileBytes: MAX_LIMITED_PLUGIN_FILE_BYTES,
          maxTotalBytes: 8 * 1024 * 1024,
          shouldCapture: (relPosix, size) => {
            if (relPosix === 'goodvibes-bundle.json' || relPosix === 'manifest.json') {
              return size <= MAX_MANIFEST_BYTES;
            }
            const segs = relPosix.split('/');
            if (segs.some((seg) => seg === 'node_modules' || seg.toLowerCase() === '.git')) {
              return false;
            }
            const ext = posix.extname(relPosix).toLowerCase();
            return ALLOWED_PLUGIN_EXTENSIONS.has(ext) && size <= MAX_LIMITED_PLUGIN_FILE_BYTES;
          },
        });
        // Verify install directory hasn't moved before re-binding the limited snapshot digest
        if (existing.boundDir && existing.boundDir !== snapshot.rootRealpath) {
          continue;
        }
        trustStore.setTrust(pluginId, 'limited', {
          kind: 'plugin',
          snapshot,
          grantedBy: existing.grantedBy,
        });
      } catch (err) {
        this.onLog?.(
          pluginId,
          'warn',
          `Dev hot reload snapshot check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private async flushPendingReload(): Promise<void> {
    if (this.closed) return;
    if (this.reloadInFlight) {
      this.reloadQueued = true;
      return;
    }
    const changedIds = [...this.pendingChangedPlugins];
    this.pendingChangedPlugins.clear();
    if (changedIds.length === 0) return;

    this.reloadInFlight = true;
    try {
      this.refreshLimitedDevTrust(changedIds);
      await this.onTriggerReload(changedIds);
    } catch (err) {
      this.onLog?.(
        'plugin-host',
        'warn',
        `Dev hot reload failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.reloadInFlight = false;
      if (this.reloadQueued && !this.closed) {
        this.reloadQueued = false;
        if (this.pendingChangedPlugins.size > 0) {
          void this.flushPendingReload();
        }
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.pendingChangedPlugins.clear();
    for (const pluginId of [...this.watchersByPlugin.keys()]) {
      this.closePluginWatchers(pluginId);
    }
  }
}
