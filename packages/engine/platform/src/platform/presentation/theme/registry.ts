/**
 * registry.ts, the bundled-theme catalog.
 *
 * The catalog array is built inside listBundledThemes on each call, never at
 * module scope: imported theme bindings are only read when a caller asks, so
 * module evaluation order inside a compiled bundle cannot observe an
 * uninitialized binding.
 *
 * The `system` theme is not in this catalog. It has no static file: consumers
 * probe their terminal and call generateSystemTheme(palette, mode), then treat
 * the result like any bundled theme's json. SYSTEM_THEME_NAME is the name a
 * settings UI should list and persist for it.
 */

import { existsSync, readdirSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { basename, join } from 'node:path';
import { CATPPUCCIN_THEME } from './bundled/catppuccin.js';
import { DRACULA_THEME } from './bundled/dracula.js';
import { GITHUB_THEME } from './bundled/github.js';
import { GOODVIBES_THEME } from './bundled/goodvibes.js';
import { GRUVBOX_THEME } from './bundled/gruvbox.js';
import { NEON_THEME } from './bundled/neon.js';
import { NORD_THEME } from './bundled/nord.js';
import { ONE_DARK_THEME } from './bundled/one-dark.js';
import { ROSEPINE_THEME } from './bundled/rosepine.js';
import { SOLARIZED_THEME } from './bundled/solarized.js';
import { TOKYONIGHT_THEME } from './bundled/tokyonight.js';
import type { BundledTheme, ThemeJson } from './types.js';

const customThemes = new Map<string, BundledTheme>();
/** Last successfully parsed custom theme per absolute file path, retained across transient mid-write read/parse failures. */
const customThemesByFile = new Map<string, BundledTheme>();

function parseCustomThemeFile(filePath: string): BundledTheme | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || !raw['theme'] || typeof raw['theme'] !== 'object') return null;
    const stem = basename(filePath, '.json').trim().toLowerCase();
    const name = typeof raw['name'] === 'string' && raw['name'].trim().length > 0
      ? raw['name'].trim().toLowerCase()
      : stem;
    if (!name || name === 'system') return null;
    const label = typeof raw['label'] === 'string' && raw['label'].trim().length > 0
      ? raw['label'].trim()
      : name;
    const rawVariants = Array.isArray(raw['variants'])
      ? raw['variants'].filter((v): v is 'dark' | 'light' => v === 'dark' || v === 'light')
      : [];
    const variants: readonly ('dark' | 'light')[] = rawVariants.length > 0 ? rawVariants : ['dark', 'light'];
    return {
      name,
      label,
      variants,
      json: raw as unknown as ThemeJson,
    };
  } catch {
    return null;
  }
}

/**
 * Scan user and project theme directories (`~/.goodvibes/themes/*.json`, `<project>/.goodvibes/themes/*.json`)
 * and register valid custom JSON themes. Earlier directories take precedence; safe to call again on `/reload`.
 */
export function reloadCustomThemes(directories: readonly string[]): readonly BundledTheme[] {
  const nextThemes = new Map<string, BundledTheme>();
  const nextByFile = new Map<string, BundledTheme>();
  for (const dir of directories) {
    if (!dir || !existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      // Transient directory read failure while dir still exists: retain prior themes from this directory.
      const prefix = dir.endsWith('/') || dir.endsWith('\\') ? dir : `${dir}/`;
      for (const [filePath, prior] of customThemesByFile) {
        if (filePath.startsWith(prefix)) {
          nextByFile.set(filePath, prior);
          if (!nextThemes.has(prior.name)) nextThemes.set(prior.name, prior);
        }
      }
      continue;
    }
    for (const file of entries) {
      const filePath = join(dir, file);
      const parsed = parseCustomThemeFile(filePath);
      if (parsed) {
        nextByFile.set(filePath, parsed);
        if (!nextThemes.has(parsed.name)) {
          nextThemes.set(parsed.name, parsed);
        }
      } else {
        // File still exists on disk but failed to parse (e.g. non-atomic editor save in progress):
        // retain the last valid theme for this file rather than dropping the active theme.
        const prior = customThemesByFile.get(filePath);
        if (prior) {
          nextByFile.set(filePath, prior);
          if (!nextThemes.has(prior.name)) {
            nextThemes.set(prior.name, prior);
          }
        }
      }
    }
  }
  customThemes.clear();
  for (const [name, theme] of nextThemes) {
    customThemes.set(name, theme);
  }
  customThemesByFile.clear();
  for (const [filePath, theme] of nextByFile) {
    customThemesByFile.set(filePath, theme);
  }
  return [...customThemes.values()];
}

