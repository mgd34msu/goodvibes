import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';
import {
  AUTONOMY_LEVELS,
  DRIVER_IDS,
  PERMISSION_MODES,
  autonomyLevelToPermissionMode,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
} from '@goodvibes/contracts';
import { isBinaryPlistBytes, parseBinaryPlist } from './bplist.ts';
import {
  DEFAULT_MAX_MANAGED_POLICY_BYTES,
  FORBIDDEN_PLIST_KEYS,
  MAX_PLIST_NESTING_DEPTH,
  ManagedPolicyError,
} from './managed-policy-error.ts';

export { DEFAULT_MAX_MANAGED_POLICY_BYTES, ManagedPolicyError, type ManagedPolicyErrorCode } from './managed-policy-error.ts';

/**
 * Fail-closed OS-native Managed Policy loader & ceiling enforcement.
 *
 * Enterprise IT / MDM administrators deploy a read-only policy file at an admin-owned
 * OS path (never overridden by environment variables in production):
 * - Linux (including WSL2): `/etc/goodvibes/policy.json`
 * - macOS: `/Library/Managed Preferences/com.goodvibes.app.plist` (XML plist or binary `bplist00`) or
 *          `/Library/Application Support/GoodVibes/policy.json`
 *
 * Security invariants:
 * - Absent policy file -> `null` (no managed policy configured).
 * - Present policy file with ANY parse error, unreadable permissions, unsupported binary plist
 *   version, unsupported `schemaVersion`, or unknown top-level/nested key -> throws
 *   `ManagedPolicyError` (fail-closed so older binaries can never silently ignore newer
 *   enterprise restrictions). Under `lockedSettings` an unknown key has no effect, and
 *   `locksWithoutEffect` tells the user.
 * - Zero subprocesses (`Bun.spawn`/`plutil` never invoked); both XML and binary `bplist00`
 *   plists are parsed in pure TypeScript.
 */

export const LINUX_MANAGED_POLICY_PATH = '/etc/goodvibes/policy.json';
export const MACOS_MANAGED_PLIST_PATH = '/Library/Managed Preferences/com.goodvibes.app.plist';
export const MACOS_MANAGED_JSON_PATH = '/Library/Application Support/GoodVibes/policy.json';

export const ManagedPolicyLimitsSchema = z
  .object({
    maxAutonomyLevel: z.enum(AUTONOMY_LEVELS).optional(),
    maxPermissionMode: z.enum(PERMISSION_MODES).optional(),
    allowedDrivers: z.array(z.enum(DRIVER_IDS)).optional(),
    allowedAcpAgents: z.array(z.string().trim().min(1)).optional(),
    allowRemoteAccess: z.boolean().optional(),
    allowLocalBrowser: z.boolean().optional(),
    allowThirdPartyPlugins: z.boolean().optional(),
    requireOsContainment: z.boolean().optional(),
  })
  .strict();

/** What a policy can lock. `plugins.allowlist` is another name for `plugins.allowed`. */
const LOCKS: ReadonlySet<string> = new Set([
  'plugins.allowed', 'plugins.allowlist', 'plugins.catalog.requireSigned', 'plugins.catalog.trustedPublisherFingerprints',
]);

