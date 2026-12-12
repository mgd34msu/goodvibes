import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';

/**
 * Local browser history & bookmark discovery and safe read-only ingestion
 * lifted from `main@0793f5bee:platform/knowledge/browser-history/**`.
 *
 * Always copies live SQLite DBs (`History`, `places.sqlite`, `History.db`) to an isolated
 * temp folder before opening read-only so active browsers never lock or contend.
 */

export type BrowserFamily = 'chromium' | 'firefox' | 'safari';

export interface DiscoveredBrowserProfile {
  readonly id: string;
  readonly browser: string;
  readonly family: BrowserFamily;
  readonly profile: string;
  readonly historyDbPath?: string | undefined;
  readonly bookmarksPath?: string | undefined;
}

export interface BrowserHistoryEntry {
  readonly url: string;
  readonly domain: string;
  readonly title: string;
  readonly visitCount: number;
  readonly lastVisitAt: number;
  readonly source: 'history' | 'bookmark';
  readonly browser: string;
}

const SENSITIVE_QUERY_KEYS = /token|key|secret|auth|session|sid|password|passwd|code|jwt|bearer|sig|signature/i;

export function sanitizeHistoryUrl(rawUrl: string): { readonly url: string; readonly domain: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Strip embedded credentials & sensitive query parameters
    parsed.username = '';
    parsed.password = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.hash = '';
    return {
      url: redactLocalText(parsed.toString()),
      domain: parsed.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function chromeTimestampToUnixMs(webkitMicros: number): number {
  if (!Number.isFinite(webkitMicros) || webkitMicros <= 0) return 0;
  // WebKit epoch starts 1601-01-01; offset to Unix epoch is 11644473600s
  return Math.max(0, Math.floor(webkitMicros / 1000 - 11_644_473_600_000));
}

function safariTimestampToUnixMs(cocoaSeconds: number): number {
  if (!Number.isFinite(cocoaSeconds) || cocoaSeconds <= 0) return 0;
  // Cocoa/CoreData epoch starts 2001-01-01; offset is 978307200s
  return Math.max(0, Math.floor((cocoaSeconds + 978_307_200) * 1000));
}

/**
 * Copy a potentially-locked SQLite database (+ optional `-wal` and `-shm` sidecars)
 * to a temp dir, run `reader`, and always delete the temp dir.
 */
export function withLockedSqliteCopy<T>(dbPath: string, reader: (db: Database) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'gv-browser-db-'));
  const target = join(dir, 'copy.sqlite');
  try {
    copyFileSync(dbPath, target);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) {
        try { copyFileSync(`${dbPath}${suffix}`, `${target}${suffix}`); } catch { /* ignore */ }
      }
    }
    const db = new Database(target, { readonly: true });
    try {
      return reader(db);
    } finally {
      db.close();
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function scanChromiumRoot(root: string, browser: string, out: DiscoveredBrowserProfile[]): void {
  if (!existsSync(root)) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name !== 'Default' && !name.startsWith('Profile ')) continue;
    const pDir = join(root, name);
    const hist = join(pDir, 'History');
    const bm = join(pDir, 'Bookmarks');
    if (existsSync(hist) || existsSync(bm)) {
      out.push({
        id: `${browser.toLowerCase().replace(/\s+/g, '-')}:${name}`,
        browser,
        family: 'chromium',
        profile: name,
        ...(existsSync(hist) ? { historyDbPath: hist } : {}),
        ...(existsSync(bm) ? { bookmarksPath: bm } : {}),
      });
    }
  }
}

function scanFirefoxRoot(root: string, browser: string, out: DiscoveredBrowserProfile[]): void {
  if (!existsSync(root)) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    const places = join(root, name, 'places.sqlite');
    if (existsSync(places)) {
      out.push({
        id: `${browser.toLowerCase().replace(/\s+/g, '-')}:${name}`,
        browser,
        family: 'firefox',
        profile: name,
        historyDbPath: places,
      });
    }
  }
}

