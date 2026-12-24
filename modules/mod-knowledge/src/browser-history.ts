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
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { dropLinkTracking, redactLink, redactLinksInText, redactLocalText } from '@goodvibes/redaction';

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

/** An address from the browser as a model may see it, without tracking and sign-in data, and the site it belongs to. */
export function sanitizeHistoryUrl(
  rawUrl: string,
  extraSecrets?: readonly string[],
): { readonly url: string; readonly domain: string } | null {
  if (!URL.canParse(rawUrl.trim())) return null;
  // The form browsers store in their history: a page that is also a bookmark is found to be the same one
  const page = new URL(rawUrl.trim());
  const url = redactLink(page.href, extraSecrets);
  return url === null ? null : { url, domain: page.hostname };
}

/** A page without a title is stored by browsers with its address for one, so titles are cleaned like links. */
export function sanitizeHistoryTitle(
  rawTitle: string | null | undefined,
  fallbackDomain: string,
  extraSecrets?: readonly string[],
): string {
  const title = rawTitle?.trim() ?? '';
  return redactLinksInText(/\s/.test(title) ? title : dropLinkTracking(title), extraSecrets) || redactLocalText(fallbackDomain, extraSecrets);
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

export const MAX_BROWSER_DB_BYTES = 128 * 1024 * 1024; // 128 MiB
export const MAX_BOOKMARKS_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB
const COPY_CHUNK_BYTES = 65_536;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;

function assertRegularFileNoSymlinkAncestors(filePath: string, trustedRoot?: string): { readonly dev: number; readonly ino: number } {
  const resolvedTarget = resolve(filePath);
  const candidates = [trustedRoot, homedir(), tmpdir()]
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .map((p) => resolve(p));
  let baseDir: string | undefined;
  for (const cand of candidates) {
    const rel = relative(cand, resolvedTarget);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      if (!baseDir || cand.length > baseDir.length) {
        baseDir = cand;
      }
    }
  }

  // Verify every traversed directory segment below the trusted base is a real non-symlink directory
  if (baseDir) {
    const relDir = relative(baseDir, dirname(resolvedTarget));
    if (relDir && relDir !== '.' && !relDir.startsWith('..')) {
      let cur = baseDir;
      for (const seg of relDir.split(sep).filter(Boolean)) {
        cur = join(cur, seg);
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Refusing to traverse symlinked or non-directory ancestor: ${cur}`);
        }
      }
    }
  } else {
    // Fallback when target is outside homedir()/tmpdir(): check immediate parent chain (up to 4 levels above root)
    const root = parse(resolvedTarget).root;
    let cur = dirname(resolvedTarget);
    for (let depth = 0; depth < 4 && cur && cur !== root; depth += 1) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing to traverse symlinked or non-directory ancestor: ${cur}`);
      }
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  // Always verify leaf via lstatSync (defends Windows where O_NOFOLLOW === 0 as well as POSIX)
  const leafStat = lstatSync(resolvedTarget);
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new Error(`Refusing to read symlink or non-regular file: ${filePath}`);
  }
  return { dev: leafStat.dev, ino: leafStat.ino };
}