export const ManagedPolicySchema = z
  .object({
    schemaVersion: z.literal(1),
    organization: z.string().trim().min(1),
    supportUrl: z
      .string()
      .url()
      .refine((u) => {
        try {
          const protocol = new URL(u).protocol;
          return protocol === 'https:' || protocol === 'http:';
        } catch {
          return false;
        }
      }, 'supportUrl must use https:// or http://')
      .optional(),
    allowedAcpAgents: z.array(z.string().trim().min(1)).optional(),
    limits: ManagedPolicyLimitsSchema.optional(),
    /** One that GoodVibes can't lock has no effect, and the user is told. */
    lockedSettings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type ManagedPolicyLimits = z.infer<typeof ManagedPolicyLimitsSchema>;
export type ManagedPolicy = z.infer<typeof ManagedPolicySchema>;

export interface LoadManagedPolicyOptions {
  /** Platform override for deterministic cross-platform unit tests (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform | undefined;
  /** Explicit file path override for unit tests (NEVER sourced from env vars in production). */
  readonly policyPath?: string | undefined;
  /** Ordered candidate paths override for unit tests (first existing path wins). */
  readonly candidatePaths?: readonly string[] | undefined;
  /** Maximum file size in bytes (default 256 KiB). */
  readonly maxBytes?: number | undefined;
}

export interface LoadedManagedPolicy {
  readonly policy: ManagedPolicy;
  readonly sourcePath: string;
  readonly format: 'json' | 'plist';
}

export function getManagedPolicyPaths(platform: NodeJS.Platform = process.platform): readonly string[] {
  switch (platform) {
    case 'darwin':
      return [MACOS_MANAGED_PLIST_PATH, MACOS_MANAGED_JSON_PATH];
    case 'linux':
    default:
      return [LINUX_MANAGED_POLICY_PATH];
  }
}

// ---------------------------------------------------------------------------
// Pure TypeScript Strict XML Property List (`plist` 1.0) Parser
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string, sourcePath?: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (_full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const codePoint = Number.parseInt(entity.slice(2), 16);
          if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
            throw new ManagedPolicyError('MALFORMED_PLIST', `Invalid hex XML character reference "&${entity};".`, sourcePath);
          }
          return String.fromCodePoint(codePoint);
        }
        if (entity.startsWith('#')) {
          const codePoint = Number.parseInt(entity.slice(1), 10);
          if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
            throw new ManagedPolicyError('MALFORMED_PLIST', `Invalid numeric XML character reference "&${entity};".`, sourcePath);
          }
          return String.fromCodePoint(codePoint);
        }
        throw new ManagedPolicyError('UNSAFE_XML_ENTITY', `Unsupported XML entity reference "&${entity};".`, sourcePath);
      }
    }
  });
}

class StrictXmlPlistParser {
  private pos = 0;

  constructor(
    private readonly xml: string,
    private readonly sourcePath?: string,
  ) {}

  parse(): unknown {
    if (this.xml.startsWith('bplist')) {
      throw new ManagedPolicyError(
        'UNSUPPORTED_BINARY_PLIST',
        'Binary plist data cannot be parsed as XML; use parseBinaryPlist(bytes) instead.',
        this.sourcePath,
      );
    }
    if (/<!ENTITY\b/i.test(this.xml)) {
      throw new ManagedPolicyError(
        'UNSAFE_XML_ENTITY',
        'XML ENTITY declarations are forbidden in managed policy plists.',
        this.sourcePath,
      );
    }
    // Strip optional UTF-8 BOM
    if (this.xml.charCodeAt(0) === 0xfeff) {
      this.pos = 1;
    }
    this.skipPrologAndNoise();
    const open = this.readTag();
    if (!open || open.kind !== 'open' || open.name !== 'plist') {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Expected root <plist> element.', this.sourcePath);
    }
    this.skipNoise();
    const rootValue = this.parseValue(0);
    this.skipNoise();
    const close = this.readTag();
    if (!close || close.kind !== 'close' || close.name !== 'plist') {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Expected closing </plist> tag after root value.', this.sourcePath);
    }
    this.skipNoise();
    if (this.pos < this.xml.length) {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Unexpected trailing content after </plist>.', this.sourcePath);
    }
    return rootValue;
  }

