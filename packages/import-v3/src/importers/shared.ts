import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MOD_MEMORIES_DDL } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';

export const RESERVED_VERSION_DIR_RE = /^(?:v\d+|next)$/i;
export const V4_DATA_DIR_MARKER_FILES = new Set([
  'goodvibes.db',
  'daemon.lock',
  'v4-meta.json',
  'owner.writer.sqlite',
  'owner.json',
  'decisions.db',
]);

export const MAX_IMPORT_JSON_OR_MD_BYTES = 8 * 1024 * 1024;
export const MAX_IMPORT_JSONL_BYTES = 32 * 1024 * 1024;
export const MAX_IMPORT_SQLITE_BYTES = 128 * 1024 * 1024;
export const MAX_IMPORT_SQLITE_ROWS = 50_000;
export const MAX_IMPORT_SQLITE_EXTRACTED_BYTES = 64 * 1024 * 1024;
export const MAX_IMPORT_JSON_ARRAY_ITEMS = 10_000;
export const MAX_IMPORT_JSONL_LINES = 50_000;
export const MAX_IMPORT_DIR_ENTRIES = 5_000;

const SENSITIVE_HOME_DIR_NAMES = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.gpg',
  '.kube',
  '.docker',
  '.config',
  '.local',
  '.cache',
  '.pki',
  '.netrc',
  '.git',
  '.github',
  '.npm',
  '.cargo',
  '.rustup',
  '.pyenv',
  '.rbenv',
  '.nvm',
  '.mozilla',
  '.chrome',
  '.chromium',
  '.1password',
  '.password-store',
  '.azure',
  '.gcloud',
  '.terraform.d',
  'desktop',
  'documents',
  'downloads',
  'library',
  'pictures',
  'movies',
  'music',
]);