function readBoundedFileBytes(filePath: string, maxBytes: number): Buffer {
  const preStat = assertRegularFileNoSymlinkAncestors(filePath);
  const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to read non-regular file: ${filePath}`);
    }
    if (preStat.ino !== 0 && (st.ino !== preStat.ino || st.dev !== preStat.dev)) {
      throw new Error(`Refusing to read file swapped during open: ${filePath}`);
    }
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
  const preStat = assertRegularFileNoSymlinkAncestors(srcPath);
  const srcFd = openSync(srcPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  let destFd: number | undefined;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) {
      throw new Error(`Refusing to copy non-regular file: ${srcPath}`);
    }
    if (preStat.ino !== 0 && (st.ino !== preStat.ino || st.dev !== preStat.dev)) {
      throw new Error(`Refusing to copy file swapped during open: ${srcPath}`);
    }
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
 * Copy a potentially-locked SQLite database (+ optional `-wal` and `-shm` sidecars)
 * to a temp dir with strict regular-file and size caps, perform isolated WAL recovery
 * if `-shm` is absent/stale, run `reader` strictly read-only, and always delete the temp dir.
 */
export function withLockedSqliteCopy<T>(
  dbPath: string,
  reader: (db: Database) => T,
  maxBytes = MAX_BROWSER_DB_BYTES,
): T {
  const dir = mkdtempSync(join(tmpdir(), 'gv-browser-db-'));
  try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  const target = join(dir, 'copy.sqlite');
  try {
    let remaining = Math.max(0, maxBytes);
    // Copy `-wal` and `-shm` as a coupled pair BEFORE the main DB file so a live
    // checkpoint cannot leave `-wal` reset ahead of the copied main DB; abort `-shm`
    // whenever `-wal` is missing or fails to copy.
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
    const db = openCopiedSqliteReadOnlyWithWalRecovery(target);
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
    const safariBm = join(homeDir, 'Library', 'Safari', 'Bookmarks.plist');
    if (existsSync(safariDb) || existsSync(safariBm)) {
      out.push({
        id: 'safari:default',
        browser: 'Safari',
        family: 'safari',
        profile: 'Default',
        ...(existsSync(safariDb) ? { historyDbPath: safariDb } : {}),
        ...(existsSync(safariBm) ? { bookmarksPath: safariBm } : {}),
      });
    }
  }
  return out;
}

const MAX_BOOKMARK_WALK_ENTRIES = 20_000;

function readChromiumBookmarks(
  bookmarksPath: string,
  browser: string,
  limit: number,
  sinceMs = 0,
  maxBytes = MAX_BOOKMARKS_FILE_BYTES,
  extraSecrets?: readonly string[],
): BrowserHistoryEntry[] {
  const entries: BrowserHistoryEntry[] = [];
  try {
    const raw = readBoundedFileBytes(bookmarksPath, maxBytes).toString('utf8');
    const parsed = JSON.parse(raw) as {
      roots?: Record<string, unknown>;
    };
    const walk = (node: unknown, depth: number): void => {
      if (!node || typeof node !== 'object' || entries.length >= MAX_BOOKMARK_WALK_ENTRIES || depth > 32) return;
      const obj = node as Record<string, unknown>;
      if (obj['type'] === 'url' && typeof obj['url'] === 'string') {
        const clean = sanitizeHistoryUrl(obj['url'], extraSecrets);
        if (clean) {
          const lastVisitAt = typeof obj['date_added'] === 'string'
            ? chromeTimestampToUnixMs(Number(obj['date_added']))
            : typeof obj['date_added'] === 'number'
              ? chromeTimestampToUnixMs(obj['date_added'])
              : 0;
          if (!(sinceMs > 0 && (lastVisitAt === 0 || lastVisitAt < sinceMs))) {
            entries.push({
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(typeof obj['name'] === 'string' ? obj['name'] : undefined, clean.domain, extraSecrets),
              visitCount: 1,
              lastVisitAt,
              source: 'bookmark',
              browser,
            });
          }
        }
      }
      if (Array.isArray(obj['children'])) {
        for (const child of obj['children']) walk(child, depth + 1);
      }
    };
    if (parsed.roots) {
      for (const root of Object.values(parsed.roots)) walk(root, 0);
    }
  } catch {
    // ignore unreadable or oversized bookmarks JSON
  }
  return entries.sort((a, b) => b.lastVisitAt - a.lastVisitAt).slice(0, limit);
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (match, entity: string) => XML_ENTITIES[entity] ?? match);
}

function parseXmlPlist(xml: string): unknown {
  const tagRe = /<(\/?)(dict|array|key|string|integer|real|date|true|false)\s*(\/?)>/gi;
  type Frame =
    | { readonly kind: 'dict'; readonly obj: Record<string, unknown>; currentKey: string | null }
    | { readonly kind: 'array'; readonly arr: unknown[] };

  const stack: Frame[] = [];
  let root: unknown = undefined;

  const pushValue = (val: unknown): void => {
    const top = stack[stack.length - 1];
    if (!top) {
      root = val;
      return;
    }
    if (top.kind === 'array') {
      top.arr.push(val);
    } else if (top.currentKey !== null) {
      if (top.currentKey !== '__proto__' && top.currentKey !== 'constructor' && top.currentKey !== 'prototype') {
        top.obj[top.currentKey] = val;
      }
      top.currentKey = null;
    }
  };

  let match: RegExpExecArray | null;
  let lastTag: { readonly name: string; readonly contentStart: number } | null = null;
  while ((match = tagRe.exec(xml)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2]!.toLowerCase();
    const isSelfClose = match[3] === '/';
    if (!isClose) {
      if (isSelfClose) {
        if (name === 'true') pushValue(true);
        else if (name === 'false') pushValue(false);
        else if (name === 'dict') pushValue({});
        else if (name === 'array') pushValue([]);
        else if (name === 'string') pushValue('');
        continue;
      }
      if (name === 'dict') {
        if (stack.length >= 32) break;
        stack.push({ kind: 'dict', obj: {}, currentKey: null });
      } else if (name === 'array') {
        if (stack.length >= 32) break;
        stack.push({ kind: 'array', arr: [] });
      } else {
        lastTag = { name, contentStart: match.index + match[0].length };
      }
    } else {
      if (name === 'dict' || name === 'array') {
        const frame = stack.pop();
        if (frame) {
          pushValue(frame.kind === 'dict' ? frame.obj : frame.arr);
        }
      } else if (lastTag && lastTag.name === name) {
        const rawText = decodeXmlEntities(xml.slice(lastTag.contentStart, match.index));
        lastTag = null;
        if (name === 'key') {
          const top = stack[stack.length - 1];
          if (top && top.kind === 'dict') top.currentKey = rawText;
        } else if (name === 'string' || name === 'date') {
          pushValue(rawText);
        } else if (name === 'integer' || name === 'real') {
          const num = Number(rawText.trim());
          pushValue(Number.isFinite(num) ? num : 0);
        }
      }
    }
  }
  return root;
}

function readUIntBE(buf: Buffer, offset: number, size: number): number {
  let val = 0;
  for (let i = 0; i < size; i += 1) {
    val = val * 256 + (buf[offset + i] ?? 0);
  }
  return val;
}

function parseBplist00(buf: Buffer): unknown {
  if (buf.length < 40 || buf.subarray(0, 8).toString('ascii') !== 'bplist00') return undefined;
  const trailer = buf.length - 32;
  const offsetSize = buf[trailer + 6]!;
  const objectRefSize = buf[trailer + 7]!;
  const numObjects = readUIntBE(buf, trailer + 8, 8);
  const topObject = readUIntBE(buf, trailer + 16, 8);
  const offsetTableOffset = readUIntBE(buf, trailer + 24, 8);
  if (
    offsetSize < 1 || offsetSize > 8
    || objectRefSize < 1 || objectRefSize > 8
    || numObjects <= 0 || numObjects > 200_000
    || topObject >= numObjects
    || offsetTableOffset + numObjects * offsetSize > trailer
  ) {
    return undefined;
  }

  const offsets: number[] = new Array<number>(numObjects);
  for (let i = 0; i < numObjects; i += 1) {
    offsets[i] = readUIntBE(buf, offsetTableOffset + i * offsetSize, offsetSize);
  }

  const MAX_BPLIST_NODES = 200_000;
  const MAX_BPLIST_STRING_BYTES = 32 * 1024 * 1024;
  let visitedNodes = 0;
  let decodedStringBytes = 0;
  const parseObject = (objIdx: number, depth: number): unknown => {
    if (++visitedNodes > MAX_BPLIST_NODES || depth > 32 || objIdx < 0 || objIdx >= numObjects) return undefined;
    const off = offsets[objIdx]!;
    if (off < 8 || off >= offsetTableOffset) return undefined;
    const marker = buf[off]!;
    const kind = marker & 0xf0;
    const info = marker & 0x0f;

    if (kind === 0x00) {
      if (info === 0x08) return false;
      if (info === 0x09) return true;
      return null;
    }
    const readLen = (): { readonly len: number; readonly start: number } => {
      if (info !== 0x0f) return { len: info, start: off + 1 };
      if (off + 1 >= offsetTableOffset) return { len: 0, start: offsetTableOffset };
      const intMarker = buf[off + 1]!;
      if ((intMarker & 0xf0) !== 0x10) return { len: 0, start: offsetTableOffset };
      const intExp = intMarker & 0x0f;
      if (intExp > 3) return { len: 0, start: offsetTableOffset };
      const byteCount = 1 << intExp;
      if (off + 2 + byteCount > offsetTableOffset) return { len: 0, start: offsetTableOffset };
      return { len: readUIntBE(buf, off + 2, byteCount), start: off + 2 + byteCount };
    };
    if (kind === 0x10) {
      if (info > 3) return 0;
      const byteCount = 1 << info;
      if (off + 1 + byteCount > offsetTableOffset) return 0;
      return readUIntBE(buf, off + 1, byteCount);
    }
    if (kind === 0x20) {
      const byteCount = 1 << info;
      if (byteCount === 4 && off + 5 <= offsetTableOffset) return buf.readFloatBE(off + 1);
      if (byteCount === 8 && off + 9 <= offsetTableOffset) return buf.readDoubleBE(off + 1);
      return 0;
    }
    if (kind === 0x30) {
      if (off + 9 <= offsetTableOffset) return buf.readDoubleBE(off + 1);
      return 0;
    }
    if (kind === 0x50) {
      const { len, start } = readLen();
      const end = Math.min(offsetTableOffset, start + len);
      const byteLen = Math.max(0, end - start);
      if (decodedStringBytes + byteLen > MAX_BPLIST_STRING_BYTES) return undefined;
      decodedStringBytes += byteLen;
      return buf.subarray(start, end).toString('ascii');
    }
    if (kind === 0x60) {
      const { len, start } = readLen();
      const end = Math.min(offsetTableOffset, start + len * 2);
      const byteLen = Math.max(0, end - start);
      if (decodedStringBytes + byteLen > MAX_BPLIST_STRING_BYTES) return undefined;
      decodedStringBytes += byteLen;
      const slice = buf.subarray(start, end);
      const evenLen = slice.length & ~1;
      const swapped = Buffer.alloc(evenLen);
      for (let i = 0; i < evenLen; i += 2) {
        swapped[i] = slice[i + 1]!;
        swapped[i + 1] = slice[i]!;
      }
      return swapped.toString('utf16le');
    }
    if (kind === 0xa0) {
      const { len, start } = readLen();
      const maxItems = Math.min(len, Math.max(0, MAX_BPLIST_NODES - visitedNodes));
      const out: unknown[] = [];
      for (let i = 0; i < maxItems; i += 1) {
        if (visitedNodes >= MAX_BPLIST_NODES) break;
        const refOff = start + i * objectRefSize;
        if (refOff + objectRefSize > offsetTableOffset) break;
        out.push(parseObject(readUIntBE(buf, refOff, objectRefSize), depth + 1));
      }
      return out;
    }
    if (kind === 0xd0) {
      const { len, start } = readLen();
      const dict: Record<string, unknown> = {};
      const valsStart = start + len * objectRefSize;
      const maxItems = Math.min(len, Math.max(0, MAX_BPLIST_NODES - visitedNodes));
      for (let i = 0; i < maxItems; i += 1) {
        if (visitedNodes >= MAX_BPLIST_NODES) break;
        const kRefOff = start + i * objectRefSize;
        const vRefOff = valsStart + i * objectRefSize;
        if (kRefOff + objectRefSize > offsetTableOffset || vRefOff + objectRefSize > offsetTableOffset) break;
        const key = parseObject(readUIntBE(buf, kRefOff, objectRefSize), depth + 1);
        if (visitedNodes >= MAX_BPLIST_NODES) break;
        const val = parseObject(readUIntBE(buf, vRefOff, objectRefSize), depth + 1);
        if (typeof key === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
          dict[key] = val;
        }
      }
      return dict;
    }
    return undefined;
  };
  return parseObject(topObject, 0);
}

function readSafariBookmarks(
  bookmarksPath: string,
  browser: string,
  limit: number,
  sinceMs = 0,
  maxBytes = MAX_BOOKMARKS_FILE_BYTES,
  extraSecrets?: readonly string[],
): BrowserHistoryEntry[] {
  const entries: BrowserHistoryEntry[] = [];
  try {
    const raw = readBoundedFileBytes(bookmarksPath, maxBytes);
    const root = raw.length >= 8 && raw.subarray(0, 8).toString('ascii') === 'bplist00'
      ? parseBplist00(raw)
      : parseXmlPlist(raw.toString('utf8'));
    const walk = (node: unknown, depth: number): void => {
      if (!node || typeof node !== 'object' || entries.length >= MAX_BOOKMARK_WALK_ENTRIES || depth > 32) return;
      const obj = node as Record<string, unknown>;
      if (obj['WebBookmarkType'] === 'WebBookmarkTypeLeaf' && typeof obj['URLString'] === 'string') {
        const clean = sanitizeHistoryUrl(obj['URLString'], extraSecrets);
        if (clean) {
          const uriDict = obj['URIDictionary'] && typeof obj['URIDictionary'] === 'object'
            ? (obj['URIDictionary'] as Record<string, unknown>)
            : undefined;
          const rawTitle = typeof uriDict?.['title'] === 'string' && uriDict['title'].trim()
            ? uriDict['title'].trim()
            : clean.domain;
          let added = 0;
          if (typeof obj['WebBookmarkDateAdded'] === 'number') {
            added = safariTimestampToUnixMs(obj['WebBookmarkDateAdded']);
          } else if (typeof obj['WebBookmarkDateAdded'] === 'string') {
            const parsedMs = Date.parse(obj['WebBookmarkDateAdded'].trim());
            if (Number.isFinite(parsedMs) && parsedMs > 0) {
              added = Math.floor(parsedMs);
            }
          }
          if (!(sinceMs > 0 && (added === 0 || added < sinceMs))) {
            entries.push({
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(rawTitle, clean.domain, extraSecrets),
              visitCount: 1,
              lastVisitAt: added,
              source: 'bookmark',
              browser,
            });
          }
        }
      }
      if (Array.isArray(obj['Children'])) {
        for (const child of obj['Children']) walk(child, depth + 1);
      }
    };
    walk(root, 0);
  } catch {
    // ignore unreadable or oversized plist
  }
  return entries.sort((a, b) => b.lastVisitAt - a.lastVisitAt).slice(0, limit);
}

export function readBrowserProfileEntries(
  profile: DiscoveredBrowserProfile,
  opts?: {
    readonly limit?: number | undefined;
    readonly sinceMs?: number | undefined;
    readonly maxFileBytes?: number | undefined;
    readonly extraSecrets?: readonly string[] | undefined;
  },
): BrowserHistoryEntry[] {
  const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 200;
  const limit = Math.max(1, Math.min(2000, Math.floor(rawLimit)));
  const sinceMs = typeof opts?.sinceMs === 'number' && Number.isFinite(opts.sinceMs) && opts.sinceMs > 0
    ? Math.floor(opts.sinceMs)
    : 0;
  const rawMaxBytes = typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
    ? Math.floor(opts.maxFileBytes)
    : undefined;
  const maxDbBytes = rawMaxBytes !== undefined ? Math.min(rawMaxBytes, MAX_BROWSER_DB_BYTES) : MAX_BROWSER_DB_BYTES;
  const maxBookmarksBytes = rawMaxBytes !== undefined ? Math.min(rawMaxBytes, MAX_BOOKMARKS_FILE_BYTES) : MAX_BOOKMARKS_FILE_BYTES;
  const extraSecrets = opts?.extraSecrets;
  const results: BrowserHistoryEntry[] = [];

  if (profile.historyDbPath && existsSync(profile.historyDbPath)) {
    try {
      const dbRows = withLockedSqliteCopy(profile.historyDbPath, (db): BrowserHistoryEntry[] => {
        if (profile.family === 'chromium') {
          const rows = db.query<
            { url: string; title: string | null; visit_count: number; last_visit_time: number },
            [number]
          >('SELECT url, title, visit_count, last_visit_time FROM urls ORDER BY last_visit_time DESC, rowid DESC LIMIT ?').all(limit);
          return rows.flatMap((r) => {
            const ts = chromeTimestampToUnixMs(r.last_visit_time);
            if (sinceMs > 0 && ts < sinceMs) return [];
            const clean = sanitizeHistoryUrl(r.url, extraSecrets);
            if (!clean) return [];
            return [{
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(r.title, clean.domain, extraSecrets),
              visitCount: Math.max(1, r.visit_count || 1),
              lastVisitAt: ts,
              source: 'history' as const,
              browser: profile.browser,
            }];
          });
        }
        if (profile.family === 'firefox') {
          const out: BrowserHistoryEntry[] = [];
          const rows = db.query<
            { url: string; title: string | null; visit_count: number | null; last_visit_date: number | null },
            [number]
          >('SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE hidden = 0 ORDER BY last_visit_date DESC, rowid DESC LIMIT ?').all(limit);
          for (const r of rows) {
            const ts = r.last_visit_date ? Math.floor(r.last_visit_date / 1000) : 0;
            if (sinceMs > 0 && ts < sinceMs) continue;
            const clean = sanitizeHistoryUrl(r.url, extraSecrets);
            if (!clean) continue;
            out.push({
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(r.title, clean.domain, extraSecrets),
              visitCount: Math.max(1, r.visit_count ?? 1),
              lastVisitAt: ts,
              source: 'history',
              browser: profile.browser,
            });
          }
          // Also extract Firefox bookmarks from `moz_bookmarks` when present in places.sqlite
          try {
            const bmRows = db.query<
              { btitle: string | null; url: string | null; ptitle: string | null; date_added: number | null },
              [number]
            >(
              `SELECT b.title AS btitle, p.url AS url, p.title AS ptitle, b.dateAdded AS date_added
               FROM moz_bookmarks b
               JOIN moz_places p ON p.id = b.fk
               WHERE b.type = 1 AND p.url IS NOT NULL
               ORDER BY b.dateAdded DESC, b.rowid DESC
               LIMIT ?`,
            ).all(limit);
            for (const b of bmRows) {
              if (!b.url) continue;
              const ts = b.date_added ? Math.floor(b.date_added / 1000) : 0;
              if (sinceMs > 0 && (ts === 0 || ts < sinceMs)) continue;
              const clean = sanitizeHistoryUrl(b.url, extraSecrets);
              if (!clean) continue;
              out.push({
                url: clean.url,
                domain: clean.domain,
                title: sanitizeHistoryTitle(b.btitle ?? b.ptitle, clean.domain, extraSecrets),
                visitCount: 1,
                lastVisitAt: ts,
                source: 'bookmark',
                browser: profile.browser,
              });
            }
          } catch {
            // Optional moz_bookmarks table absent in minimal DBs
          }
          return out;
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
           ORDER BY visit_time DESC, i.id DESC
           LIMIT ?`,
        ).all(limit);
        return rows.flatMap((r) => {
          const ts = safariTimestampToUnixMs(r.visit_time);
          if (sinceMs > 0 && ts < sinceMs) return [];
          const clean = sanitizeHistoryUrl(r.url, extraSecrets);
          if (!clean) return [];
          return [{
            url: clean.url,
            domain: clean.domain,
            title: sanitizeHistoryTitle(r.title, clean.domain, extraSecrets),
            visitCount: Math.max(1, r.visit_count || 1),
            lastVisitAt: ts,
            source: 'history' as const,
            browser: profile.browser,
          }];
        });
      }, maxDbBytes);
      results.push(...dbRows);
    } catch {
      // Skip corrupted, oversized, symlinked, or schema-incompatible profile DB
    }
  }

  if (profile.bookmarksPath && existsSync(profile.bookmarksPath)) {
    if (profile.family === 'safari') {
      results.push(...readSafariBookmarks(profile.bookmarksPath, profile.browser, limit, sinceMs, maxBookmarksBytes, extraSecrets));
    } else if (profile.family === 'chromium') {
      results.push(...readChromiumBookmarks(profile.bookmarksPath, profile.browser, limit, sinceMs, maxBookmarksBytes, extraSecrets));
    }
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