  private skipWhitespace(): void {
    while (this.pos < this.xml.length) {
      const ch = this.xml.charCodeAt(this.pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  private skipNoise(): void {
    while (this.pos < this.xml.length) {
      this.skipWhitespace();
      if (this.xml.startsWith('<!--', this.pos)) {
        const end = this.xml.indexOf('-->', this.pos + 4);
        if (end < 0) {
          throw new ManagedPolicyError('MALFORMED_PLIST', 'Unterminated XML comment.', this.sourcePath);
        }
        this.pos = end + 3;
        continue;
      }
      break;
    }
  }

  private skipPrologAndNoise(): void {
    while (this.pos < this.xml.length) {
      this.skipNoise();
      if (this.xml.startsWith('<?', this.pos)) {
        const end = this.xml.indexOf('?>', this.pos + 2);
        if (end < 0) {
          throw new ManagedPolicyError('MALFORMED_PLIST', 'Unterminated XML processing instruction.', this.sourcePath);
        }
        this.pos = end + 2;
        continue;
      }
      if (this.xml.startsWith('<!DOCTYPE', this.pos)) {
        // Reject internal DTD subset `[...]` to prevent entity expansion attacks
        const gt = this.xml.indexOf('>', this.pos + 9);
        if (gt < 0) {
          throw new ManagedPolicyError('MALFORMED_PLIST', 'Unterminated <!DOCTYPE> declaration.', this.sourcePath);
        }
        const decl = this.xml.slice(this.pos, gt + 1);
        if (decl.includes('[')) {
          throw new ManagedPolicyError('UNSAFE_XML_ENTITY', 'Internal DTD subsets are forbidden in managed policy plists.', this.sourcePath);
        }
        this.pos = gt + 1;
        continue;
      }
      break;
    }
  }

  private peekIsCloseTag(): boolean {
    this.skipNoise();
    return this.xml.startsWith('</', this.pos);
  }

  private readTag(): { readonly kind: 'open' | 'close' | 'self'; readonly name: string } | null {
    this.skipNoise();
    if (this.pos >= this.xml.length || this.xml[this.pos] !== '<') return null;
    const closeIdx = this.xml.indexOf('>', this.pos + 1);
    if (closeIdx < 0) {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Unterminated XML tag.', this.sourcePath);
    }
    const rawInside = this.xml.slice(this.pos + 1, closeIdx).trim();
    this.pos = closeIdx + 1;
    if (!rawInside) {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Empty XML tag.', this.sourcePath);
    }
    if (rawInside.startsWith('/')) {
      const name = rawInside.slice(1).trim();
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
        throw new ManagedPolicyError('MALFORMED_PLIST', `Invalid closing tag "</${name}>".`, this.sourcePath);
      }
      return { kind: 'close', name };
    }
    const isSelf = rawInside.endsWith('/');
    const body = isSelf ? rawInside.slice(0, -1).trim() : rawInside;
    const spaceIdx = body.search(/[\s]/);
    const name = spaceIdx >= 0 ? body.slice(0, spaceIdx) : body;
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
      throw new ManagedPolicyError('MALFORMED_PLIST', `Invalid opening tag "<${body}>".`, this.sourcePath);
    }
    return { kind: isSelf ? 'self' : 'open', name };
  }

  private readTextUntilCloseTag(expectedTag: string): string {
    const start = this.pos;
    let end = this.xml.indexOf('<', start);
    if (end < 0) {
      throw new ManagedPolicyError('MALFORMED_PLIST', `Missing closing </${expectedTag}> tag.`, this.sourcePath);
    }
    const rawText = this.xml.slice(start, end);
    this.pos = end;
    const close = this.readTag();
    if (!close || close.kind !== 'close' || close.name !== expectedTag) {
      throw new ManagedPolicyError('MALFORMED_PLIST', `Expected closing </${expectedTag}> tag.`, this.sourcePath);
    }
    return decodeXmlEntities(rawText, this.sourcePath);
  }

  private parseValue(depth: number): unknown {
    if (depth > MAX_PLIST_NESTING_DEPTH) {
      throw new ManagedPolicyError('MALFORMED_PLIST', `Plist nesting depth exceeded limit (${MAX_PLIST_NESTING_DEPTH}).`, this.sourcePath);
    }
    const tag = this.readTag();
    if (!tag || tag.kind === 'close') {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Expected plist value element.', this.sourcePath);
    }
    switch (tag.name) {
      case 'true':
        if (tag.kind !== 'self') {
          const text = this.readTextUntilCloseTag('true').trim();
          if (text.length > 0) {
            throw new ManagedPolicyError('MALFORMED_PLIST', '<true> element must be empty.', this.sourcePath);
          }
        }
        return true;
      case 'false':
        if (tag.kind !== 'self') {
          const text = this.readTextUntilCloseTag('false').trim();
          if (text.length > 0) {
            throw new ManagedPolicyError('MALFORMED_PLIST', '<false> element must be empty.', this.sourcePath);
          }
        }
        return false;
      case 'string':
        return tag.kind === 'self' ? '' : this.readTextUntilCloseTag('string');
      case 'date':
        return tag.kind === 'self' ? '' : this.readTextUntilCloseTag('date').trim();
      case 'data':
        return tag.kind === 'self' ? '' : this.readTextUntilCloseTag('data').replace(/\s+/g, '');
      case 'integer': {
        if (tag.kind === 'self') {
          throw new ManagedPolicyError('MALFORMED_PLIST', 'Empty <integer/> element is invalid.', this.sourcePath);
        }
        const raw = this.readTextUntilCloseTag('integer').trim();
        if (!/^-?\d+$/.test(raw)) {
          throw new ManagedPolicyError('MALFORMED_PLIST', `Invalid <integer> value "${raw}".`, this.sourcePath);
        }
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed)) {
          throw new ManagedPolicyError('MALFORMED_PLIST', `Out-of-range <integer> value "${raw}".`, this.sourcePath);
        }
        return parsed;
      }
      case 'real': {
        if (tag.kind === 'self') {
          throw new ManagedPolicyError('MALFORMED_PLIST', 'Empty <real/> element is invalid.', this.sourcePath);
        }
        const raw = this.readTextUntilCloseTag('real').trim();
        const parsed = Number(raw);
        if (!raw || !Number.isFinite(parsed)) {
          throw new ManagedPolicyError('MALFORMED_PLIST', `Invalid <real> value "${raw}".`, this.sourcePath);
        }
        return parsed;
      }
      case 'array': {
        if (tag.kind === 'self') return [];
        const items: unknown[] = [];
        while (true) {
          this.skipNoise();
          if (this.peekIsCloseTag()) {
            const close = this.readTag();
            if (!close || close.kind !== 'close' || close.name !== 'array') {
              throw new ManagedPolicyError('MALFORMED_PLIST', 'Mismatched closing tag inside <array>.', this.sourcePath);
            }
            return items;
          }
          items.push(this.parseValue(depth + 1));
        }
      }
      case 'dict': {
        if (tag.kind === 'self') return {};
        const out: Record<string, unknown> = {};
        const seenKeys = new Set<string>();
        while (true) {
          this.skipNoise();
          if (this.peekIsCloseTag()) {
            const close = this.readTag();
            if (!close || close.kind !== 'close' || close.name !== 'dict') {
              throw new ManagedPolicyError('MALFORMED_PLIST', 'Mismatched closing tag inside <dict>.', this.sourcePath);
            }
            return out;
          }
          const keyTag = this.readTag();
          if (!keyTag || keyTag.kind !== 'open' || keyTag.name !== 'key') {
            throw new ManagedPolicyError('MALFORMED_PLIST', 'Expected <key> element inside <dict>.', this.sourcePath);
          }
          const key = this.readTextUntilCloseTag('key');
          if (FORBIDDEN_PLIST_KEYS.has(key)) {
            throw new ManagedPolicyError('MALFORMED_PLIST', `Forbidden dictionary key "${key}".`, this.sourcePath);
          }
          if (seenKeys.has(key)) {
            throw new ManagedPolicyError('MALFORMED_PLIST', `Duplicate dictionary key "${key}".`, this.sourcePath);
          }
          seenKeys.add(key);
          this.skipNoise();
          if (this.peekIsCloseTag()) {
            throw new ManagedPolicyError('MALFORMED_PLIST', `Missing value for <key>${key}</key>.`, this.sourcePath);
          }
          out[key] = this.parseValue(depth + 1);
        }
      }
      default:
        throw new ManagedPolicyError('MALFORMED_PLIST', `Unsupported plist element "<${tag.name}>".`, this.sourcePath);
    }
  }
}