const SENSITIVE_QUERY_PARAM_RE = /(?:token|api[_-]?key|key|secret|password|passwd|passphrase|auth|access[_-]?token|session|sig|signature)/i;
const DISCORD_WEBHOOK_URL_RE = /(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/|\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/|(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s"'`?#]+/gi;
const SLACK_WEBHOOK_URL_RE = /(https?:\/\/hooks\.slack\.com\/services\/|\/\/hooks\.slack\.com\/services\/|hooks\.slack\.com\/services\/)[^\s"'`?#]+/gi;

export interface ImportContext {
  readonly sourceDir: string;
  readonly sourceDirReal: string;
  readonly sink: EventSink;
  readonly activeV4Variants: readonly string[];
  readonly warnings: string[];
  readonly addWarning: (msg: string) => void;
  readonly safeFile: (fullPath: string) => boolean;
  readonly safeDir: (fullPath: string) => boolean;
  readonly readSafeText: (fullPath: string, maxBytes?: number) => string;
  readonly resolveSrc: (...parts: string[]) => string;
  readonly existingByPath: Map<string, string>;
  readonly existingById: Map<string, string>;
  readonly importedProjectIds: Map<string, string>;
  readonly seenSessions: Set<string>;
}

export function collectActiveV4DataDirs(explicitActiveDataDir?: string): readonly string[] {
  const dirs = new Set<string>();
  if (explicitActiveDataDir !== undefined && explicitActiveDataDir.trim().length > 0) {
    dirs.add(explicitActiveDataDir.trim());
  }
  const envHome = process.env['GOODVIBES_HOME'];
  if (typeof envHome === 'string' && envHome.trim().length > 0) {
    dirs.add(envHome.trim());
  }
  return [...dirs];
}

export function safeErrorSummary(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactLocalText(raw).slice(0, 300);
}

export function isPathEqualOrInside(basePath: string, candidatePath: string): boolean {
  const normBase = basePath.length > 1 ? basePath.replace(/\/+$/, '') : basePath;
  const normCand = candidatePath.length > 1 ? candidatePath.replace(/\/+$/, '') : candidatePath;
  if (normBase === normCand) return true;
  const rel = relative(normBase, normCand);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

export function resolvePathVariants(rawPath: string): readonly string[] {
  const resolved = resolve(rawPath);
  const normResolved = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
  const out = new Set<string>([normResolved]);
  try {
    const real = realpathSync(normResolved);
    out.add(real.length > 1 ? real.replace(/\/+$/, '') : real);
  } catch {
    // If leaf does not exist yet, canonicalize the nearest existing ancestor so symlinked
    // prefixes (e.g. /var -> /private/var) still match canonical root paths.
    let probe = dirname(normResolved);
    const tail: string[] = [basename(normResolved)];
    while (probe !== dirname(probe)) {
      try {
        const realProbe = realpathSync(probe);
        const combined = join(realProbe, ...tail.reverse());
        out.add(combined.length > 1 ? combined.replace(/\/+$/, '') : combined);
        break;
      } catch {
        tail.push(basename(probe));
        probe = dirname(probe);
      }
    }
  }
  return [...out];
}

export function isSensitiveHomeSubpath(candidatePath: string): boolean {
  const homeResolved = resolve(homedir());
  const homes = new Set<string>([homeResolved]);
  try { homes.add(realpathSync(homeResolved)); } catch { /* ignore */ }
  for (const h of homes) {
    const rel = relative(h, candidatePath);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
      continue;
    }
    const firstSeg = rel.split(/[\\/]+/).filter(Boolean)[0]?.toLowerCase();
    if (firstSeg && SENSITIVE_HOME_DIR_NAMES.has(firstSeg)) {
      return true;
    }
  }
  return false;
}

export function isInsideGoodVibesVersionedDir(candidatePath: string): { readonly inside: boolean; readonly isExactV3: boolean } {
  const segments = candidatePath.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.toLowerCase() === '.goodvibes' && i + 1 < segments.length) {
      const nextSeg = segments[i + 1]!;
      if (RESERVED_VERSION_DIR_RE.test(nextSeg)) {
        const isExactV3 = nextSeg.toLowerCase() === 'v3' && i + 2 === segments.length;
        return { inside: true, isExactV3 };
      }
    }
  }
  // Also check any path inside `<home>/.goodvibes/<vN|next>` even if accessed through a different root name
  const defaultGv = resolve(homedir(), '.goodvibes');
  const gvRoots = new Set<string>([defaultGv]);
  try { gvRoots.add(realpathSync(defaultGv)); } catch { /* ignore */ }
  for (const gvRoot of gvRoots) {
    if (isPathEqualOrInside(gvRoot, candidatePath) && candidatePath !== gvRoot) {
      const rel = relative(gvRoot, candidatePath);
      const firstSeg = rel.split(/[\\/]+/).filter(Boolean)[0] ?? '';
      if (RESERVED_VERSION_DIR_RE.test(firstSeg)) {
        const isExactV3 = firstSeg.toLowerCase() === 'v3' && rel.split(/[\\/]+/).filter(Boolean).length === 1;
        return { inside: true, isExactV3 };
      }
    }
  }
  return { inside: false, isExactV3: false };
}

/**
 * Validate a project/workspace/watcher root imported from v3 metadata or permission rules.
 * Rejects relative paths, NUL bytes, system roots/prefixes, GoodVibes product homes (`~/.goodvibes*`),
 * top-level `$HOME` / `tmpdir()`, sensitive home dotfiles (`~/.ssh`, `~/.aws`, `~/.gnupg`, etc.),
 * and any path equal to, inside, or containing the v3 `sourceDir` (both lexically and through symlinks).
 */
export function validateImportedWorkspaceRoot(
  rawPath: string,
  sourceDir: string,
  sourceDirReal: string,
  label: string,
  activeV4Variants: readonly string[] = [],
): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error(`${label} must be an absolute path without NUL bytes`);
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw new Error(`Refused traversal segment ".." in ${label}`);
  }
  const safePath = assertSafeWorkspaceDir(trimmed, label);
  const absNorm = resolve(trimmed).replace(/\/+$/, '') || '/';
  const safeNorm = safePath.length > 1 ? safePath.replace(/\/+$/, '') : safePath;
  const homeResolved = resolve(homedir());
  let homeReal = homeResolved;
  try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
  const tmpResolved = resolve(tmpdir());
  let tmpReal = tmpResolved;
  try { tmpReal = realpathSync(tmpResolved); } catch { /* ignore */ }
  const srcResolved = resolve(sourceDir);
  const srcRealNorm = sourceDirReal.length > 1 ? sourceDirReal.replace(/\/+$/, '') : sourceDirReal;
  const envGvHome = process.env['GOODVIBES_HOME']?.trim();
  const gvHomeVariants = new Set<string>(activeV4Variants);
  if (envGvHome) {
    for (const v of resolvePathVariants(envGvHome)) {
      gvHomeVariants.add(v);
    }
  }

  for (const candidate of [absNorm, safeNorm]) {
    if (
      candidate === homeResolved
      || candidate === homeReal
      || candidate === tmpResolved
      || candidate === tmpReal
    ) {
      throw new Error(`Refused top-level directory "${candidate}" as ${label}`);
    }
    if (isSensitiveHomeSubpath(candidate)) {
      throw new Error(`Refused sensitive user directory "${candidate}" as ${label}`);
    }
    if (isInsideGoodVibesVersionedDir(candidate).inside) {
      throw new Error(`Refused GoodVibes versioned state directory "${candidate}" as ${label}`);
    }
    for (const activeCand of gvHomeVariants) {
      if (isPathEqualOrInside(activeCand, candidate) || isPathEqualOrInside(candidate, activeCand)) {
        throw new Error(`Refused GoodVibes active data directory "${candidate}" as ${label}`);
      }
    }
    if (
      isPathEqualOrInside(srcResolved, candidate)
      || isPathEqualOrInside(srcRealNorm, candidate)
      || isPathEqualOrInside(candidate, srcResolved)
      || isPathEqualOrInside(candidate, srcRealNorm)
    ) {
      throw new Error(`Refused v3 state directory "${candidate}" as ${label}`);
    }
  }
  return safeNorm;
}

