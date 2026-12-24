import { Database } from 'bun:sqlite';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { sanitizeHistoryTitle, sanitizeHistoryUrl } from '@goodvibes/redaction';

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

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000;
const SAFARI_EPOCH_OFFSET_MS = 978_307_200_000;
export const MAX_BROWSER_DB_BYTES = 128 * 1024 * 1024; // 128 MiB
const MAX_BOOKMARKS_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TITLE_CHARS = 200;
const COPY_CHUNK_BYTES = 65_536;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;

function parseChromeBookmarkTimestampMs(raw: unknown): number {
  const num = typeof raw === 'string' ? Number.parseInt(raw, 10) : typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(0, Math.floor(num / 1000) - CHROME_EPOCH_OFFSET_MS);
}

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

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (match, entity: string) => XML_ENTITIES[entity] ?? match);
}

function resolveTrustedOsPrefix(absPath: string): { readonly base: string; readonly tailSegments: readonly string[] } {
  const candidates: string[] = [];
  for (const rawBase of [homedir(), tmpdir()]) {
    if (!rawBase) continue;
    const absBase = resolve(rawBase);
    candidates.push(absBase);
    try {
      const realBase = realpathSync(absBase);
      if (realBase !== absBase) candidates.push(realBase);
    } catch { /* ignore */ }
  }
  // Prefer the longest matching OS root so macOS `/var -> /private/var` above `tmpdir()`/`homedir()`
  // does not cause false rejections, while EVERY segment beneath it is strictly verified via `lstatSync`.
  candidates.sort((a, b) => b.length - a.length);
  for (const base of candidates) {
    const rel = relative(base, absPath);
    if (rel === '' || (!rel.startsWith('..') && rel !== '..' && !rel.startsWith(sep))) {
      return {
        base,
        tailSegments: rel ? rel.split(/[\\/]+/).filter(Boolean) : [],
      };
    }
  }
  const root = parsePath(absPath).root || sep;
  const rel = relative(root, absPath);
  return {
    base: root,
    tailSegments: rel ? rel.split(/[\\/]+/).filter(Boolean) : [],
  };
}

/**
 * Verify that neither the target path nor any traversed parent directory beneath the OS root
 * (or explicit `trustedRoot`) is a symbolic link, using `lstatSync` on every component plus
 * `realpathSync` verification. Closes both POSIX parent-directory symlink attacks and Windows
 * `O_NOFOLLOW === 0` leaf symlink bypasses.
 */
function assertNoSymlinkPath(targetPath: string, trustedRoot?: string): { readonly resolvedPath: string; readonly lstat: Stats } {
  const absTarget = resolve(targetPath);
  let walkBase: string;
  let tailSegments: readonly string[];
  if (trustedRoot) {
    const absRoot = resolve(trustedRoot);
    const rel = relative(absRoot, absTarget);
    if (rel.startsWith('..') || rel === '..' || rel.startsWith(sep)) {
      throw new Error(`Refusing path outside trusted root: ${targetPath}`);
    }
    walkBase = absRoot;
    tailSegments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  } else {
    const resolvedPrefix = resolveTrustedOsPrefix(absTarget);
    walkBase = resolvedPrefix.base;
    tailSegments = resolvedPrefix.tailSegments;
  }

  let current = walkBase;
  let lastStat = lstatSync(current);
  if (tailSegments.length === 0 && lastStat.isSymbolicLink()) {
    throw new Error(`Refusing to access symbolic link: ${targetPath}`);
  }
  for (const seg of tailSegments) {
    current = join(current, seg);
    lastStat = lstatSync(current);
    if (lastStat.isSymbolicLink()) {
      throw new Error(`Refusing to traverse or open symbolic link component: ${current}`);
    }
  }

  const realTarget = realpathSync(absTarget);
  const realBase = realpathSync(walkBase);
  const expectedCanonical = tailSegments.length > 0 ? join(realBase, ...tailSegments) : realBase;
  if (realTarget !== expectedCanonical) {
    throw new Error(`Refusing path with symlink resolution mismatch: ${targetPath}`);
  }
  return { resolvedPath: realTarget, lstat: lastStat };
}

function verifyOpenedFdMatchesLstat(fd: number, lstat: Stats, filePath: string): Stats {
  const st = fstatSync(fd);
  if (!st.isFile()) {
    throw new Error(`Refusing to read non-regular file: ${filePath}`);
  }
  if (lstat.ino > 0 && st.ino > 0 && (st.dev !== lstat.dev || st.ino !== lstat.ino)) {
    throw new Error(`Refusing file modified/swapped during open (TOCTOU): ${filePath}`);
  }
  return st;
}