/** Strictly parse an Apple XML 1.0 property list (`<plist>`) in pure TypeScript. */
export function parseXmlPlist(xml: string, sourcePath?: string): unknown {
  return new StrictXmlPlistParser(xml, sourcePath).parse();
}

// ---------------------------------------------------------------------------
// File Loading & Fail-Closed Validation
// ---------------------------------------------------------------------------

const POSIX_SYSTEM_MANAGED_POLICY_PATHS: ReadonlySet<string> = new Set([
  LINUX_MANAGED_POLICY_PATH,
  MACOS_MANAGED_PLIST_PATH,
  MACOS_MANAGED_JSON_PATH,
]);

function readBoundedPolicyFile(
  filePath: string,
  maxBytes: number,
): { readonly kind: 'missing' } | { readonly kind: 'ok'; readonly buffer: Buffer } {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      throw new ManagedPolicyError('READ_FAILED', 'Managed policy path must not be a symbolic link.', filePath);
    }
    if (!lst.isFile()) {
      throw new ManagedPolicyError('NOT_REGULAR_FILE', 'Managed policy path is not a regular file.', filePath);
    }
    if (lst.size > maxBytes) {
      throw new ManagedPolicyError(
        'FILE_TOO_LARGE',
        `Managed policy file (${lst.size} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        filePath,
      );
    }
  } catch (err) {
    if (err instanceof ManagedPolicyError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'missing' };
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new ManagedPolicyError('READ_FAILED', `Failed to lstat managed policy: ${msg}`, filePath);
  }

  let fd: number;
  try {
    const openFlags =
      fsConstants.O_RDONLY
      | (process.platform !== 'win32' && fsConstants.O_NOFOLLOW !== undefined ? fsConstants.O_NOFOLLOW : 0)
      | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'missing' };
    }
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new ManagedPolicyError('READ_FAILED', 'Managed policy path must not be a symbolic link.', filePath);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new ManagedPolicyError('READ_FAILED', `Failed to open managed policy: ${msg}`, filePath);
  }

  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new ManagedPolicyError('NOT_REGULAR_FILE', 'Managed policy path is not a regular file.', filePath);
    }
    if (process.platform !== 'win32') {
      if ((fst.mode & 0o002) !== 0) {
        throw new ManagedPolicyError('READ_FAILED', 'Managed policy file must not be world-writable.', filePath);
      }
      if (POSIX_SYSTEM_MANAGED_POLICY_PATHS.has(filePath) && fst.uid !== 0) {
        throw new ManagedPolicyError(
          'READ_FAILED',
          `System managed policy file "${filePath}" must be owned by root (uid 0), got uid ${fst.uid}.`,
          filePath,
        );
      }
    }
    if (fst.size > maxBytes) {
      throw new ManagedPolicyError(
        'FILE_TOO_LARGE',
        `Managed policy file (${fst.size} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        filePath,
      );
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = readSync(fd, buf, total, maxBytes + 1 - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) {
      throw new ManagedPolicyError(
        'FILE_TOO_LARGE',
        `Managed policy file exceeds maximum allowed size (${maxBytes} bytes).`,
        filePath,
      );
    }
    return { kind: 'ok', buffer: buf.subarray(0, total) };
  } catch (err) {
    if (err instanceof ManagedPolicyError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ManagedPolicyError('READ_FAILED', `Failed to read managed policy: ${msg}`, filePath);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
}

/** Validate a parsed object against the strict `ManagedPolicySchema` (fails closed on unknown keys). */
export function parseManagedPolicyObject(raw: unknown, sourcePath?: string): ManagedPolicy {
  const parsed = ManagedPolicySchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
        return `${path}: ${issue.message}`;
      })
      .join('; ');
    throw new ManagedPolicyError('SCHEMA_VALIDATION_FAILED', `Invalid managed policy schema (${issues}).`, sourcePath);
  }
  return parsed.data;
}