export function deterministicId(prefix: string, seed: string): string {
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 12);
  return `v3_${prefix}_${hash}`;
}

function isContainedPathNoSymlinks(sourceRoot: string, sourceRootReal: string, targetPath: string): boolean {
  const rel = relative(sourceRoot, targetPath);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = sourceRoot;
  for (const part of parts) {
    cur = join(cur, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
  }
  try {
    const realTarget = realpathSync(targetPath);
    const realRel = relative(sourceRootReal, realTarget);
    return Boolean(realRel) && realRel !== '..' && !realRel.startsWith('../') && !realRel.startsWith('..\\') && !isAbsolute(realRel);
  } catch {
    return false;
  }
}

export function isSafeContainedFile(sourceRoot: string, sourceRootReal: string, filePath: string): boolean {
  if (!isContainedPathNoSymlinks(sourceRoot, sourceRootReal, filePath)) return false;
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isSafeContainedDir(sourceRoot: string, sourceRootReal: string, dirPath: string): boolean {
  if (!isContainedPathNoSymlinks(sourceRoot, sourceRootReal, dirPath)) return false;
  try {
    return lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function readContainedFileBytesNoFollow(
  sourceRoot: string,
  sourceRootReal: string,
  filePath: string,
  maxBytes: number,
): Buffer {
  if (!isSafeContainedFile(sourceRoot, sourceRootReal, filePath)) {
    throw new Error(`Refused unreadable or uncontained file "${basename(filePath)}"`);
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (err) {
    throw new Error(`Refused unreadable or symlinked file "${basename(filePath)}": ${safeErrorSummary(err)}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refused non-regular file "${basename(filePath)}"`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File "${basename(filePath)}" exceeds import size limit (${st.size} > ${maxBytes} bytes)`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, maxBytes));
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const n = readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File "${basename(filePath)}" exceeds import size limit (${total} > ${maxBytes} bytes)`);
      }
      chunks.push(n === chunkSize ? buf : buf.subarray(0, n));
    }
    return Buffer.concat(chunks, total);
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

export function copyContainedFileNoFollow(
  sourceRoot: string,
  sourceRootReal: string,
  srcPath: string,
  dstPath: string,
  maxBytes: number,
): number {
  if (!isSafeContainedFile(sourceRoot, sourceRootReal, srcPath)) {
    throw new Error(`Refused unreadable or uncontained file "${basename(srcPath)}"`);
  }
  const readFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const writeFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  let srcFd: number;
  try {
    srcFd = openSync(srcPath, readFlags);
  } catch (err) {
    throw new Error(`Refused unreadable or symlinked file "${basename(srcPath)}": ${safeErrorSummary(err)}`);
  }
  let dstFd: number | undefined;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) {
      throw new Error(`Refused non-regular file "${basename(srcPath)}"`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File "${basename(srcPath)}" exceeds import size limit (${st.size} > ${maxBytes} bytes)`);
    }
    dstFd = openSync(dstPath, writeFlags, 0o600);
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(srcFd, buf, 0, buf.byteLength, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File "${basename(srcPath)}" exceeds import size limit (${total} > ${maxBytes} bytes)`);
      }
      let offset = 0;
      while (offset < n) {
        offset += writeSync(dstFd, buf, offset, n - offset);
      }
    }
    return total;
  } finally {
    if (dstFd !== undefined) {
      try { closeSync(dstFd); } catch { /* ignore */ }
    }
    try { closeSync(srcFd); } catch { /* ignore */ }
  }
}

export function readBoundedContainedTextFile(
  sourceRoot: string,
  sourceRootReal: string,
  filePath: string,
  maxBytes: number,
): string {
  return readContainedFileBytesNoFollow(sourceRoot, sourceRootReal, filePath, maxBytes).toString('utf8');
}

export function readJsonRecordSafe(sourceRoot: string, sourceRootReal: string, path: string): Record<string, unknown> | null {
  if (!isSafeContainedFile(sourceRoot, sourceRootReal, path)) return null;
  try {
    const raw = readBoundedContainedTextFile(sourceRoot, sourceRootReal, path, MAX_IMPORT_JSON_OR_MD_BYTES);
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractArrayFromJson(parsed: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as unknown[];
    }
  }
  return [];
}

export function extractBoundedArrayFromJson(
  parsed: unknown,
  keys: readonly string[],
  rel: string,
  addWarning: (msg: string) => void,
): unknown[] {
  const list = extractArrayFromJson(parsed, keys);
  if (list.length > MAX_IMPORT_JSON_ARRAY_ITEMS) {
    addWarning(`Truncated ${rel} JSON array import at ${MAX_IMPORT_JSON_ARRAY_ITEMS} entries`);
    return list.slice(0, MAX_IMPORT_JSON_ARRAY_ITEMS);
  }
  return list;
}

export function maskInlineBotTokens(text: string): string {
  return text
    .replace(/(\/bot|\bbot)\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}/gi, '$1[REDACTED_BOT_TOKEN]')
    .replace(/(?<![A-Za-z0-9])\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/gi, '[REDACTED_BOT_TOKEN]');
}

export function scrubWebhookAndBotUrls(text: string): string {
  return maskInlineBotTokens(
    text
      .replace(DISCORD_WEBHOOK_URL_RE, '$1[REDACTED_WEBHOOK]')
      .replace(SLACK_WEBHOOK_URL_RE, '$1[REDACTED_WEBHOOK]'),
  );
}

export function sanitizeHttpUrl(
  rawUrl: string,
  isRestrictedHostFn?: (host: string) => boolean,
  blockPrivateHosts = false,
): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    if (blockPrivateHosts && isRestrictedHostFn?.(parsed.hostname)) {
      return null;
    }
    const rawOriginPath = `${parsed.origin}${parsed.pathname}`
      .replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s?#]+/gi, '$1[REDACTED_WEBHOOK]');
    const base = redactLocalText(maskInlineBotTokens(rawOriginPath));
    const queryParts: string[] = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        queryParts.push(`${encodeURIComponent(k)}=[REDACTED]`);
      } else {
        queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(redactLocalText(maskInlineBotTokens(v)))}`);
      }
    }
    const query = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
    const hash = parsed.hash ? `#${redactLocalText(maskInlineBotTokens(parsed.hash.slice(1)))}` : '';
    return `${base}${query}${hash}`;
  } catch {
    return null;
  }
}

export function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'item';
}

export function parseMarkdownFrontmatter(raw: string): { readonly meta: Record<string, string>; readonly body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (key && val) meta[key] = val;
  }
  return { meta, body: match[2]!.trim() };
}

export function ensureMemoryTable(sink: EventSink): void {
  sink.db.exec(MOD_MEMORIES_DDL);
}