export function discoverBrowserProfiles(homeDir = homedir(), platform: NodeJS.Platform = process.platform): DiscoveredBrowserProfile[] {
  const out: DiscoveredBrowserProfile[] = [];
  if (platform === 'linux') {
    const cfg = join(homeDir, '.config');
    scanChromiumRoot(join(cfg, 'google-chrome'), 'Chrome', out);
    scanChromiumRoot(join(cfg, 'chromium'), 'Chromium', out);
    scanChromiumRoot(join(cfg, 'BraveSoftware', 'Brave-Browser'), 'Brave', out);
    scanChromiumRoot(join(cfg, 'microsoft-edge'), 'Edge', out);
    scanChromiumRoot(join(cfg, 'vivaldi'), 'Vivaldi', out);
    scanFirefoxRoot(join(homeDir, '.mozilla', 'firefox'), 'Firefox', out);
    scanFirefoxRoot(join(homeDir, '.zen'), 'Zen', out);
    scanFirefoxRoot(join(homeDir, '.librewolf'), 'LibreWolf', out);
  } else if (platform === 'darwin') {
    const appSup = join(homeDir, 'Library', 'Application Support');
    scanChromiumRoot(join(appSup, 'Google', 'Chrome'), 'Chrome', out);
    scanChromiumRoot(join(appSup, 'Chromium'), 'Chromium', out);
    scanChromiumRoot(join(appSup, 'BraveSoftware', 'Brave-Browser'), 'Brave', out);
    scanChromiumRoot(join(appSup, 'Microsoft Edge'), 'Edge', out);
    scanChromiumRoot(join(appSup, 'Arc', 'User Data'), 'Arc', out);
    scanChromiumRoot(join(appSup, 'Vivaldi'), 'Vivaldi', out);
    scanFirefoxRoot(join(appSup, 'Firefox', 'Profiles'), 'Firefox', out);
    scanFirefoxRoot(join(appSup, 'zen', 'Profiles'), 'Zen', out);
    const safariDb = join(homeDir, 'Library', 'Safari', 'History.db');
    if (existsSync(safariDb)) {
      out.push({
        id: 'safari:default',
        browser: 'Safari',
        family: 'safari',
        profile: 'Default',
        historyDbPath: safariDb,
      });
    }
  }
  return out;
}

function readChromiumBookmarks(bookmarksPath: string, browser: string, limit: number): BrowserHistoryEntry[] {
  const entries: BrowserHistoryEntry[] = [];
  try {
    const parsed = JSON.parse(readFileSync(bookmarksPath, 'utf8')) as {
      roots?: Record<string, unknown>;
    };
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object' || entries.length >= limit) return;
      const obj = node as Record<string, unknown>;
      if (obj['type'] === 'url' && typeof obj['url'] === 'string') {
        const clean = sanitizeHistoryUrl(obj['url']);
        if (clean) {
          entries.push({
            url: clean.url,
            domain: clean.domain,
            title: redactLocalText(typeof obj['name'] === 'string' && obj['name'].trim() ? obj['name'].trim() : clean.domain),
            visitCount: 1,
            lastVisitAt: typeof obj['date_added'] === 'string' ? chromeTimestampToUnixMs(Number(obj['date_added'])) : Date.now(),
            source: 'bookmark',
            browser,
          });
        }
      }
      if (Array.isArray(obj['children'])) {
        for (const child of obj['children']) walk(child);
      }
    };
    if (parsed.roots) {
      for (const root of Object.values(parsed.roots)) walk(root);
    }
  } catch {
    // ignore unreadable bookmarks JSON
  }
  return entries;
}