/**
 * Load and strictly validate the OS-native managed policy, returning both the parsed
 * `ManagedPolicy` and its source metadata (or `null` if no managed policy file exists).
 */
export function loadManagedPolicyWithSource(opts?: LoadManagedPolicyOptions): LoadedManagedPolicy | null {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_MANAGED_POLICY_BYTES;
  const candidates: readonly string[] = opts?.policyPath
    ? [opts.policyPath]
    : (opts?.candidatePaths ?? getManagedPolicyPaths(opts?.platform));

  for (const candidatePath of candidates) {
    const readRes = readBoundedPolicyFile(candidatePath, maxBytes);
    if (readRes.kind === 'missing') continue;

    // Detect binary plist immediately before UTF-8 decoding
    if (isBinaryPlistBytes(readRes.buffer)) {
      const rawObj = parseBinaryPlist(readRes.buffer, candidatePath, maxBytes);
      const policy = parseManagedPolicyObject(rawObj, candidatePath);
      return {
        policy,
        sourcePath: candidatePath,
        format: 'plist',
      };
    }

    const text = readRes.buffer.toString('utf8');
    const trimmed = text.trimStart();
    const isPlist =
      candidatePath.toLowerCase().endsWith('.plist')
      || trimmed.startsWith('<?xml')
      || trimmed.startsWith('<!DOCTYPE plist')
      || trimmed.startsWith('<plist');

    let rawObj: unknown;
    if (isPlist) {
      rawObj = parseXmlPlist(text, candidatePath);
    } else {
      try {
        rawObj = JSON.parse(text) as unknown;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ManagedPolicyError('MALFORMED_JSON', `Failed to parse JSON: ${msg}`, candidatePath);
      }
    }

    const policy = parseManagedPolicyObject(rawObj, candidatePath);
    return {
      policy,
      sourcePath: candidatePath,
      format: isPlist ? 'plist' : 'json',
    };
  }

  return null;
}

