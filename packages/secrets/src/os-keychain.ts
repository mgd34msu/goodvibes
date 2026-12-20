import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readTextFileNoFollowSync } from './fs-nofollow.ts';

export const DEFAULT_MACOS_KEYCHAIN_SERVICE = 'goodvibes.v4.vault';
export const DEFAULT_MACOS_KEYCHAIN_ACCOUNT = 'master-key';
export const DEFAULT_LINUX_KEYCHAIN_APPLICATION = 'goodvibes';
export const DEFAULT_LINUX_KEYCHAIN_KIND = 'vault-master-key';
export const DEFAULT_DPAPI_ENTROPY = 'goodvibes.v4.vault:master-key';
export const DEFAULT_DPAPI_BLOB_FILENAME = 'secrets.key.dpapi';

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const SAFE_KEYCHAIN_IDENTIFIER_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/;
const MASTER_KEY_FINGERPRINT_PREFIX = 'goodvibes.master-key.fingerprint.v1:';
const VAULT_KEYCHAIN_SLOT_PREFIX = 'goodvibes.vault.keychain-slot.v1:';

export type OsKeychainErrorCode = 'unavailable' | 'locked' | 'corrupt' | 'error';

export class OsKeychainError extends Error {
  readonly code: OsKeychainErrorCode;
  readonly backend: string;

  constructor(code: OsKeychainErrorCode, backend: string, message: string) {
    super(message);
    this.name = 'OsKeychainError';
    this.code = code;
    this.backend = backend;
  }
}

export interface KeychainCommandOptions {
  readonly stdin?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface KeychainCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Synchronous process-execution port injected into OS keychain backends.
 * Keeps `@goodvibes/secrets` free of direct `Bun.spawn` / `child_process` calls.
 */
export type KeychainCommandRunner = (
  argv: readonly string[],
  options?: KeychainCommandOptions,
) => KeychainCommandResult;

/**
 * Asynchronous process-execution port (e.g. wired to `@goodvibes/sandbox`'s `spawnContainedProcess`).
 */
export type AsyncKeychainCommandRunner = (
  argv: readonly string[],
  options?: KeychainCommandOptions,
) => Promise<KeychainCommandResult>;

export interface OsKeychainBackend {
  readonly name: string;
  /** Returns true when this backend is usable in the current environment. */
  isAvailable(): boolean;
  /** Retrieve the 32-byte master key from the OS keychain, or null if not yet stored. */
  getMasterKey(): Buffer | null;
  /** Persist the 32-byte master key in the OS keychain. */
  setMasterKey(key: Buffer): void;
  /** Delete the master key from the OS keychain. Returns true when an entry was deleted. */
  deleteMasterKey(): boolean;
}

export interface AsyncOsKeychainBackend {
  readonly name: string;
  isAvailable(): Promise<boolean> | boolean;
  getMasterKey(): Promise<Buffer | null>;
  setMasterKey(key: Buffer): Promise<void>;
  deleteMasterKey(): Promise<boolean>;
}

export function zeroBuffer(buf: Buffer | null | undefined): void {
  if (buf && buf.byteLength > 0) {
    buf.fill(0);
  }
}

/**
 * Domain-separated non-secret commitment of a 32-byte master key (first 16 hex chars of SHA-256).
 * Safe to write to `secrets.key.meta` on disk to detect key swaps or mismatches without leaking key material.
 */
export function computeMasterKeyFingerprint(key: Buffer): string {
  if (key.length !== 32) {
    throw new Error(`Expected 32-byte master key for fingerprint, got ${key.length} bytes`);
  }
  return createHash('sha256')
    .update(MASTER_KEY_FINGERPRINT_PREFIX, 'utf8')
    .update(key)
    .digest('hex')
    .slice(0, 16);
}

function stripVaultTrailingSeparators(p: string): string {
  if (p.length <= 1) return p;
  if (/^[a-zA-Z]:[\\/]+$/.test(p)) return `${p.slice(0, 2)}/`;
  return p.replace(/[\\/]+$/, '');
}

function canonicalizeVaultPathRaw(rawPath: string, isWindowsStyle: boolean): string {
  const trimmed = rawPath.trim();
  if (isWindowsStyle && /^[a-zA-Z]:(?:[\\/]|$)/.test(trimmed)) {
    return stripVaultTrailingSeparators(trimmed).replace(/\\/g, '/');
  }
  const abs = resolve(trimmed);
  try {
    const real = realpathSync(abs);
    return stripVaultTrailingSeparators(real);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return stripVaultTrailingSeparators(abs);
    const realParent = canonicalizeVaultPathRaw(parent, false);
    const joined = resolve(realParent, basename(abs));
    return stripVaultTrailingSeparators(joined);
  }
}

function canonicalizeVaultPath(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  const isWin = platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(rawPath.trim());
  const raw = canonicalizeVaultPathRaw(rawPath, isWin);
  const normalized = isWin ? raw.replace(/\\/g, '/') : raw;
  return platform === 'win32' || platform === 'darwin' || isWin
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Derive the legacy case-sensitive slot identifier (pre-case-normalization) so existing
 * macOS vaults whose paths contain uppercase characters remain readable on migration.
 */
export function deriveLegacyCaseSensitiveVaultKeychainSlotId(dataDir: string): string {
  const canonical = canonicalizeVaultPathRaw(dataDir, false);
  return createHash('sha256')
    .update(VAULT_KEYCHAIN_SLOT_PREFIX, 'utf8')
    .update(canonical, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * Derive a deterministic 16-hex-char per-vault OS keychain slot identifier from `dataDir`,
 * ensuring multiple vaults on the same machine never collide in macOS Keychain or Linux Secret Service,
 * while normalizing trailing separators and path case on case-insensitive platforms (`win32`/`darwin`).
 */
export function deriveVaultKeychainSlotId(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  const canonical = canonicalizeVaultPath(dataDir, platform);
  return createHash('sha256')
    .update(VAULT_KEYCHAIN_SLOT_PREFIX, 'utf8')
    .update(canonical, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * Returns true when `dataDir` resolves to the primary `~/.goodvibes/v4` vault directory,
 * which is permitted a read-only fallback lookup against the pre-scoping legacy OS keychain slot.
 */
export function isDefaultV4VaultDataDir(
  dataDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rawHome = env['HOME']?.trim() || env['USERPROFILE']?.trim() || homedir();
  if (!rawHome) return false;
  const defaultV4Dir = join(rawHome, '.goodvibes', 'v4');
  return canonicalizeVaultPath(dataDir, platform) === canonicalizeVaultPath(defaultV4Dir, platform);
}

function assertValidMasterKey(key: Buffer, backendName: string): void {
  if (key.length !== 32) {
    throw new OsKeychainError('corrupt', backendName, `Expected 32-byte master key, got ${key.length} bytes`);
  }
}

function parseMasterKeyHex(raw: string, backendName: string): Buffer {
  const hex = raw.trim();
  if (!HEX_64_RE.test(hex)) {
    throw new OsKeychainError('corrupt', backendName, 'OS keychain returned malformed master key (expected 64 hex characters)');
  }
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== 32) {
    zeroBuffer(buf);
    throw new OsKeychainError('corrupt', backendName, 'OS keychain returned malformed master key (expected 32 bytes)');
  }
  return buf;
}

function assertSafeIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SAFE_KEYCHAIN_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`Invalid keychain ${label}: "${trimmed.slice(0, 32)}"`);
  }
  return trimmed;
}

function writeAllSync(fd: number, buf: Uint8Array): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error(`Short write to fd ${fd}: wrote ${offset}/${buf.byteLength} bytes`);
    }
    offset += written;
  }
}

