import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';

export type BrowserHistoryFamily = 'chromium' | 'firefox' | 'safari';

export interface BrowserHistoryProfile {
  readonly id: string;
  readonly browser: string;
  readonly family: BrowserHistoryFamily;
  readonly profile: string;
  readonly historyDbPath?: string | undefined;
  readonly bookmarksPath?: string | undefined;
}

export interface BrowserHistoryItem {
  readonly url: string;
  readonly domain: string;
  readonly title: string;
  readonly visitCount: number;
  readonly lastVisitAt: number;
  readonly transition?: string | undefined;
  readonly source: 'history' | 'bookmark';
  readonly browser: string;
}

const SENSITIVE_QUERY_KEYS = /token|key|secret|auth|session|sid|password|passwd|code|jwt|bearer|sig|signature/i;
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000;
const SAFARI_EPOCH_OFFSET_MS = 978_307_200_000;

const CHROMIUM_CORE_TRANSITIONS: Readonly<Record<number, string>> = {
  0: 'link',
  1: 'typed',
  2: 'auto_bookmark',
  3: 'auto_subframe',
  4: 'manual_subframe',
  5: 'generated',
  6: 'auto_toplevel',
  7: 'form_submit',
  8: 'reload',
  9: 'keyword',
  10: 'keyword_generated',
};

export function decodeChromiumTransition(rawTransition: number): string {
  const core = rawTransition & 0xff;
  return CHROMIUM_CORE_TRANSITIONS[core] ?? 'other';
}

export function sanitizeBrowserHistoryUrl(rawUrl: string): { readonly url: string; readonly domain: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    return { url: parsed.toString(), domain: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

/**
 * Safely read a live locked SQLite browser database by copying `-wal` and `-shm`
 * BEFORE copying the main database into a private `0700` temp directory, opening
 * strictly `readonly: true`, and deleting the temp directory in `finally`.
 */
export function withLockedBrowserSqlite<T>(dbPath: string, reader: (db: Database) => T): T {
  const tempDir = mkdtempSync(join(tmpdir(), 'gv-bh-'));
  const target = join(tempDir, 'history.sqlite');
  let db: Database | null = null;
  try {
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      if (existsSync(sidecar)) {
        try { copyFileSync(sidecar, `${target}${suffix}`); } catch { /* ignore */ }
      }
    }
    copyFileSync(dbPath, target);
    db = new Database(target, { readonly: true });
    return reader(db);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function scanChromiumDir(root: string, browser: string, out: BrowserHistoryProfile[]): void {
  if (!existsSync(root)) return;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name !== 'Default' && !e.name.startsWith('Profile ')) continue;
    const pDir = join(root, e.name);
    const hist = join(pDir, 'History');
    const bmk = join(pDir, 'Bookmarks');
    if (existsSync(hist) || existsSync(bmk)) {
      out.push({
        id: `${browser.toLowerCase()}:${e.name}`,
        browser,
        family: 'chromium',
        profile: e.name,
        ...(existsSync(hist) ? { historyDbPath: hist } : {}),
        ...(existsSync(bmk) ? { bookmarksPath: bmk } : {}),
      });
    }
  }
}

function scanFirefoxDir(root: string, browser: string, out: BrowserHistoryProfile[]): void {
  if (!existsSync(root)) return;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const places = join(root, e.name, 'places.sqlite');
    if (existsSync(places)) {
      out.push({
        id: `${browser.toLowerCase()}:${e.name}`,
        browser,
        family: 'firefox',
        profile: e.name,
        historyDbPath: places,
      });
    }
  }
}

export function discoverLocalBrowserProfiles(homeDir = homedir(), platform = process.platform): BrowserHistoryProfile[] {
  const out: BrowserHistoryProfile[] = [];
  if (platform === 'linux') {
    const cfg = join(homeDir, '.config');
    scanChromiumDir(join(cfg, 'google-chrome'), 'Chrome', out);
    scanChromiumDir(join(cfg, 'chromium'), 'Chromium', out);
    scanChromiumDir(join(cfg, 'BraveSoftware', 'Brave-Browser'), 'Brave', out);
    scanChromiumDir(join(cfg, 'microsoft-edge'), 'Edge', out);
    scanChromiumDir(join(cfg, 'vivaldi'), 'Vivaldi', out);
    scanFirefoxDir(join(homeDir, '.mozilla', 'firefox'), 'Firefox', out);
    scanFirefoxDir(join(homeDir, '.zen'), 'Zen', out);
    scanFirefoxDir(join(homeDir, '.librewolf'), 'LibreWolf', out);
  } else if (platform === 'darwin') {
    const appSup = join(homeDir, 'Library', 'Application Support');
    scanChromiumDir(join(appSup, 'Google', 'Chrome'), 'Chrome', out);
    scanChromiumDir(join(appSup, 'Chromium'), 'Chromium', out);
    scanChromiumDir(join(appSup, 'BraveSoftware', 'Brave-Browser'), 'Brave', out);
    scanChromiumDir(join(appSup, 'Microsoft Edge'), 'Edge', out);
    scanChromiumDir(join(appSup, 'Arc', 'User Data'), 'Arc', out);
    scanFirefoxDir(join(appSup, 'Firefox', 'Profiles'), 'Firefox', out);
    const safariDb = join(homeDir, 'Library', 'Safari', 'History.db');
    if (existsSync(safariDb)) {
      out.push({ id: 'safari:default', browser: 'Safari', family: 'safari', profile: 'default', historyDbPath: safariDb });
    }
  }
  return out;
}