/**
 * Load and strictly validate the OS-native managed policy.
 * Returns `null` when no policy file is installed; throws `ManagedPolicyError` on any
 * unreadable, malformed, binary-plist, or unknown-key policy file (fail-closed).
 */
export function loadManagedPolicy(opts?: LoadManagedPolicyOptions): ManagedPolicy | null {
  return loadManagedPolicyWithSource(opts)?.policy ?? null;
}

// ---------------------------------------------------------------------------
// Ceiling Enforcement Helpers (PermissionMode, AutonomyLevel, Drivers)
// ---------------------------------------------------------------------------

/** Restrictiveness ordering for `PermissionMode` (0 = strictest, 4 = least strict). */
export const PERMISSION_MODE_RANK: Readonly<Record<PermissionMode, number>> = Object.freeze({
  plan: 0,
  ask: 1,
  'jev-decides': 2,
  'just-vibes': 3,
  yolo: 4,
});

/** Restrictiveness ordering for `AutonomyLevel` (0 = strictest, 5 = least strict). */
export const AUTONOMY_LEVEL_RANK: Readonly<Record<AutonomyLevel, number>> = Object.freeze({
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  max: 4,
  yolo: 5,
});

function maxAutonomyLevelForPermissionMode(mode: PermissionMode): AutonomyLevel {
  switch (mode) {
    case 'plan':
      return 'off';
    case 'ask':
      return 'low';
    case 'jev-decides':
      return 'high';
    case 'just-vibes':
      return 'max';
    case 'yolo':
      return 'yolo';
    default:
      return 'off';
  }
}

/**
 * Clamp a requested `PermissionMode` to the strictest ceiling imposed by `policy.limits`
 * (honoring BOTH `maxPermissionMode` and `maxAutonomyLevel`).
 * Fails closed to `'plan'` on any unrecognized runtime mode or limit string.
 */
export function applyManagedPolicyToPermissionMode(
  mode: PermissionMode,
  policy: ManagedPolicy | null | undefined,
): PermissionMode {
  if (!Object.hasOwn(PERMISSION_MODE_RANK, mode)) return 'plan';
  const limits = policy?.limits;
  if (!limits) return mode;

  let ceiling: PermissionMode = mode;
  if (limits.maxPermissionMode !== undefined) {
    if (!Object.hasOwn(PERMISSION_MODE_RANK, limits.maxPermissionMode)) return 'plan';
    if (PERMISSION_MODE_RANK[limits.maxPermissionMode] < PERMISSION_MODE_RANK[ceiling]) {
      ceiling = limits.maxPermissionMode;
    }
  }
  if (limits.maxAutonomyLevel !== undefined) {
    if (!Object.hasOwn(AUTONOMY_LEVEL_RANK, limits.maxAutonomyLevel)) return 'plan';
    const fromAutonomy = autonomyLevelToPermissionMode(limits.maxAutonomyLevel);
    if (!Object.hasOwn(PERMISSION_MODE_RANK, fromAutonomy)) return 'plan';
    if (PERMISSION_MODE_RANK[fromAutonomy] < PERMISSION_MODE_RANK[ceiling]) {
      ceiling = fromAutonomy;
    }
  }
  return ceiling;
}

/**
 * Clamp a requested `AutonomyLevel` to the strictest ceiling imposed by `policy.limits`
 * (honoring BOTH `maxAutonomyLevel` and `maxPermissionMode`).
 * Fails closed to `'off'` on any unrecognized runtime level or limit string.
 */