export function readBrowserProfileEntries(
  profile: DiscoveredBrowserProfile,
  opts?: { readonly limit?: number | undefined; readonly sinceMs?: number | undefined },
): BrowserHistoryEntry[] {
  const limit = Math.max(1, Math.min(2000, opts?.limit ?? 200));
  const sinceMs = opts?.sinceMs ?? 0;
  const results: BrowserHistoryEntry[] = [];

  if (profile.historyDbPath && existsSync(profile.historyDbPath)) {
    try {
      const dbRows = withLockedSqliteCopy(profile.historyDbPath, (db): BrowserHistoryEntry[] => {
        if (profile.family === 'chromium') {
          const rows = db.query<
            { url: string; title: string | null; visit_count: number; last_visit_time: number },
            [number]
          >('SELECT url, title, visit_count, last_visit_time FROM urls ORDER BY last_visit_time DESC LIMIT ?').all(limit);
          return rows.flatMap((r) => {
            const ts = chromeTimestampToUnixMs(r.last_visit_time);
            if (sinceMs > 0 && ts < sinceMs) return [];
            const clean = sanitizeHistoryUrl(r.url);
            if (!clean) return [];
            return [{
              url: clean.url,
              domain: clean.domain,
              title: redactLocalText((r.title ?? '').trim() || clean.domain),
              visitCount: Math.max(1, r.visit_count || 1),
              lastVisitAt: ts,
              source: 'history' as const,
              browser: profile.browser,
            }];
          });
        }
        if (profile.family === 'firefox') {
          const rows = db.query<
            { url: string; title: string | null; visit_count: number | null; last_visit_date: number | null },
            [number]
          >('SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE hidden = 0 ORDER BY last_visit_date DESC LIMIT ?').all(limit);
          return rows.flatMap((r) => {
            const ts = r.last_visit_date ? Math.floor(r.last_visit_date / 1000) : 0;
            if (sinceMs > 0 && ts < sinceMs) return [];
            const clean = sanitizeHistoryUrl(r.url);
            if (!clean) return [];
            return [{
              url: clean.url,
              domain: clean.domain,
              title: redactLocalText((r.title ?? '').trim() || clean.domain),
              visitCount: Math.max(1, r.visit_count ?? 1),
              lastVisitAt: ts,
              source: 'history' as const,
              browser: profile.browser,
            }];
          });
        }
        // Safari / Orion `History.db`
        const rows = db.query<
          { url: string; title: string | null; visit_count: number; visit_time: number },
          [number]
        >(
          `SELECT i.url AS url, MAX(v.title) AS title, i.visit_count AS visit_count, MAX(v.visit_time) AS visit_time
           FROM history_items i
           LEFT JOIN history_visits v ON v.history_item = i.id
           GROUP BY i.id
           ORDER BY visit_time DESC
           LIMIT ?`,
        ).all(limit);
        return rows.flatMap((r) => {
          const ts = safariTimestampToUnixMs(r.visit_time);
          if (sinceMs > 0 && ts < sinceMs) return [];
          const clean = sanitizeHistoryUrl(r.url);
          if (!clean) return [];
          return [{
            url: clean.url,
            domain: clean.domain,
            title: redactLocalText((r.title ?? '').trim() || clean.domain),
            visitCount: Math.max(1, r.visit_count || 1),
            lastVisitAt: ts,
            source: 'history' as const,
            browser: profile.browser,
          }];
        });
      });
      results.push(...dbRows);
    } catch {
      // Skip corrupted or schema-incompatible profile DB
    }
  }

  if (profile.bookmarksPath && existsSync(profile.bookmarksPath)) {
    results.push(...readChromiumBookmarks(profile.bookmarksPath, profile.browser, limit));
  }

  // Deduplicate by canonical URL keeping highest visitCount / latest timestamp
  const byUrl = new Map<string, BrowserHistoryEntry>();
  for (const item of results) {
    const prev = byUrl.get(item.url);
    if (!prev) {
      byUrl.set(item.url, item);
    } else {
      byUrl.set(item.url, {
        ...prev,
        title: prev.title.length >= item.title.length ? prev.title : item.title,
        visitCount: Math.max(prev.visitCount, item.visitCount),
        lastVisitAt: Math.max(prev.lastVisitAt, item.lastVisitAt),
      });
    }
  }
  return [...byUrl.values()].sort((a, b) => b.lastVisitAt - a.lastVisitAt).slice(0, limit);
}