function readBoundedFileBytes(filePath: string, maxBytes: number): Buffer {
  const { resolvedPath, lstat } = assertNoSymlinkPath(filePath);
  if (!lstat.isFile()) {
    throw new Error(`Refusing to read non-regular file: ${filePath}`);
  }
  const fd = openSync(resolvedPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  try {
    const st = verifyOpenedFdMatchesLstat(fd, lstat, filePath);
    if (st.size > maxBytes) {
      throw new Error(`File exceeds maximum allowed size (${maxBytes} bytes): ${filePath}`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(1, maxBytes + 1)));
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File grew past maximum allowed size (${maxBytes} bytes): ${filePath}`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

function copyBoundedFile(srcPath: string, destPath: string, maxBytes: number): number {
  const { resolvedPath, lstat } = assertNoSymlinkPath(srcPath);
  if (!lstat.isFile()) {
    throw new Error(`Refusing to copy non-regular file: ${srcPath}`);
  }
  const srcFd = openSync(resolvedPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  let destFd: number | undefined;
  try {
    const st = verifyOpenedFdMatchesLstat(srcFd, lstat, srcPath);
    if (st.size > maxBytes) {
      throw new Error(`Browser database exceeds maximum allowed size (${maxBytes} bytes): ${srcPath}`);
    }
    destFd = openSync(destPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, 0o600);
    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const n = readSync(srcFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Browser database grew past maximum allowed size (${maxBytes} bytes): ${srcPath}`);
      }
      let offset = 0;
      while (offset < n) {
        const written = writeSync(destFd, buf, offset, n - offset);
        if (written <= 0) throw new Error(`Short write while copying ${srcPath}`);
        offset += written;
      }
    }
    return total;
  } finally {
    closeSync(srcFd);
    if (destFd !== undefined) closeSync(destFd);
  }
}