/** Currently loaded custom user/project themes. */
export function listCustomThemes(): BundledTheme[] {
  return [...customThemes.values()];
}

/**
 * Watch custom theme directories (`~/.goodvibes/themes`, `<project>/.goodvibes/themes`)
 * and hot-reload whenever a `.json` theme file is added, edited, or removed.
 * Returns a disposer that stops all watchers and cancels any pending debounce timer.
 */
export function watchCustomThemes(
  directories: readonly string[],
  onReload: (themes: readonly BundledTheme[]) => void,
  debounceMs = 150,
): () => void {
  const watchers: FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const schedule = (): void => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (disposed) return;
      const themes = reloadCustomThemes(directories);
      onReload(themes);
    }, debounceMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  for (const dir of directories) {
    if (!dir || !existsSync(dir)) continue;
    try {
      const watcher = watch(dir, (_event, filename) => {
        if (filename && !String(filename).endsWith('.json')) return;
        schedule();
      });
      watcher.on('error', () => {
        // Directory deleted or permissions changed; keep the app alive.
      });
      watchers.push(watcher);
    } catch {
      // Filesystem watch unavailable on this mount/platform.
    }
  }

  return () => {
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const watcher of watchers) {
      try { watcher.close(); } catch { /* ignore */ }
    }
    watchers.length = 0;
  };
}

/** The theme a fresh install uses. */
export const DEFAULT_THEME_NAME = 'goodvibes';

/** The terminal-following theme; generated at runtime by generateSystemTheme. */
export const SYSTEM_THEME_NAME = 'system';

/** Every bundled theme, default first. `variants` lists the modes it was authored for. */
export function listBundledThemes(): BundledTheme[] {
  const builtins: BundledTheme[] = [
    { name: 'goodvibes', label: 'GoodVibes', variants: ['dark', 'light'], json: GOODVIBES_THEME },
    { name: 'goodvibes-neon', label: 'GoodVibes Neon', variants: ['dark', 'light'], json: NEON_THEME },
    { name: 'catppuccin', label: 'Catppuccin', variants: ['dark', 'light'], json: CATPPUCCIN_THEME },
    { name: 'tokyonight', label: 'Tokyo Night', variants: ['dark', 'light'], json: TOKYONIGHT_THEME },
    { name: 'dracula', label: 'Dracula', variants: ['dark', 'light'], json: DRACULA_THEME },
    { name: 'nord', label: 'Nord', variants: ['dark'], json: NORD_THEME },
    { name: 'gruvbox', label: 'Gruvbox', variants: ['dark', 'light'], json: GRUVBOX_THEME },
    { name: 'one-dark', label: 'One Dark', variants: ['dark'], json: ONE_DARK_THEME },
    { name: 'rosepine', label: 'Rosé Pine', variants: ['dark', 'light'], json: ROSEPINE_THEME },
    { name: 'solarized', label: 'Solarized', variants: ['dark', 'light'], json: SOLARIZED_THEME },
    { name: 'github', label: 'GitHub', variants: ['dark', 'light'], json: GITHUB_THEME },
  ];
  const byName = new Map<string, BundledTheme>(builtins.map((t) => [t.name, t]));
  for (const [name, custom] of customThemes) {
    byName.set(name, custom);
  }
  return [...byName.values()];
}

/** Look up a bundled theme by name; undefined for unknown names and for 'system'. */
export function getBundledTheme(name: string): BundledTheme | undefined {
  return listBundledThemes().find((theme) => theme.name === name);
}