function syncDirectoryBestEffort(dirPath: string): void {
  try {
    const fd = openSync(dirPath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems do not support fsync on directory descriptors.
  }
}

function writePrivateFileAtomic(filePath: string, data: Uint8Array): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    const fd = openSync(tmpPath, 'wx', 0o600);
    try {
      writeAllSync(fd, data);
      try { fchmodSync(fd, 0o600); } catch { /* ignore */ }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
    syncDirectoryBestEffort(dir);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Overwrite an existing regular file's byte range with zeros, fsync, and unlink it.
 * Never follows symlinks: if `filePath` is a symlink, only the symlink itself is unlinked
 * without opening or modifying its target.
 * Returns true if the file or symlink existed and was removed.
 */
export function secureWipeAndUnlinkFile(filePath: string): boolean {
  let isSymlink = false;
  let expectedSize = 0;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      isSymlink = true;
    } else if (!st.isFile()) {
      return false;
    } else {
      expectedSize = st.size;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  if (!isSymlink && expectedSize > 0) {
    try {
      const openFlags = fsConstants.O_RDWR | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
      const fd = openSync(filePath, openFlags);
      try {
        const fst = fstatSync(fd);
        if (fst.isFile() && fst.size > 0) {
          const zeros = Buffer.alloc(Math.min(fst.size, 64 * 1024));
          let remaining = fst.size;
          let offset = 0;
          while (remaining > 0) {
            const chunkLen = Math.min(remaining, zeros.byteLength);
            const written = writeSync(fd, zeros, 0, chunkLen, offset);
            if (written <= 0) break;
            offset += written;
            remaining -= written;
          }
          fsyncSync(fd);
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // Best-effort overwrite before unlink even on read-only/unusual filesystems or ELOOP symlink race.
    }
  }
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  syncDirectoryBestEffort(dirname(filePath));
  return true;
}

/**
 * Returns true when running in CI, an isolated test sandbox, or a headless Linux session
 * without a D-Bus Secret Service session bus.
 */
export function isHeadlessOrIsolatedEnv(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const isolated = env['GOODVIBES_TEST_ISOLATED']?.trim();
  if (isolated === '1' || isolated?.toLowerCase() === 'true') return true;
  const ci = env['CI']?.trim().toLowerCase();
  if (ci === '1' || ci === 'true') return true;
  if (platform === 'linux') {
    const dbus = env['DBUS_SESSION_BUS_ADDRESS']?.trim();
    if (!dbus) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// macOS Keychain (`security`)
// ---------------------------------------------------------------------------

export interface MacOsKeychainOptions {
  readonly runner: KeychainCommandRunner;
  readonly service?: string | undefined;
  readonly account?: string | undefined;
  /** Optional read-only legacy slot checked ONLY when the primary scoped slot is absent. Never written or deleted. */
  readonly fallbackService?: string | undefined;
  readonly fallbackAccount?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

export interface AsyncMacOsKeychainOptions {
  readonly runner: AsyncKeychainCommandRunner;
  readonly service?: string | undefined;
  readonly account?: string | undefined;
  /** Optional read-only legacy slot checked ONLY when the primary scoped slot is absent. Never written or deleted. */
  readonly fallbackService?: string | undefined;
  readonly fallbackAccount?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

function isMacOsLockedOrDenied(res: KeychainCommandResult): boolean {
  const lower = res.stderr.toLowerCase();
  return (
    res.exitCode === 36
    || lower.includes('user interaction is not allowed')
    || lower.includes('errsecinteractionnotallowed')
    || lower.includes('keychain is locked')
    || lower.includes('authfailed')
    || lower.includes('passphrase is required')
  );
}

function classifyMacOsKeychainFailure(res: KeychainCommandResult, backendName: string, action: string): OsKeychainError {
  const stderr = res.stderr.trim();
  const lower = stderr.toLowerCase();
  if (isMacOsLockedOrDenied(res)) {
    return new OsKeychainError('locked', backendName, `macOS Keychain is locked or requires user unlock during ${action}: ${stderr}`);
  }
  if (
    res.exitCode === 127
    || lower.includes('enoent')
    || lower.includes('command not found')
    || lower.includes('no such file')
  ) {
    return new OsKeychainError('unavailable', backendName, `macOS security CLI unavailable during ${action}: ${stderr}`);
  }
  return new OsKeychainError('error', backendName, `macOS Keychain ${action} failed (exit ${res.exitCode}): ${stderr || 'unknown error'}`);
}

function isMacOsItemNotFound(res: KeychainCommandResult): boolean {
  // Never misclassify locked/auth/error states (e.g. exit 36 `SecKeychainSearchCopyNext: User interaction is not allowed`)
  // as "item not found" — Apple's `security` CLI prefixes ALL search errors with `SecKeychainSearchCopyNext:`.
  if (isMacOsLockedOrDenied(res)) return false;
  if (res.exitCode === 44) return true;
  const lower = res.stderr.toLowerCase();
  return (
    lower.includes('the specified item could not be found')
    || lower.includes('could not be found in the keychain')
    || lower.includes('errsecitemnotfound')
  );
}

function buildMacOsAddCommandStdin(service: string, account: string, keyHex: string): string {
  // Passed via `security -i` stdin so the master key is NEVER exposed in `ps` / argv.
  return `add-generic-password -U -s ${service} -a ${account} -w ${keyHex}\n`;
}

function validateMacOsAddResult(res: KeychainCommandResult, backendName: string): void {
  const stderr = res.stderr.trim();
  const hasSecError =
    isMacOsLockedOrDenied(res)
    || /security:\s*SecKeychain/i.test(stderr)
    || /^security:\s+/im.test(stderr)
    || /error:\s*0x/i.test(stderr);
  if (res.exitCode !== 0 || hasSecError) {
    throw classifyMacOsKeychainFailure(res, backendName, 'add-generic-password');
  }
}

export class MacOsKeychainBackend implements OsKeychainBackend {
  readonly name = 'macos-keychain';
  private readonly runner: KeychainCommandRunner;
  private readonly service: string;
  private readonly account: string;
  private readonly fallbackService: string | undefined;
  private readonly fallbackAccount: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly ignoreHeadlessCheck: boolean;

  constructor(options: MacOsKeychainOptions) {
    this.runner = options.runner;
    this.service = assertSafeIdentifier(options.service ?? DEFAULT_MACOS_KEYCHAIN_SERVICE, 'service');
    this.account = assertSafeIdentifier(options.account ?? DEFAULT_MACOS_KEYCHAIN_ACCOUNT, 'account');
    this.fallbackService = options.fallbackService !== undefined
      ? assertSafeIdentifier(options.fallbackService, 'fallbackService')
      : undefined;
    this.fallbackAccount = options.fallbackAccount !== undefined
      ? assertSafeIdentifier(options.fallbackAccount, 'fallbackAccount')
      : undefined;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.ignoreHeadlessCheck = options.ignoreHeadlessCheck ?? false;
  }

  isAvailable(): boolean {
    if (this.platform !== 'darwin') return false;
    if (!this.ignoreHeadlessCheck && isHeadlessOrIsolatedEnv(this.platform, this.env)) return false;
    return true;
  }

  private lookupSlot(service: string, account: string): Buffer | null {
    const res = this.runner(
      ['security', 'find-generic-password', '-s', service, '-a', account, '-w'],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) {
      if (!res.stdout.trim()) return null;
      return parseMasterKeyHex(res.stdout, this.name);
    }
    if (isMacOsItemNotFound(res)) return null;
    throw classifyMacOsKeychainFailure(res, this.name, 'find-generic-password');
  }

  getMasterKey(): Buffer | null {
    const primary = this.lookupSlot(this.service, this.account);
    if (primary !== null) return primary;
    if (
      this.fallbackService !== undefined
      && this.fallbackAccount !== undefined
      && (this.fallbackService !== this.service || this.fallbackAccount !== this.account)
    ) {
      return this.lookupSlot(this.fallbackService, this.fallbackAccount);
    }
    return null;
  }

  setMasterKey(key: Buffer): void {
    assertValidMasterKey(key, this.name);
    const stdin = buildMacOsAddCommandStdin(this.service, this.account, key.toString('hex'));
    const res = this.runner(['security', '-i'], { stdin, env: this.env, timeoutMs: 10_000 });
    validateMacOsAddResult(res, this.name);
  }

  deleteMasterKey(): boolean {
    const res = this.runner(
      ['security', 'delete-generic-password', '-s', this.service, '-a', this.account],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) return true;
    if (isMacOsItemNotFound(res)) return false;
    throw classifyMacOsKeychainFailure(res, this.name, 'delete-generic-password');
  }
}

export class AsyncMacOsKeychainBackend implements AsyncOsKeychainBackend {
  readonly name = 'macos-keychain';
  private readonly runner: AsyncKeychainCommandRunner;
  private readonly service: string;
  private readonly account: string;
  private readonly fallbackService: string | undefined;
  private readonly fallbackAccount: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly ignoreHeadlessCheck: boolean;

  constructor(options: AsyncMacOsKeychainOptions) {
    this.runner = options.runner;
    this.service = assertSafeIdentifier(options.service ?? DEFAULT_MACOS_KEYCHAIN_SERVICE, 'service');
    this.account = assertSafeIdentifier(options.account ?? DEFAULT_MACOS_KEYCHAIN_ACCOUNT, 'account');
    this.fallbackService = options.fallbackService !== undefined
      ? assertSafeIdentifier(options.fallbackService, 'fallbackService')
      : undefined;
    this.fallbackAccount = options.fallbackAccount !== undefined
      ? assertSafeIdentifier(options.fallbackAccount, 'fallbackAccount')
      : undefined;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.ignoreHeadlessCheck = options.ignoreHeadlessCheck ?? false;
  }

  isAvailable(): boolean {
    if (this.platform !== 'darwin') return false;
    if (!this.ignoreHeadlessCheck && isHeadlessOrIsolatedEnv(this.platform, this.env)) return false;
    return true;
  }

  private async lookupSlot(service: string, account: string): Promise<Buffer | null> {
    const res = await this.runner(
      ['security', 'find-generic-password', '-s', service, '-a', account, '-w'],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) {
      if (!res.stdout.trim()) return null;
      return parseMasterKeyHex(res.stdout, this.name);
    }
    if (isMacOsItemNotFound(res)) return null;
    throw classifyMacOsKeychainFailure(res, this.name, 'find-generic-password');
  }

  async getMasterKey(): Promise<Buffer | null> {
    const primary = await this.lookupSlot(this.service, this.account);
    if (primary !== null) return primary;
    if (
      this.fallbackService !== undefined
      && this.fallbackAccount !== undefined
      && (this.fallbackService !== this.service || this.fallbackAccount !== this.account)
    ) {
      return this.lookupSlot(this.fallbackService, this.fallbackAccount);
    }
    return null;
  }

  async setMasterKey(key: Buffer): Promise<void> {
    assertValidMasterKey(key, this.name);
    const stdin = buildMacOsAddCommandStdin(this.service, this.account, key.toString('hex'));
    const res = await this.runner(['security', '-i'], { stdin, env: this.env, timeoutMs: 10_000 });
    validateMacOsAddResult(res, this.name);
  }

  async deleteMasterKey(): Promise<boolean> {
    const res = await this.runner(
      ['security', 'delete-generic-password', '-s', this.service, '-a', this.account],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) return true;
    if (isMacOsItemNotFound(res)) return false;
    throw classifyMacOsKeychainFailure(res, this.name, 'delete-generic-password');
  }
}

// ---------------------------------------------------------------------------
// Linux Secret Service (`secret-tool` / libsecret)
// ---------------------------------------------------------------------------

export interface LinuxSecretServiceOptions {
  readonly runner: KeychainCommandRunner;
  readonly application?: string | undefined;
  readonly kind?: string | undefined;
  /** Optional read-only legacy slot checked ONLY when the primary scoped slot is absent. Never written or deleted. */
  readonly fallbackApplication?: string | undefined;
  readonly fallbackKind?: string | undefined;
  readonly label?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

export interface AsyncLinuxSecretServiceOptions {
  readonly runner: AsyncKeychainCommandRunner;
  readonly application?: string | undefined;
  readonly kind?: string | undefined;
  /** Optional read-only legacy slot checked ONLY when the primary scoped slot is absent. Never written or deleted. */
  readonly fallbackApplication?: string | undefined;
  readonly fallbackKind?: string | undefined;
  readonly label?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

function classifyLinuxSecretServiceFailure(res: KeychainCommandResult, backendName: string, action: string): OsKeychainError {
  const stderr = res.stderr.trim();
  const lower = stderr.toLowerCase();
  if (
    lower.includes('locked')
    || lower.includes('failed to unlock')
    || lower.includes('prompt dismissed')
    || lower.includes('cannot unlock')
  ) {
    return new OsKeychainError('locked', backendName, `Linux Secret Service keyring is locked during ${action}: ${stderr}`);
  }
  if (
    res.exitCode === 127
    || lower.includes('enoent')
    || lower.includes('cannot autolaunch d-bus')
    || lower.includes('org.freedesktop.secrets')
    || lower.includes('cannot connect to')
    || lower.includes('no such interface')
    || lower.includes('failed to connect to socket')
    || lower.includes('not found')
  ) {
    return new OsKeychainError('unavailable', backendName, `Linux Secret Service unavailable during ${action}: ${stderr}`);
  }
  return new OsKeychainError('error', backendName, `Linux Secret Service ${action} failed (exit ${res.exitCode}): ${stderr || 'unknown error'}`);
}

export class LinuxSecretServiceBackend implements OsKeychainBackend {
  readonly name = 'linux-secret-service';
  private readonly runner: KeychainCommandRunner;
  private readonly application: string;
  private readonly kind: string;
  private readonly fallbackApplication: string | undefined;
  private readonly fallbackKind: string | undefined;
  private readonly label: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly ignoreHeadlessCheck: boolean;

  constructor(options: LinuxSecretServiceOptions) {
    this.runner = options.runner;
    this.application = assertSafeIdentifier(options.application ?? DEFAULT_LINUX_KEYCHAIN_APPLICATION, 'application');
    this.kind = assertSafeIdentifier(options.kind ?? DEFAULT_LINUX_KEYCHAIN_KIND, 'kind');
    this.fallbackApplication = options.fallbackApplication !== undefined
      ? assertSafeIdentifier(options.fallbackApplication, 'fallbackApplication')
      : undefined;
    this.fallbackKind = options.fallbackKind !== undefined
      ? assertSafeIdentifier(options.fallbackKind, 'fallbackKind')
      : undefined;
    this.label = options.label?.trim() || 'GoodVibes v4 Vault Master Key';
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.ignoreHeadlessCheck = options.ignoreHeadlessCheck ?? false;
  }

  isAvailable(): boolean {
    if (this.platform !== 'linux') return false;
    if (!this.ignoreHeadlessCheck && isHeadlessOrIsolatedEnv(this.platform, this.env)) return false;
    return true;
  }

  private lookupSlot(application: string, kind: string): Buffer | null {
    const res = this.runner(
      ['secret-tool', 'lookup', '--', 'application', application, 'kind', kind],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) {
      if (!res.stdout.trim()) return null;
      return parseMasterKeyHex(res.stdout, this.name);
    }
    // `secret-tool lookup` exits 1 with empty stderr when the item does not exist.
    if (res.exitCode === 1 && !res.stderr.trim()) {
      return null;
    }
    throw classifyLinuxSecretServiceFailure(res, this.name, 'lookup');
  }

  getMasterKey(): Buffer | null {
    const primary = this.lookupSlot(this.application, this.kind);
    if (primary !== null) return primary;
    if (
      this.fallbackApplication !== undefined
      && this.fallbackKind !== undefined
      && (this.fallbackApplication !== this.application || this.fallbackKind !== this.kind)
    ) {
      return this.lookupSlot(this.fallbackApplication, this.fallbackKind);
    }
    return null;
  }

  setMasterKey(key: Buffer): void {
    assertValidMasterKey(key, this.name);
    const res = this.runner(
      ['secret-tool', 'store', `--label=${this.label}`, '--', 'application', this.application, 'kind', this.kind],
      { stdin: `${key.toString('hex')}\n`, env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0) {
      throw classifyLinuxSecretServiceFailure(res, this.name, 'store');
    }
  }

  deleteMasterKey(): boolean {
    const res = this.runner(
      ['secret-tool', 'clear', '--', 'application', this.application, 'kind', this.kind],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) return true;
    if (res.exitCode === 1 && !res.stderr.trim()) return false;
    throw classifyLinuxSecretServiceFailure(res, this.name, 'clear');
  }
}

export class AsyncLinuxSecretServiceBackend implements AsyncOsKeychainBackend {
  readonly name = 'linux-secret-service';
  private readonly runner: AsyncKeychainCommandRunner;
  private readonly application: string;
  private readonly kind: string;
  private readonly fallbackApplication: string | undefined;
  private readonly fallbackKind: string | undefined;
  private readonly label: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly ignoreHeadlessCheck: boolean;

  constructor(options: AsyncLinuxSecretServiceOptions) {
    this.runner = options.runner;
    this.application = assertSafeIdentifier(options.application ?? DEFAULT_LINUX_KEYCHAIN_APPLICATION, 'application');
    this.kind = assertSafeIdentifier(options.kind ?? DEFAULT_LINUX_KEYCHAIN_KIND, 'kind');
    this.fallbackApplication = options.fallbackApplication !== undefined
      ? assertSafeIdentifier(options.fallbackApplication, 'fallbackApplication')
      : undefined;
    this.fallbackKind = options.fallbackKind !== undefined
      ? assertSafeIdentifier(options.fallbackKind, 'fallbackKind')
      : undefined;
    this.label = options.label?.trim() || 'GoodVibes v4 Vault Master Key';
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.ignoreHeadlessCheck = options.ignoreHeadlessCheck ?? false;
  }

  isAvailable(): boolean {
    if (this.platform !== 'linux') return false;
    if (!this.ignoreHeadlessCheck && isHeadlessOrIsolatedEnv(this.platform, this.env)) return false;
    return true;
  }

  private async lookupSlot(application: string, kind: string): Promise<Buffer | null> {
    const res = await this.runner(
      ['secret-tool', 'lookup', '--', 'application', application, 'kind', kind],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) {
      if (!res.stdout.trim()) return null;
      return parseMasterKeyHex(res.stdout, this.name);
    }
    if (res.exitCode === 1 && !res.stderr.trim()) {
      return null;
    }
    throw classifyLinuxSecretServiceFailure(res, this.name, 'lookup');
  }

  async getMasterKey(): Promise<Buffer | null> {
    const primary = await this.lookupSlot(this.application, this.kind);
    if (primary !== null) return primary;
    if (
      this.fallbackApplication !== undefined
      && this.fallbackKind !== undefined
      && (this.fallbackApplication !== this.application || this.fallbackKind !== this.kind)
    ) {
      return this.lookupSlot(this.fallbackApplication, this.fallbackKind);
    }
    return null;
  }

  async setMasterKey(key: Buffer): Promise<void> {
    assertValidMasterKey(key, this.name);
    const res = await this.runner(
      ['secret-tool', 'store', `--label=${this.label}`, '--', 'application', this.application, 'kind', this.kind],
      { stdin: `${key.toString('hex')}\n`, env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0) {
      throw classifyLinuxSecretServiceFailure(res, this.name, 'store');
    }
  }

  async deleteMasterKey(): Promise<boolean> {
    const res = await this.runner(
      ['secret-tool', 'clear', '--', 'application', this.application, 'kind', this.kind],
      { env: this.env, timeoutMs: 10_000 },
    );
    if (res.exitCode === 0) return true;
    if (res.exitCode === 1 && !res.stderr.trim()) return false;
    throw classifyLinuxSecretServiceFailure(res, this.name, 'clear');
  }
}

// ---------------------------------------------------------------------------
// Windows DPAPI (PowerShell `ProtectedData::Protect`/`Unprotect` - CurrentUser)
// ---------------------------------------------------------------------------

export interface WindowsDpapiKeychainOptions {
  readonly runner: KeychainCommandRunner;
  readonly dataDir: string;
  readonly blobPath?: string | undefined;
  readonly entropy?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

export interface AsyncWindowsDpapiKeychainOptions {
  readonly runner: AsyncKeychainCommandRunner;
  readonly dataDir: string;
  readonly blobPath?: string | undefined;
  readonly entropy?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

function buildDpapiProtectScript(entropyBase64: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$raw = [Console]::In.ReadToEnd().Trim()',
    '$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)',
    `$entropy = [Convert]::FromBase64String('${entropyBase64}')`,
    '$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Array]::Clear($bytes, 0, $bytes.Length)',
    '[Console]::Out.Write([Convert]::ToBase64String($protected))',
  ].join('; ');
}

function buildDpapiUnprotectScript(entropyBase64: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$blob = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    `$entropy = [Convert]::FromBase64String('${entropyBase64}')`,
    '$unprotected = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '$text = [System.Text.Encoding]::UTF8.GetString($unprotected)',
    '[Array]::Clear($unprotected, 0, $unprotected.Length)',
    '[Console]::Out.Write($text)',
  ].join('; ');
}

function classifyDpapiFailure(res: KeychainCommandResult, backendName: string, action: string): OsKeychainError {
  const stderr = res.stderr.trim();
  const lower = stderr.toLowerCase();
  if (res.exitCode === 127 || lower.includes('enoent') || lower.includes('not recognized')) {
    return new OsKeychainError('unavailable', backendName, `Windows PowerShell DPAPI unavailable during ${action}: ${stderr}`);
  }
  if (lower.includes('cryptographicexception') || lower.includes('key not valid for use in specified state')) {
    return new OsKeychainError('locked', backendName, `Windows DPAPI ${action} rejected for current user context: ${stderr}`);
  }
  return new OsKeychainError('error', backendName, `Windows DPAPI ${action} failed (exit ${res.exitCode}): ${stderr || 'unknown error'}`);
}

export class WindowsDpapiKeychainBackend implements OsKeychainBackend {
  readonly name = 'windows-dpapi';
  private readonly runner: KeychainCommandRunner;
  private readonly blobPath: string;
  private readonly entropyBase64: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly ignoreHeadlessCheck: boolean;

  constructor(options: WindowsDpapiKeychainOptions) {
    this.runner = options.runner;
    this.blobPath = options.blobPath ?? join(options.dataDir, DEFAULT_DPAPI_BLOB_FILENAME);
    this.entropyBase64 = Buffer.from(options.entropy ?? DEFAULT_DPAPI_ENTROPY, 'utf8').toString('base64');
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.ignoreHeadlessCheck = options.ignoreHeadlessCheck ?? false;
  }

  isAvailable(): boolean {
    if (this.platform !== 'win32') return false;
    if (!this.ignoreHeadlessCheck && isHeadlessOrIsolatedEnv(this.platform, this.env)) return false;
    return true;
  }

  getMasterKey(): Buffer | null {
    if (!existsSync(this.blobPath)) return null;
    let blobBase64: string;
    try {
      blobBase64 = readTextFileNoFollowSync(this.blobPath, { maxBytes: 1_048_576 }).trim();
    } catch (err) {
      throw new OsKeychainError(
        'error',
        this.name,
        `Refused to read DPAPI master key blob: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!blobBase64) {
      throw new OsKeychainError('corrupt', this.name, 'DPAPI master key blob file is empty');
    }
    const res = this.runner(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildDpapiUnprotectScript(this.entropyBase64)],
      { stdin: blobBase64, env: this.env, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw classifyDpapiFailure(res, this.name, 'Unprotect');
    }
    return parseMasterKeyHex(res.stdout, this.name);
  }

  setMasterKey(key: Buffer): void {
    assertValidMasterKey(key, this.name);
    const res = this.runner(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildDpapiProtectScript(this.entropyBase64)],
      { stdin: key.toString('hex'), env: this.env, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw classifyDpapiFailure(res, this.name, 'Protect');
    }
    const protectedBase64 = res.stdout.trim();
    if (!protectedBase64) {
      throw new OsKeychainError('error', this.name, 'Windows DPAPI Protect returned an empty blob');
    }
    writePrivateFileAtomic(this.blobPath, Buffer.from(protectedBase64, 'utf8'));
  }

  deleteMasterKey(): boolean {
    return secureWipeAndUnlinkFile(this.blobPath);
  }
}

export class AsyncWindowsDpapiKeychainBackend implements AsyncOsKeychainBackend {
  readonly name = 'windows-dpapi';
  private readonly runner: AsyncKeychainCommandRunner;
  private readonly blobPath: string;
  private readonly entropyBase64: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly ignoreHeadlessCheck: boolean;

  constructor(options: AsyncWindowsDpapiKeychainOptions) {
    this.runner = options.runner;
    this.blobPath = options.blobPath ?? join(options.dataDir, DEFAULT_DPAPI_BLOB_FILENAME);
    this.entropyBase64 = Buffer.from(options.entropy ?? DEFAULT_DPAPI_ENTROPY, 'utf8').toString('base64');
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.ignoreHeadlessCheck = options.ignoreHeadlessCheck ?? false;
  }

  isAvailable(): boolean {
    if (this.platform !== 'win32') return false;
    if (!this.ignoreHeadlessCheck && isHeadlessOrIsolatedEnv(this.platform, this.env)) return false;
    return true;
  }

  async getMasterKey(): Promise<Buffer | null> {
    if (!existsSync(this.blobPath)) return null;
    let blobBase64: string;
    try {
      blobBase64 = readTextFileNoFollowSync(this.blobPath, { maxBytes: 1_048_576 }).trim();
    } catch (err) {
      throw new OsKeychainError(
        'error',
        this.name,
        `Refused to read DPAPI master key blob: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!blobBase64) {
      throw new OsKeychainError('corrupt', this.name, 'DPAPI master key blob file is empty');
    }
    const res = await this.runner(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildDpapiUnprotectScript(this.entropyBase64)],
      { stdin: blobBase64, env: this.env, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw classifyDpapiFailure(res, this.name, 'Unprotect');
    }
    return parseMasterKeyHex(res.stdout, this.name);
  }

  async setMasterKey(key: Buffer): Promise<void> {
    assertValidMasterKey(key, this.name);
    const res = await this.runner(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildDpapiProtectScript(this.entropyBase64)],
      { stdin: key.toString('hex'), env: this.env, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw classifyDpapiFailure(res, this.name, 'Protect');
    }
    const protectedBase64 = res.stdout.trim();
    if (!protectedBase64) {
      throw new OsKeychainError('error', this.name, 'Windows DPAPI Protect returned an empty blob');
    }
    writePrivateFileAtomic(this.blobPath, Buffer.from(protectedBase64, 'utf8'));
  }

  async deleteMasterKey(): Promise<boolean> {
    return secureWipeAndUnlinkFile(this.blobPath);
  }
}

// ---------------------------------------------------------------------------
// Deterministic In-Memory Keychain Backends (for unit tests)
// ---------------------------------------------------------------------------

export interface MemoryKeychainOptions {
  readonly name?: string | undefined;
  readonly available?: boolean | undefined;
  readonly locked?: boolean | undefined;
  readonly failOnSet?: boolean | undefined;
  readonly corruptReadback?: boolean | undefined;
  readonly initialKeyHex?: string | undefined;
}

export class MemoryKeychainBackend implements OsKeychainBackend {
  readonly name: string;
  private available: boolean;
  private locked: boolean;
  private failOnSet: boolean;
  private corruptReadback: boolean;
  private storedHex: string | null;
  private getCalls = 0;
  private setCalls = 0;
  private deleteCalls = 0;

  constructor(options?: MemoryKeychainOptions) {
    this.name = options?.name ?? 'memory-keychain';
    this.available = options?.available ?? true;
    this.locked = options?.locked ?? false;
    this.failOnSet = options?.failOnSet ?? false;
    this.corruptReadback = options?.corruptReadback ?? false;
    this.storedHex = options?.initialKeyHex ?? null;
  }

  isAvailable(): boolean {
    return this.available;
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
  }

  setFailOnSet(fail: boolean): void {
    this.failOnSet = fail;
  }

  setCorruptReadback(corrupt: boolean): void {
    this.corruptReadback = corrupt;
  }

  hasKey(): boolean {
    return this.storedHex !== null;
  }

  getRawHex(): string | null {
    return this.storedHex;
  }

  setRawHex(hex: string | null): void {
    this.storedHex = hex;
  }

  clear(): void {
    this.storedHex = null;
  }

  getStats(): { readonly gets: number; readonly sets: number; readonly deletes: number } {
    return { gets: this.getCalls, sets: this.setCalls, deletes: this.deleteCalls };
  }

  getMasterKey(): Buffer | null {
    this.getCalls += 1;
    if (!this.available) {
      throw new OsKeychainError('unavailable', this.name, 'Memory keychain is unavailable');
    }
    if (this.locked) {
      throw new OsKeychainError('locked', this.name, 'Memory keychain is locked');
    }
    if (this.storedHex === null) return null;
    const buf = parseMasterKeyHex(this.storedHex, this.name);
    if (this.corruptReadback) {
      buf[0] = (buf[0]! ^ 0xff) & 0xff;
    }
    return buf;
  }

  setMasterKey(key: Buffer): void {
    this.setCalls += 1;
    assertValidMasterKey(key, this.name);
    if (!this.available) {
      throw new OsKeychainError('unavailable', this.name, 'Memory keychain is unavailable');
    }
    if (this.locked) {
      throw new OsKeychainError('locked', this.name, 'Memory keychain is locked');
    }
    if (this.failOnSet) {
      throw new OsKeychainError('error', this.name, 'Simulated keychain write failure');
    }
    this.storedHex = key.toString('hex');
  }

  deleteMasterKey(): boolean {
    this.deleteCalls += 1;
    if (!this.available) {
      throw new OsKeychainError('unavailable', this.name, 'Memory keychain is unavailable');
    }
    if (this.locked) {
      throw new OsKeychainError('locked', this.name, 'Memory keychain is locked');
    }
    const existed = this.storedHex !== null;
    this.storedHex = null;
    return existed;
  }
}

export class MemoryAsyncKeychainBackend implements AsyncOsKeychainBackend {
  readonly name: string;
  readonly inner: MemoryKeychainBackend;

  constructor(options?: MemoryKeychainOptions) {
    this.inner = new MemoryKeychainBackend(options);
    this.name = this.inner.name;
  }

  async isAvailable(): Promise<boolean> {
    return this.inner.isAvailable();
  }

  async getMasterKey(): Promise<Buffer | null> {
    return this.inner.getMasterKey();
  }

  async setMasterKey(key: Buffer): Promise<void> {
    this.inner.setMasterKey(key);
  }

  async deleteMasterKey(): Promise<boolean> {
    return this.inner.deleteMasterKey();
  }
}

// ---------------------------------------------------------------------------
// Platform Factories
// ---------------------------------------------------------------------------

export interface CreatePlatformOsKeychainOptions {
  readonly dataDir: string;
  readonly runner?: KeychainCommandRunner | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly service?: string | undefined;
  readonly account?: string | undefined;
  readonly application?: string | undefined;
  readonly kind?: string | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

export function createPlatformOsKeychainBackend(
  options: CreatePlatformOsKeychainOptions,
): OsKeychainBackend | null {
  if (!options.runner) return null;
  const platform = options.platform ?? process.platform;
  const slotId = deriveVaultKeychainSlotId(options.dataDir, platform);
  const legacyCaseSlotId = deriveLegacyCaseSensitiveVaultKeychainSlotId(options.dataDir);
  const allowLegacyFallback = isDefaultV4VaultDataDir(options.dataDir, options.env, platform);
  if (platform === 'darwin') {
    const hasCustomSlot = options.service !== undefined || options.account !== undefined;
    const fallbackAccount = !hasCustomSlot
      ? allowLegacyFallback
        ? DEFAULT_MACOS_KEYCHAIN_ACCOUNT
        : legacyCaseSlotId !== slotId
          ? `${DEFAULT_MACOS_KEYCHAIN_ACCOUNT}:${legacyCaseSlotId}`
          : undefined
      : undefined;
    return new MacOsKeychainBackend({
      runner: options.runner,
      platform,
      service: options.service ?? DEFAULT_MACOS_KEYCHAIN_SERVICE,
      account: options.account ?? `${DEFAULT_MACOS_KEYCHAIN_ACCOUNT}:${slotId}`,
      ...(fallbackAccount !== undefined
        ? {
            fallbackService: DEFAULT_MACOS_KEYCHAIN_SERVICE,
            fallbackAccount,
          }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.ignoreHeadlessCheck !== undefined ? { ignoreHeadlessCheck: options.ignoreHeadlessCheck } : {}),
    });
  }
  if (platform === 'linux') {
    const hasCustomSlot = options.application !== undefined || options.kind !== undefined;
    return new LinuxSecretServiceBackend({
      runner: options.runner,
      platform,
      application: options.application ?? DEFAULT_LINUX_KEYCHAIN_APPLICATION,
      kind: options.kind ?? `${DEFAULT_LINUX_KEYCHAIN_KIND}:${slotId}`,
      label: `GoodVibes v4 Vault Master Key (${slotId})`,
      ...(!hasCustomSlot && allowLegacyFallback
        ? {
            fallbackApplication: DEFAULT_LINUX_KEYCHAIN_APPLICATION,
            fallbackKind: DEFAULT_LINUX_KEYCHAIN_KIND,
          }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.ignoreHeadlessCheck !== undefined ? { ignoreHeadlessCheck: options.ignoreHeadlessCheck } : {}),
    });
  }
  if (platform === 'win32') {
    return new WindowsDpapiKeychainBackend({
      runner: options.runner,
      dataDir: options.dataDir,
      platform,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.ignoreHeadlessCheck !== undefined ? { ignoreHeadlessCheck: options.ignoreHeadlessCheck } : {}),
    });
  }
  return null;
}

export interface CreatePlatformAsyncOsKeychainOptions {
  readonly dataDir: string;
  readonly runner?: AsyncKeychainCommandRunner | KeychainCommandRunner | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly service?: string | undefined;
  readonly account?: string | undefined;
  readonly application?: string | undefined;
  readonly kind?: string | undefined;
  readonly ignoreHeadlessCheck?: boolean | undefined;
}

export function createPlatformAsyncOsKeychainBackend(
  options: CreatePlatformAsyncOsKeychainOptions,
): AsyncOsKeychainBackend | null {
  if (!options.runner) return null;
  const rawRunner = options.runner;
  const asyncRunner: AsyncKeychainCommandRunner = async (argv, opts) => await rawRunner(argv, opts);
  const platform = options.platform ?? process.platform;
  const slotId = deriveVaultKeychainSlotId(options.dataDir, platform);
  const legacyCaseSlotId = deriveLegacyCaseSensitiveVaultKeychainSlotId(options.dataDir);
  const allowLegacyFallback = isDefaultV4VaultDataDir(options.dataDir, options.env, platform);
  if (platform === 'darwin') {
    const hasCustomSlot = options.service !== undefined || options.account !== undefined;
    const fallbackAccount = !hasCustomSlot
      ? allowLegacyFallback
        ? DEFAULT_MACOS_KEYCHAIN_ACCOUNT
        : legacyCaseSlotId !== slotId
          ? `${DEFAULT_MACOS_KEYCHAIN_ACCOUNT}:${legacyCaseSlotId}`
          : undefined
      : undefined;
    return new AsyncMacOsKeychainBackend({
      runner: asyncRunner,
      platform,
      service: options.service ?? DEFAULT_MACOS_KEYCHAIN_SERVICE,
      account: options.account ?? `${DEFAULT_MACOS_KEYCHAIN_ACCOUNT}:${slotId}`,
      ...(fallbackAccount !== undefined
        ? {
            fallbackService: DEFAULT_MACOS_KEYCHAIN_SERVICE,
            fallbackAccount,
          }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.ignoreHeadlessCheck !== undefined ? { ignoreHeadlessCheck: options.ignoreHeadlessCheck } : {}),
    });
  }
  if (platform === 'linux') {
    const hasCustomSlot = options.application !== undefined || options.kind !== undefined;
    return new AsyncLinuxSecretServiceBackend({
      runner: asyncRunner,
      platform,
      application: options.application ?? DEFAULT_LINUX_KEYCHAIN_APPLICATION,
      kind: options.kind ?? `${DEFAULT_LINUX_KEYCHAIN_KIND}:${slotId}`,
      label: `GoodVibes v4 Vault Master Key (${slotId})`,
      ...(!hasCustomSlot && allowLegacyFallback
        ? {
            fallbackApplication: DEFAULT_LINUX_KEYCHAIN_APPLICATION,
            fallbackKind: DEFAULT_LINUX_KEYCHAIN_KIND,
          }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.ignoreHeadlessCheck !== undefined ? { ignoreHeadlessCheck: options.ignoreHeadlessCheck } : {}),
    });
  }
  if (platform === 'win32') {
    return new AsyncWindowsDpapiKeychainBackend({
      runner: asyncRunner,
      dataDir: options.dataDir,
      platform,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.ignoreHeadlessCheck !== undefined ? { ignoreHeadlessCheck: options.ignoreHeadlessCheck } : {}),
    });
  }
  return null;
}