export function applyManagedPolicyToAutonomyLevel(
  level: AutonomyLevel,
  policy: ManagedPolicy | null | undefined,
): AutonomyLevel {
  if (!Object.hasOwn(AUTONOMY_LEVEL_RANK, level)) return 'off';
  const limits = policy?.limits;
  if (!limits) return level;

  let ceiling: AutonomyLevel = level;
  if (limits.maxAutonomyLevel !== undefined) {
    if (!Object.hasOwn(AUTONOMY_LEVEL_RANK, limits.maxAutonomyLevel)) return 'off';
    if (AUTONOMY_LEVEL_RANK[limits.maxAutonomyLevel] < AUTONOMY_LEVEL_RANK[ceiling]) {
      ceiling = limits.maxAutonomyLevel;
    }
  }
  if (limits.maxPermissionMode !== undefined) {
    if (!Object.hasOwn(PERMISSION_MODE_RANK, limits.maxPermissionMode)) return 'off';
    const fromMode = maxAutonomyLevelForPermissionMode(limits.maxPermissionMode);
    if (!Object.hasOwn(AUTONOMY_LEVEL_RANK, fromMode)) return 'off';
    if (AUTONOMY_LEVEL_RANK[fromMode] < AUTONOMY_LEVEL_RANK[ceiling]) {
      ceiling = fromMode;
    }
  }
  return ceiling;
}

/** Why something isn't done where the managed policy rules it out, in the same words everywhere. */
export const notInManagedPolicy = (policy: ManagedPolicy | null | undefined, what: string): string =>
  `The managed policy of this computer${policy ? ` (${policy.organization})` : ''} does not allow ${what}.`;

/** The plugins it allows, each by its ID or as `kind:ID`. Undefined when it names none, so that every plugin is allowed. */
export function pluginsAllowedByManagedPolicy(policy: ManagedPolicy | null | undefined): readonly string[] | undefined {
  const locked = policy?.lockedSettings;
  const allowed = locked?.['plugins.allowed'] === undefined ? locked?.['plugins.allowlist'] : locked['plugins.allowed'];
  if (allowed === undefined) return undefined;
  // What is no list names none that is allowed.
  return Array.isArray(allowed) ? allowed.flatMap((id: unknown) => (typeof id === 'string' && id.trim() ? [id.trim()] : [])) : [];
}

/** For the user: which locks of the policy do nothing, and why. Undefined when all of them count. */
export function locksWithoutEffect(policy: ManagedPolicy): string | undefined {
  const locked = policy.lockedSettings ?? {};
  const names = new Intl.ListFormat('en');
  const unknown = Object.keys(locked).filter((name) => !LOCKS.has(name));
  const requireSigned = locked['plugins.catalog.requireSigned'];
  const reasons = [
    ...(unknown.length > 0 ? [`GoodVibes can't lock ${names.format(unknown)}, only ${names.format([...LOCKS])}`] : []),
    ...(requireSigned !== undefined && typeof requireSigned !== 'boolean' ? ['plugins.catalog.requireSigned is neither true nor false'] : []),
  ];
  if (reasons.length === 0) return undefined;
  return `Not everything under lockedSettings in the managed policy of this computer (${policy.organization}) has an effect: ${reasons.join('. ')}.`;
}

/** Check whether `driverId` is permitted by `policy.limits.allowedDrivers` (returns `true` if unrestricted). */
export function isDriverAllowedByManagedPolicy(
  driverId: DriverId,
  policy: ManagedPolicy | null | undefined,
): boolean {
  const allowed = policy?.limits?.allowedDrivers;
  if (!allowed) return true;
  return allowed.includes(driverId);
}

/**
 * Check whether an ACP agent ID is permitted by `policy.allowedAcpAgents` and/or
 * `policy.limits.allowedAcpAgents` (intersects both when both are set; returns `true`
 * if neither restricts ACP agents; fails closed on empty agent ID).
 */
export function isAcpAgentAllowed(
  policy: ManagedPolicy | null | undefined,
  agentId: string,
): boolean {
  const normalized = agentId.trim().toLowerCase();
  if (!normalized) return false;
  const topAllowed = policy?.allowedAcpAgents;
  const limitAllowed = policy?.limits?.allowedAcpAgents;
  if (topAllowed !== undefined && !topAllowed.some((entry) => entry.trim().toLowerCase() === normalized)) {
    return false;
  }
  if (limitAllowed !== undefined && !limitAllowed.some((entry) => entry.trim().toLowerCase() === normalized)) {
    return false;
  }
  return true;
}