function openCopiedSqliteReadOnlyWithWalRecovery(target: string): Database {
  let db: Database | null = null;
  try {
    db = new Database(target, { readonly: true });
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch (readonlyErr) {
    try { db?.close(); } catch { /* ignore */ }
    db = null;
    // Isolated temp copy may be a WAL-mode DB with missing/stale `-shm`, where SQLite
    // throws SQLITE_READONLY_RECOVERY under SQLITE_OPEN_READONLY. Recover/checkpoint on
    // the isolated temp copy, then re-open strictly read-only.
    try { rmSync(`${target}-shm`, { force: true }); } catch { /* ignore */ }
    let rw: Database | null = null;
    try {
      rw = new Database(target);
      rw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      rw.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      try { rw?.close(); } catch { /* ignore */ }
      throw readonlyErr;
    }
    try { rw.close(); } catch { /* ignore */ }
    const recovered = new Database(target, { readonly: true });
    try {
      recovered.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
      return recovered;
    } catch (err) {
      try { recovered.close(); } catch { /* ignore */ }
      throw err;
    }
  }
}

/**
 * Safely read a live locked SQLite browser database by copying `-wal` and `-shm` as a coupled pair
 * BEFORE copying the main database into a private `0700` temp directory with strict regular-file
 * and byte-size caps, performing isolated WAL recovery if `-shm` is absent/stale, opening
 * strictly `readonly: true`, and deleting the temp directory in `finally`.
 */
export function withLockedBrowserSqlite<T>(
  dbPath: string,
  reader: (db: Database) => T,
  maxBytes = MAX_BROWSER_DB_BYTES,
): T {
  const tempDir = mkdtempSync(join(tmpdir(), 'gv-bh-'));
  try { chmodSync(tempDir, 0o700); } catch { /* ignore */ }
  const target = join(tempDir, 'history.sqlite');
  let db: Database | null = null;
  try {
    let remaining = Math.max(0, maxBytes);
    const walSrc = `${dbPath}-wal`;
    const shmSrc = `${dbPath}-shm`;
    if (remaining > 0 && existsSync(walSrc)) {
      let walCopied = false;
      try {
        const walBytes = copyBoundedFile(walSrc, `${target}-wal`, remaining);
        remaining = Math.max(0, remaining - walBytes);
        walCopied = true;
      } catch {
        try { rmSync(`${target}-wal`, { force: true }); } catch { /* ignore */ }
      }
      if (walCopied && remaining > 0 && existsSync(shmSrc)) {
        try {
          const shmBytes = copyBoundedFile(shmSrc, `${target}-shm`, remaining);
          remaining = Math.max(0, remaining - shmBytes);
        } catch {
          try { rmSync(`${target}-shm`, { force: true }); } catch { /* ignore */ }
        }
      }
    }
    copyBoundedFile(dbPath, target, remaining);
    db = openCopiedSqliteReadOnlyWithWalRecovery(target);
    return reader(db);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function isSafeNonSymlinkFile(filePath: string, homeDir: string): boolean {
  try {
    const { lstat } = assertNoSymlinkPath(filePath, homeDir);
    return lstat.isFile();
  } catch {
    return false;
  }
}

function scanChromiumDir(root: string, browser: string, out: BrowserHistoryProfile[], homeDir: string): void {
  if (!existsSync(root)) return;
  try {
    const { lstat } = assertNoSymlinkPath(root, homeDir);
    if (!lstat.isDirectory()) return;
  } catch {
    return;
  }
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isDirectory()) continue;
    if (e.name !== 'Default' && !e.name.startsWith('Profile ')) continue;
    const pDir = join(root, e.name);
    const hist = join(pDir, 'History');
    const bmk = join(pDir, 'Bookmarks');
    const hasHist = isSafeNonSymlinkFile(hist, homeDir);
    const hasBmk = isSafeNonSymlinkFile(bmk, homeDir);
    if (hasHist || hasBmk) {
      out.push({
        id: `${browser.toLowerCase()}:${e.name}`,
        browser,
        family: 'chromium',
        profile: e.name,
        ...(hasHist ? { historyDbPath: hist } : {}),
        ...(hasBmk ? { bookmarksPath: bmk } : {}),
      });
    }
  }
}

function scanFirefoxDir(root: string, browser: string, out: BrowserHistoryProfile[], homeDir: string): void {
  if (!existsSync(root)) return;
  try {
    const { lstat } = assertNoSymlinkPath(root, homeDir);
    if (!lstat.isDirectory()) return;
  } catch {
    return;
  }
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isDirectory()) continue;
    const places = join(root, e.name, 'places.sqlite');
    if (isSafeNonSymlinkFile(places, homeDir)) {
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
    scanChromiumDir(join(cfg, 'google-chrome'), 'Chrome', out, homeDir);
    scanChromiumDir(join(cfg, 'chromium'), 'Chromium', out, homeDir);
    scanChromiumDir(join(cfg, 'BraveSoftware', 'Brave-Browser'), 'Brave', out, homeDir);
    scanChromiumDir(join(cfg, 'microsoft-edge'), 'Edge', out, homeDir);
    scanChromiumDir(join(cfg, 'vivaldi'), 'Vivaldi', out, homeDir);
    scanFirefoxDir(join(homeDir, '.mozilla', 'firefox'), 'Firefox', out, homeDir);
    scanFirefoxDir(join(homeDir, '.zen'), 'Zen', out, homeDir);
    scanFirefoxDir(join(homeDir, '.librewolf'), 'LibreWolf', out, homeDir);
  } else if (platform === 'darwin') {
    const appSup = join(homeDir, 'Library', 'Application Support');
    scanChromiumDir(join(appSup, 'Google', 'Chrome'), 'Chrome', out, homeDir);
    scanChromiumDir(join(appSup, 'Chromium'), 'Chromium', out, homeDir);
    scanChromiumDir(join(appSup, 'BraveSoftware', 'Brave-Browser'), 'Brave', out, homeDir);
    scanChromiumDir(join(appSup, 'Microsoft Edge'), 'Edge', out, homeDir);
    scanChromiumDir(join(appSup, 'Arc', 'User Data'), 'Arc', out, homeDir);
    scanFirefoxDir(join(appSup, 'Firefox', 'Profiles'), 'Firefox', out, homeDir);
    const safariDb = join(homeDir, 'Library', 'Safari', 'History.db');
    const safariBookmarks = join(homeDir, 'Library', 'Safari', 'Bookmarks.plist');
    const hasSafariDb = isSafeNonSymlinkFile(safariDb, homeDir);
    const hasSafariBookmarks = isSafeNonSymlinkFile(safariBookmarks, homeDir);
    if (hasSafariDb || hasSafariBookmarks) {
      out.push({
        id: 'safari:default',
        browser: 'Safari',
        family: 'safari',
        profile: 'default',
        ...(hasSafariDb ? { historyDbPath: safariDb } : {}),
        ...(hasSafariBookmarks ? { bookmarksPath: safariBookmarks } : {}),
      });
    }
  }
  return out;
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function readLocalBrowserHistory(
  profile: BrowserHistoryProfile,
  options?: {
    readonly limit?: number | undefined;
    readonly sinceMs?: number | undefined;
    readonly domain?: string | undefined;
    readonly includeBookmarks?: boolean | undefined;
    readonly extraSecrets?: readonly string[] | undefined;
  },
): BrowserHistoryItem[] {
  const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
  const sinceMs = options?.sinceMs ?? 0;
  const domainFilter = options?.domain?.trim().toLowerCase();
  const extraSecrets = options?.extraSecrets;
  const domainLikePattern = domainFilter ? `%${escapeSqlLikePattern(domainFilter)}%` : undefined;
  const maxScanRows = Math.max(limit * 20, 5_000);
  const batchSize = Math.max(limit * 2, 100);
  const sqlAuthorityLikeClause = (columnExpr: string): string => {
    const lowered = `TRIM(LOWER(${columnExpr}))`;
    const afterScheme = `SUBSTR(${lowered}, INSTR(${lowered}, '://') + 3)`;
    const slashIdx = `INSTR(${afterScheme}, '/')`;
    const authority = `CASE WHEN ${slashIdx} > 0 THEN SUBSTR(${afterScheme}, 1, ${slashIdx} - 1) ELSE ${afterScheme} END`;
    return `(INSTR(${lowered}, '://') > 0 AND ${authority} LIKE ? ESCAPE '\\')`;
  };
  const out: BrowserHistoryItem[] = [];

  if (profile.historyDbPath && existsSync(profile.historyDbPath)) {
    try {
      withLockedBrowserSqlite(profile.historyDbPath, (db) => {
        if (profile.family === 'chromium') {
          const hasVisits = Boolean(
            db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name='visits'`).get(),
          );
          const whereClauses: string[] = [];
          const baseParams: Array<string | number> = [];
          if (domainLikePattern) {
            whereClauses.push(sqlAuthorityLikeClause('u.url'));
            baseParams.push(domainLikePattern);
          }
          if (sinceMs > 0) {
            whereClauses.push('u.last_visit_time >= ?');
            baseParams.push(Math.max(0, (Math.floor(sinceMs) + CHROME_EPOCH_OFFSET_MS) * 1000 - 1000));
          }
          const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
          let offset = 0;
          let scanned = 0;
          while (out.length < limit && scanned < maxScanRows) {
            const batchLimit = Math.min(batchSize, maxScanRows - scanned);
            const rows = hasVisits
              ? db.query<{ url: string; title: string | null; visit_count: number; last_visit_time: number; transition: number | null }, Array<string | number>>(
                  `SELECT u.url, u.title, u.visit_count, u.last_visit_time,
                          (SELECT v.transition FROM visits v WHERE v.url = u.id ORDER BY v.visit_time DESC LIMIT 1) AS transition
                   FROM urls u ${whereSql} ORDER BY u.last_visit_time DESC, u.rowid DESC LIMIT ? OFFSET ?`,
                ).all(...baseParams, batchLimit, offset)
              : db.query<{ url: string; title: string | null; visit_count: number; last_visit_time: number }, Array<string | number>>(
                  `SELECT u.url, u.title, u.visit_count, u.last_visit_time FROM urls u ${whereSql} ORDER BY u.last_visit_time DESC, u.rowid DESC LIMIT ? OFFSET ?`,
                ).all(...baseParams, batchLimit, offset).map((r) => ({ ...r, transition: null as number | null }));
            if (rows.length === 0) break;
            scanned += rows.length;
            offset += rows.length;
            for (const r of rows) {
              const safe = sanitizeHistoryUrl(r.url, extraSecrets);
              if (!safe) continue;
              if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
              const lastVisitAt = Math.max(0, Math.floor(r.last_visit_time / 1000) - CHROME_EPOCH_OFFSET_MS);
              if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeHistoryTitle(r.title, safe.domain, extraSecrets).slice(0, MAX_TITLE_CHARS),
                visitCount: Math.max(1, r.visit_count),
                lastVisitAt,
                ...(r.transition !== null ? { transition: decodeChromiumTransition(r.transition) } : {}),
                source: 'history',
                browser: profile.browser,
              });
              if (out.length >= limit) break;
            }
            if (rows.length < batchLimit) break;
          }
        } else if (profile.family === 'firefox') {
          const placesWhere: string[] = ['last_visit_date IS NOT NULL'];
          const placesBaseParams: Array<string | number> = [];
          if (domainLikePattern) {
            placesWhere.push(sqlAuthorityLikeClause('url'));
            placesBaseParams.push(domainLikePattern);
          }
          if (sinceMs > 0) {
            placesWhere.push('last_visit_date >= ?');
            placesBaseParams.push(Math.floor(sinceMs) * 1000);
          }
          let offset = 0;
          let scanned = 0;
          while (out.length < limit && scanned < maxScanRows) {
            const batchLimit = Math.min(batchSize, maxScanRows - scanned);
            const rows = db.query<{ url: string; title: string | null; visit_count: number; last_visit_date: number | null }, Array<string | number>>(
              `SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE ${placesWhere.join(' AND ')} ORDER BY last_visit_date DESC, rowid DESC LIMIT ? OFFSET ?`,
            ).all(...placesBaseParams, batchLimit, offset);
            if (rows.length === 0) break;
            scanned += rows.length;
            offset += rows.length;
            for (const r of rows) {
              const safe = sanitizeHistoryUrl(r.url, extraSecrets);
              if (!safe) continue;
              if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
              const lastVisitAt = Math.max(0, Math.floor((r.last_visit_date ?? 0) / 1000));
              if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeHistoryTitle(r.title, safe.domain, extraSecrets).slice(0, MAX_TITLE_CHARS),
                visitCount: Math.max(1, r.visit_count),
                lastVisitAt,
                source: 'history',
                browser: profile.browser,
              });
              if (out.length >= limit) break;
            }
            if (rows.length < batchLimit) break;
          }
          // Also read Firefox bookmarks from moz_bookmarks if present
          if ((options?.includeBookmarks ?? true) && out.length < limit) {
            const hasBookmarks = Boolean(
              db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name='moz_bookmarks'`).get(),
            );
            if (hasBookmarks) {
              const bWhere: string[] = ['b.type = 1'];
              const bBaseParams: Array<string | number> = [];
              if (domainLikePattern) {
                bWhere.push(sqlAuthorityLikeClause('p.url'));
                bBaseParams.push(domainLikePattern);
              }
              if (sinceMs > 0) {
                bWhere.push('b.dateAdded >= ?');
                bBaseParams.push(Math.floor(sinceMs) * 1000);
              }
              let bOffset = 0;
              let bScanned = 0;
              while (out.length < limit && bScanned < maxScanRows) {
                const batchLimit = Math.min(batchSize, maxScanRows - bScanned);
                const bRows = db.query<{ url: string; title: string | null; dateAdded: number | null }, Array<string | number>>(
                  `SELECT p.url AS url, COALESCE(b.title, p.title) AS title, b.dateAdded AS dateAdded
                   FROM moz_bookmarks b
                   JOIN moz_places p ON p.id = b.fk
                   WHERE ${bWhere.join(' AND ')}
                   ORDER BY b.dateAdded DESC, b.rowid DESC LIMIT ? OFFSET ?`,
                ).all(...bBaseParams, batchLimit, bOffset);
                if (bRows.length === 0) break;
                bScanned += bRows.length;
                bOffset += bRows.length;
                for (const r of bRows) {
                  const safe = sanitizeHistoryUrl(r.url, extraSecrets);
                  if (!safe) continue;
                  if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
                  const addedAt = Math.max(0, Math.floor((r.dateAdded ?? 0) / 1000));
                  if (sinceMs > 0 && addedAt < sinceMs) continue;
                  out.push({
                    url: safe.url,
                    domain: safe.domain,
                    title: sanitizeHistoryTitle(r.title, safe.domain, extraSecrets).slice(0, MAX_TITLE_CHARS),
                    visitCount: 1,
                    lastVisitAt: addedAt,
                    source: 'bookmark',
                    browser: profile.browser,
                  });
                  if (out.length >= limit) break;
                }
                if (bRows.length < batchLimit) break;
              }
            }
          }
        } else if (profile.family === 'safari') {
          const safariWhere: string[] = [];
          const safariBaseParams: Array<string | number> = [];
          if (domainLikePattern) {
            safariWhere.push(sqlAuthorityLikeClause('hi.url'));
            safariBaseParams.push(domainLikePattern);
          }
          if (sinceMs > 0) {
            safariWhere.push('hv.visit_time >= ?');
            safariBaseParams.push((sinceMs - SAFARI_EPOCH_OFFSET_MS - 1) / 1000);
          }
          const safariWhereSql = safariWhere.length > 0 ? `WHERE ${safariWhere.join(' AND ')}` : '';
          let offset = 0;
          let scanned = 0;
          while (out.length < limit && scanned < maxScanRows) {
            const batchLimit = Math.min(batchSize, maxScanRows - scanned);
            const rows = db.query<{ url: string; title: string | null; visit_count: number; visit_time: number }, Array<string | number>>(
              `SELECT hi.url AS url, hv.title AS title, hi.visit_count AS visit_count, hv.visit_time AS visit_time
               FROM history_items hi
               JOIN history_visits hv ON hv.history_item = hi.id
               ${safariWhereSql}
               ORDER BY hv.visit_time DESC, hv.rowid DESC LIMIT ? OFFSET ?`,
            ).all(...safariBaseParams, batchLimit, offset);
            if (rows.length === 0) break;
            scanned += rows.length;
            offset += rows.length;
            for (const r of rows) {
              const safe = sanitizeHistoryUrl(r.url, extraSecrets);
              if (!safe) continue;
              if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
              const lastVisitAt = Math.max(0, Math.floor(r.visit_time * 1000) + SAFARI_EPOCH_OFFSET_MS);
              if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeHistoryTitle(r.title, safe.domain, extraSecrets).slice(0, MAX_TITLE_CHARS),
                visitCount: Math.max(1, r.visit_count),
                lastVisitAt,
                source: 'history',
                browser: profile.browser,
              });
              if (out.length >= limit) break;
            }
            if (rows.length < batchLimit) break;
          }
        }
      });
    } catch {
      // Unreadable/corrupt profile DB: return partial results cleanly
    }
  }

  if ((options?.includeBookmarks ?? true) && profile.bookmarksPath && existsSync(profile.bookmarksPath) && out.length < limit) {
    try {
      const rawBookmarks = readBoundedFileBytes(profile.bookmarksPath, MAX_BOOKMARKS_FILE_BYTES).toString('utf8');
      if (profile.family === 'safari') {
        // Support XML-format Safari Bookmarks.plist bounded read (undated bookmarks have lastVisitAt === 0
        // and are excluded when sinceMs > 0 for consistency with Firefox and Chromium bookmarks).
        if (sinceMs === 0) {
          const urlMatches = rawBookmarks.matchAll(/<key>URLString<\/key>\s*<string>([^<]+)<\/string>/g);
          for (const m of urlMatches) {
            if (out.length >= limit) break;
            const safe = sanitizeHistoryUrl(decodeXmlEntities(m[1] ?? ''), extraSecrets);
            if (!safe) continue;
            if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
            out.push({
              url: safe.url,
              domain: safe.domain,
              title: safe.domain,
              visitCount: 1,
              lastVisitAt: 0,
              source: 'bookmark',
              browser: profile.browser,
            });
          }
        }
      } else {
        const parsed = JSON.parse(rawBookmarks) as { roots?: Record<string, unknown> };
        const walk = (node: unknown): void => {
          if (!node || typeof node !== 'object' || out.length >= limit) return;
          const rec = node as { type?: string; url?: string; name?: string; date_added?: string | number; date_last_used?: string | number; children?: unknown[] };
          if (rec.type === 'url' && typeof rec.url === 'string') {
            const safe = sanitizeHistoryUrl(rec.url, extraSecrets);
            if (safe && (!domainFilter || safe.domain === domainFilter || safe.domain.endsWith(`.${domainFilter}`))) {
              const lastVisitAt = parseChromeBookmarkTimestampMs(rec.date_last_used) || parseChromeBookmarkTimestampMs(rec.date_added);
              if (sinceMs > 0 && lastVisitAt < sinceMs) return;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeHistoryTitle(rec.name, safe.domain, extraSecrets).slice(0, MAX_TITLE_CHARS),
                visitCount: 1,
                lastVisitAt,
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
      }
    } catch { /* ignore malformed or oversized bookmarks file */ }
  }

  return out.slice(0, limit);
}