export function readLocalBrowserHistory(
  profile: BrowserHistoryProfile,
  options?: { readonly limit?: number | undefined; readonly sinceMs?: number | undefined; readonly domain?: string | undefined; readonly includeBookmarks?: boolean | undefined },
): BrowserHistoryItem[] {
  const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
  const sinceMs = options?.sinceMs ?? 0;
  const domainFilter = options?.domain?.trim().toLowerCase();
  const out: BrowserHistoryItem[] = [];

  if (profile.historyDbPath && existsSync(profile.historyDbPath)) {
    try {
      withLockedBrowserSqlite(profile.historyDbPath, (db) => {
        if (profile.family === 'chromium') {
          const hasVisits = Boolean(
            db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name='visits'`).get(),
          );
          const rows = hasVisits
            ? db.query<{ url: string; title: string | null; visit_count: number; last_visit_time: number; transition: number | null }, [number]>(
                `SELECT u.url, u.title, u.visit_count, u.last_visit_time,
                        (SELECT v.transition FROM visits v WHERE v.url = u.id ORDER BY v.visit_time DESC LIMIT 1) AS transition
                 FROM urls u ORDER BY u.last_visit_time DESC LIMIT ?`,
              ).all(limit * 2)
            : db.query<{ url: string; title: string | null; visit_count: number; last_visit_time: number }, [number]>(
                'SELECT url, title, visit_count, last_visit_time FROM urls ORDER BY last_visit_time DESC LIMIT ?',
              ).all(limit * 2).map((r) => ({ ...r, transition: null as number | null }));
          for (const r of rows) {
            const safe = sanitizeBrowserHistoryUrl(r.url);
            if (!safe) continue;
            if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
            const lastVisitAt = Math.max(0, Math.floor(r.last_visit_time / 1000) - CHROME_EPOCH_OFFSET_MS);
            if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
            out.push({
              url: safe.url,
              domain: safe.domain,
              title: redactLocalText((r.title || safe.domain).trim()).slice(0, 200),
              visitCount: Math.max(1, r.visit_count),
              lastVisitAt,
              ...(r.transition !== null ? { transition: decodeChromiumTransition(r.transition) } : {}),
              source: 'history',
              browser: profile.browser,
            });
            if (out.length >= limit) break;
          }
        } else if (profile.family === 'firefox') {
          const rows = db.query<{ url: string; title: string | null; visit_count: number; last_visit_date: number | null }, [number]>(
            'SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE last_visit_date IS NOT NULL ORDER BY last_visit_date DESC LIMIT ?',
          ).all(limit * 2);
          for (const r of rows) {
            const safe = sanitizeBrowserHistoryUrl(r.url);
            if (!safe) continue;
            if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
            const lastVisitAt = Math.max(0, Math.floor((r.last_visit_date ?? 0) / 1000));
            if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
            out.push({
              url: safe.url,
              domain: safe.domain,
              title: redactLocalText((r.title || safe.domain).trim()).slice(0, 200),
              visitCount: Math.max(1, r.visit_count),
              lastVisitAt,
              source: 'history',
              browser: profile.browser,
            });
            if (out.length >= limit) break;
          }
        } else if (profile.family === 'safari') {
          const rows = db.query<{ url: string; title: string | null; visit_count: number; visit_time: number }, [number]>(
            `SELECT hi.url AS url, hv.title AS title, hi.visit_count AS visit_count, hv.visit_time AS visit_time
             FROM history_items hi
             JOIN history_visits hv ON hv.history_item = hi.id
             ORDER BY hv.visit_time DESC LIMIT ?`,
          ).all(limit * 2);
          for (const r of rows) {
            const safe = sanitizeBrowserHistoryUrl(r.url);
            if (!safe) continue;
            if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
            const lastVisitAt = Math.max(0, Math.floor(r.visit_time * 1000) + SAFARI_EPOCH_OFFSET_MS);
            if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
            out.push({
              url: safe.url,
              domain: safe.domain,
              title: redactLocalText((r.title || safe.domain).trim()).slice(0, 200),
              visitCount: Math.max(1, r.visit_count),
              lastVisitAt,
              source: 'history',
              browser: profile.browser,
            });
            if (out.length >= limit) break;
          }
        }
      });
    } catch {
      // Unreadable/corrupt profile DB: return partial results cleanly
    }
  }

  if ((options?.includeBookmarks ?? true) && profile.bookmarksPath && existsSync(profile.bookmarksPath) && out.length < limit) {
    try {
      const parsed = JSON.parse(readFileSync(profile.bookmarksPath, 'utf8')) as { roots?: Record<string, unknown> };
      const walk = (node: unknown): void => {
        if (!node || typeof node !== 'object' || out.length >= limit) return;
        const rec = node as { type?: string; url?: string; name?: string; children?: unknown[] };
        if (rec.type === 'url' && typeof rec.url === 'string') {
          const safe = sanitizeBrowserHistoryUrl(rec.url);
          if (safe && (!domainFilter || safe.domain === domainFilter || safe.domain.endsWith(`.${domainFilter}`))) {
            out.push({
              url: safe.url,
              domain: safe.domain,
              title: redactLocalText((rec.name || safe.domain).trim()).slice(0, 200),
              visitCount: 1,
              lastVisitAt: Date.now(),
              source: 'bookmark',
              browser: profile.browser,
            });
          }
        }
        if (Array.isArray(rec.children)) {
          for (const child of rec.children) walk(child);
        }
      };
      if (parsed.roots) {
        for (const r of Object.values(parsed.roots)) walk(r);
      }
    } catch { /* ignore malformed bookmarks JSON */ }
  }

  return out.slice(0, limit);
}
