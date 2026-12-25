import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  acquireHomeSingleWriterLock,
  CORE_MIGRATIONS,
  getSchemaVersion,
  HomeLockBusyError,
  HomeLockUnavailableError,
  type HeldHomeLock,
} from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import {
  createContainedKeychainRunner,
  isCloudMetadataHost,
  type ContainedKeychainCommandRunner,
} from '@goodvibes/sandbox';
import { emitUsageError, resolveGoodVibesV4HomeFast } from './cli/args-parse.ts';
import { readLiveDiscovery } from './cli-daemon-bootstrap.ts';
import { readHiddenSecretFromTty } from './subcommands.ts';
import { sanitizeDisplayText, stripAllAnsi } from './tui/ansi-sanitize.ts';

export type BackupImportMode = 'migrate' | 'clone';

export interface BackupExportOptionsLike {
  readonly dataDir: string;
  readonly outFile: string;
  readonly passphrase: string;
  readonly includeCodeIndexes?: boolean | undefined;
  readonly allowWithoutLock?: boolean | undefined;
  readonly secretsStoreOptions?: {
    readonly keyStorage?: 'auto' | 'keychain' | 'dpapi' | 'file' | undefined;
    readonly keychainRunner?: ContainedKeychainCommandRunner | undefined;
  } | undefined;
  readonly kdfN?: number | undefined;
}

export interface BackupExportResultLike {
  readonly outFile: string;
  readonly bytesWritten: number;
  readonly entryCount: number;
  readonly secretsExported: number;
  readonly includedDatabases: readonly string[];
  readonly includedFiles: readonly string[];
  readonly outboxQuarantined: number;
  readonly createdAt: number;
}

export interface BackupImportOptionsLike {
  readonly inFile: string;
  readonly targetDir: string;
  readonly passphrase: string;
  readonly mode: BackupImportMode;
  readonly force?: boolean | undefined;
  readonly keyStorage?: 'auto' | 'keychain' | 'dpapi' | 'file' | undefined;
  readonly secretsStoreOptions?: {
    readonly keychainRunner?: ContainedKeychainCommandRunner | undefined;
  } | undefined;
  readonly checkDatabase?: ((dbPath: string) => void | Promise<void>) | undefined;
}

export interface BackupImportResultLike {
  readonly targetDir: string;
  readonly mode: BackupImportMode;
  readonly secretsImported: number;
  readonly restoredDatabases: readonly string[];
  readonly restoredFiles: readonly string[];
  readonly newRuntimeEpoch: number;
  readonly outboxQuarantined: number;
  readonly droppedVec0Tables: readonly string[];
  readonly rebuiltFtsTables: readonly string[];
  readonly rotatedClusterNodeId?: string | undefined;
  readonly clearedHostBoundTables: readonly string[];
}

type ExportBackupFn = (opts: BackupExportOptionsLike) => Promise<BackupExportResultLike>;
type ImportBackupFn = (opts: BackupImportOptionsLike) => Promise<BackupImportResultLike>;

export interface BackupCommandOptions {
  readonly cwd?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly output?: 'text' | 'json' | 'stream-json' | undefined;
  readonly out?: ((s: string) => void) | undefined;
  readonly errOut?: ((s: string) => void) | undefined;
  readonly isTty?: boolean | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly readPassphraseImpl?: ((promptLabel: string) => Promise<string | null>) | undefined;
  readonly kdfN?: number | undefined;
  readonly keyStorage?: 'auto' | 'keychain' | 'dpapi' | 'file' | undefined;
  readonly keychainRunner?: ContainedKeychainCommandRunner | undefined;
}

export function resolveBackupVaultOptions(
  keyStorage: BackupCommandOptions['keyStorage'],
  keychainRunnerOverride?: ContainedKeychainCommandRunner,
): {
  readonly exportSecretsStoreOptions: BackupExportOptionsLike['secretsStoreOptions'];
  readonly importKeyStorage?: 'auto' | 'keychain' | 'dpapi' | 'file' | undefined;
  readonly importSecretsStoreOptions?: BackupImportOptionsLike['secretsStoreOptions'] | undefined;
} {
  if (keyStorage === 'file') {
    return {
      exportSecretsStoreOptions: { keyStorage: 'file' },
      importKeyStorage: 'file',
    };
  }
  const keychainRunner = keychainRunnerOverride ?? createContainedKeychainRunner();
  return {
    exportSecretsStoreOptions: {
      ...(keyStorage !== undefined ? { keyStorage } : {}),
      keychainRunner,
    },
    ...(keyStorage !== undefined ? { importKeyStorage: keyStorage } : {}),
    importSecretsStoreOptions: { keychainRunner },
  };
}

/** A newer GoodVibes may have changed how its data is stored; this one would then refuse to start on it. */
async function assertBackupIsNotNewer(dbPath: string): Promise<void> {
  const { DAEMON_MIGRATIONS } = await import('@goodvibes/daemon');
  const db = new Database(dbPath, { readonly: true });
  try {
    for (const [namespace, known] of [['core', CORE_MIGRATIONS], ['daemon', DAEMON_MIGRATIONS]] as const) {
      if (getSchemaVersion(db, namespace) > Math.max(...known.map((migration) => migration.version))) {
        throw new Error('This backup was made by a newer version of GoodVibes. Update GoodVibes here first. Nothing has been changed.');
      }
    }
  } finally {
    db.close();
  }
}

const MAX_SECRET_FILE_BYTES = 64 * 1024;
const MAX_DOWNLOAD_BACKUP_BYTES = 512 * 1024 * 1024;
const GVBACKUP_EXT_RE = /\.gvbackup$/i;

export function formatBackupHelpText(): string {
  return [
    'goodvibes backup <export|import|transfer> — Encrypted portable GoodVibes v4 home backups (.gvbackup)',
    '',
    'Usage:',
    '  goodvibes backup export <outFile.gvbackup> [--data-dir <dir>] [--passphrase-file <path>] [--include-code-indexes] [--json]',
    '  goodvibes backup import <inFile.gvbackup> [--target <dir>] [--mode migrate|clone] [--force] [--passphrase-file <path>] [--json]',
    '  goodvibes backup transfer <targetUrl|outFile.gvbackup> [--out <tmpFile.gvbackup>] [--data-dir <dir>] [--mode migrate|clone]',
    '                            [--force] [--include-code-indexes] [--passphrase-file <path>] [--token-file <path>|--token-stdin] [--json]',
    '',
    'Security:',
    '  - Passphrase is read ONLY from --passphrase-file, GOODVIBES_BACKUP_PASSPHRASE, or a hidden TTY prompt (never argv).',
    '  - Completely disjoint from redacted `goodvibes support-bundle` diagnostics; archives require the `.gvbackup` extension.',
    '  - `clone` mode rotates cluster node_id and clears host-bound pairing/push tables; `migrate` preserves identity for hardware moves.',
    '',
  ].join('\n');
}

async function loadBackupPrimitives(): Promise<{
  readonly exportEncryptedHomeBackup: ExportBackupFn;
  readonly importEncryptedHomeBackup: ImportBackupFn;
}> {
  const candidates = [
    '@goodvibes/secrets',
    resolve(import.meta.dir, '../../../packages/secrets/src/index.ts'),
  ];
  for (const spec of candidates) {
    try {
      const mod: unknown = await import(spec);
      if (!mod || typeof mod !== 'object') continue;
      const exportFn: unknown = Reflect.get(mod, 'exportEncryptedHomeBackup');
      const importFn: unknown = Reflect.get(mod, 'importEncryptedHomeBackup');
      if (typeof exportFn === 'function' && typeof importFn === 'function') {
        return {
          exportEncryptedHomeBackup: exportFn as ExportBackupFn,
          importEncryptedHomeBackup: importFn as ImportBackupFn,
        };
      }
    } catch {
      // Try next candidate
    }
  }
  throw new Error('Encrypted backup module (@goodvibes/secrets) is unavailable in this installation.');
}

function detectRequestedOutput(
  argv: readonly string[],
  fallback: 'text' | 'json' | 'stream-json',
): 'text' | 'json' | 'stream-json' {
  if (fallback !== 'text') return fallback;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === '--json' || tok === '--output=json' || tok === '-o=json') return 'json';
    if (tok === '--output=stream-json' || tok === '-o=stream-json') return 'stream-json';
    if ((tok === '--output' || tok === '-o') && i + 1 < argv.length) {
      const next = argv[i + 1]!.toLowerCase();
      if (next === 'json' || next === 'stream-json') return next;
    }
  }
  return fallback;
}

function scrubSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let cleaned = message;
  for (const secret of secrets) {
    if (secret && secret.length > 0 && cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join('[REDACTED]');
    }
  }
  return stripAllAnsi(redactLocalText(cleaned));
}

function readSecretFileNoFollow(filePath: string, label: string, trimAll: boolean): string {
  const resolved = resolve(filePath);
  let st;
  try {
    st = lstatSync(resolved);
  } catch {
    throw new Error(`${label} file not found: "${resolved}"`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink for ${label} file: "${resolved}"`);
  }
  if (!st.isFile()) {
    throw new Error(`${label} path is not a regular file: "${resolved}"`);
  }
  if (st.size > MAX_SECRET_FILE_BYTES) {
    throw new Error(`${label} file exceeds maximum allowed size (${MAX_SECRET_FILE_BYTES} bytes)`);
  }
  const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  const fd = openSync(resolved, openFlags);
  try {
    const raw = readFileSync(fd, 'utf8');
    const value = trimAll ? raw.trim() : raw.replace(/\r?\n$/, '');
    if (value.length === 0) {
      throw new Error(`${label} file is empty: "${resolved}"`);
    }
    return value;
  } finally {
    closeSync(fd);
  }
}

async function readSingleLineFromStdin(stdinText?: string, stdinStream?: NodeJS.ReadableStream): Promise<string | null> {
  if (stdinText !== undefined) {
    const first = stdinText.split(/\r?\n/, 1)[0]?.trim() ?? '';
    return first.length > 0 ? first : null;
  }
  const stream: NodeJS.ReadableStream = stdinStream ?? process.stdin;
  return new Promise<string | null>((resolveLine) => {
    const rl = createInterface({ input: stream, terminal: false });
    let done = false;
    const finish = (val: string | null): void => {
      if (done) return;
      done = true;
      stream.off('error', onErr);
      try { rl.close(); } catch { /* ignore */ }
      resolveLine(val);
    };
    const onErr = (): void => finish(null);
    rl.once('line', (line) => {
      const trimmed = line.trim();
      finish(trimmed.length > 0 ? trimmed : null);
    });
    rl.once('close', () => finish(null));
    stream.once('error', onErr);
  });
}

async function resolveBackupPassphrase(input: {
  readonly passphraseFile?: string | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isTty: boolean;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly promptOut: (s: string) => void;
  readonly readPassphraseImpl?: ((promptLabel: string) => Promise<string | null>) | undefined;
}): Promise<string> {
  if (input.passphraseFile !== undefined) {
    return readSecretFileNoFollow(resolve(input.cwd, input.passphraseFile), 'Passphrase', false);
  }
  const fromEnv = input.env['GOODVIBES_BACKUP_PASSPHRASE'];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return fromEnv;
  }
  if (input.readPassphraseImpl) {
    const entered = await input.readPassphraseImpl('backup passphrase');
    if (entered && entered.length > 0) return entered;
    throw new Error('Backup passphrase cancelled or empty');
  }
  if (input.isTty) {
    const entered = await readHiddenSecretFromTty('backup passphrase', input.promptOut, input.stdin);
    if (entered && entered.length > 0) return entered;
    throw new Error('Backup passphrase cancelled or empty');
  }
  throw new Error(
    'Missing backup passphrase. Provide --passphrase-file <path>, set GOODVIBES_BACKUP_PASSPHRASE, or run interactively in a TTY.',
  );
}

async function resolveTransferBearerToken(input: {
  readonly targetUrl: URL;
  readonly defaultDataDir: string;
  readonly tokenFile?: string | undefined;
  readonly tokenStdin: boolean;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isTty: boolean;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly promptOut: (s: string) => void;
  readonly readPassphraseImpl?: ((promptLabel: string) => Promise<string | null>) | undefined;
}): Promise<string> {
  if (input.tokenFile !== undefined) {
    return readSecretFileNoFollow(resolve(input.cwd, input.tokenFile), 'Bearer token', true);
  }
  if (input.tokenStdin) {
    const tok = await readSingleLineFromStdin(input.stdinText, input.stdin);
    if (!tok) throw new Error('Empty bearer token received on stdin');
    return tok;
  }
  const envTok = input.env['GOODVIBES_DAEMON_TOKEN']?.trim() || input.env['GOODVIBES_BACKUP_TOKEN']?.trim();
  if (envTok) return envTok;

  const discovery = await readLiveDiscovery(input.defaultDataDir);
  if (discovery?.url && discovery.token) {
    try {
      const discOrigin = new URL(discovery.url).origin;
      if (discOrigin === input.targetUrl.origin) {
        return discovery.token;
      }
    } catch {
      // Ignore malformed discovery URL
    }
  }

  if (input.readPassphraseImpl) {
    const entered = await input.readPassphraseImpl('daemon bearer token');
    if (entered && entered.trim().length > 0) return entered.trim();
    throw new Error('Daemon bearer token cancelled or empty');
  }
  if (input.isTty) {
    const entered = await readHiddenSecretFromTty('daemon bearer token', input.promptOut, input.stdin);
    if (entered && entered.trim().length > 0) return entered.trim();
    throw new Error('Daemon bearer token cancelled or empty');
  }

  throw new Error(
    'Missing daemon bearer token for backup transfer. Provide --token-file <path>, --token-stdin, GOODVIBES_DAEMON_TOKEN, or run interactively.',
  );
}

function writeArchiveAtomicPrivate(outFile: string, bytes: Uint8Array): void {
  const resolved = resolve(outFile);
  let existingSt;
  try {
    existingSt = lstatSync(resolved);
  } catch {
    existingSt = null;
  }
  if (existingSt && (existingSt.isSymbolicLink() || existingSt.isDirectory())) {
    throw new Error(`Refusing to write backup through symlink or directory: "${resolved}"`);
  }
  const parent = dirname(resolved);
  try {
    const parentSt = lstatSync(parent);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory backup parent dir: "${parent}"`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const tmpPath = join(parent, `.gvbackup-dl-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
    | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    try { fchmodSync(fd, 0o600); } catch { /* ignore on win32 */ }
    let written = 0;
    while (written < bytes.byteLength) {
      const n = writeSync(fd, bytes, written, bytes.byteLength - written);
      if (n <= 0) throw new Error(`Short write while saving "${resolved}"`);
      written += n;
    }
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);
  renameSync(tmpPath, resolved);
}

function assertGvBackupExtension(filePath: string, flagLabel: string): string | null {
  if (!GVBACKUP_EXT_RE.test(filePath.trim())) {
    return `${flagLabel} must end with ".gvbackup" so policy protection guards the encrypted archive (got "${filePath}")`;
  }
  return null;
}

function isLoopbackTransferHost(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function validateTransferHttpUrl(rawUrl: string): URL {
  if (/[\x00-\x1f\x7f\s]/.test(rawUrl)) {
    throw new Error(`Invalid transfer URL "${rawUrl}"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid transfer URL "${rawUrl}" (expected http:// or https:// daemon URL)`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported transfer URL scheme "${parsed.protocol}" (expected http: or https:)`);
  }
  if (parsed.protocol === 'http:' && !isLoopbackTransferHost(parsed.hostname)) {
    throw new Error(
      `Refusing cleartext http:// transfer URL for non-loopback host "${parsed.hostname}"; use https:// to protect daemon bearer tokens and backup passphrases.`,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Refusing transfer URL with query string or fragment; supply only the base daemon origin/path.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing credentials embedded in transfer URL; use --token-file, --token-stdin, or GOODVIBES_DAEMON_TOKEN');
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new Error(`Refusing cloud metadata host in transfer URL: "${parsed.hostname}"`);
  }
  return parsed;
}

function formatExportText(res: BackupExportResultLike): string {
  return [
    'Encrypted home backup exported:',
    `  Archive:             ${sanitizeDisplayText(res.outFile)}`,
    `  Size:                ${res.bytesWritten} bytes (${res.entryCount} entries)`,
    `  Secrets exported:    ${res.secretsExported}`,
    `  Databases included:  ${res.includedDatabases.length > 0 ? res.includedDatabases.join(', ') : 'none'}`,
    `  Files included:      ${res.includedFiles.length}`,
    `  Outbox quarantined:  ${res.outboxQuarantined}`,
    '',
  ].join('\n');
}

function formatImportText(res: BackupImportResultLike): string {
  const lines = [
    `Encrypted home backup imported (${res.mode} mode):`,
    `  Target directory:    ${sanitizeDisplayText(res.targetDir)}`,
    `  Secrets imported:    ${res.secretsImported} (re-encrypted under fresh local master key)`,
    `  Databases restored:  ${res.restoredDatabases.length > 0 ? res.restoredDatabases.join(', ') : 'none'}`,
    `  Files restored:      ${res.restoredFiles.length}`,
    `  Runtime epoch:       ${res.newRuntimeEpoch}`,
    `  Outbox quarantined:  ${res.outboxQuarantined}`,
    `  Rebuilt FTS5:        ${res.rebuiltFtsTables.length > 0 ? res.rebuiltFtsTables.join(', ') : 'none'}`,
    `  Dropped vec0 tables: ${res.droppedVec0Tables.length > 0 ? res.droppedVec0Tables.join(', ') : 'none'}`,
  ];
  if (res.rotatedClusterNodeId) {
    lines.push(`  Rotated node ID:     ${sanitizeDisplayText(res.rotatedClusterNodeId)}`);
  }
  if (res.clearedHostBoundTables.length > 0) {
    lines.push(`  Cleared host tables: ${res.clearedHostBoundTables.join(', ')}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * `goodvibes backup export|import|transfer` command handler.
 * Dispatched early before `bootstrapDaemonConnection()` and completely disjoint from `support-bundle`.
 */
export async function runBackupCommand(
  argv: readonly string[],
  opts?: BackupCommandOptions,
): Promise<number> {
  const cwd = resolve(opts?.cwd ?? process.cwd());
  const defaultDataDir = resolve(opts?.dataDir ?? resolveGoodVibesV4HomeFast());
  const out = opts?.out ?? ((s: string) => { process.stdout.write(s); });
  const errOut = opts?.errOut ?? ((s: string) => { process.stderr.write(s); });
  const env = opts?.env ?? process.env;
  const isTty = opts?.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let output: 'text' | 'json' | 'stream-json' = opts?.output ?? 'text';
  const errorOutput = detectRequestedOutput(argv, output);

  const subcommand = argv[0]?.trim().toLowerCase();
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    out(formatBackupHelpText());
    return 0;
  }
  if (subcommand !== 'export' && subcommand !== 'import' && subcommand !== 'transfer') {
    return emitUsageError(
      `Unknown \`goodvibes backup\` subcommand "${argv[0]!}" (expected: export, import, or transfer)`,
      errorOutput,
      out,
      errOut,
    );
  }

  let dataDirExplicit: string | undefined;
  let targetDirExplicit: string | undefined;
  let passphraseFile: string | undefined;
  let tokenFile: string | undefined;
  let tokenStdin = false;
  let includeCodeIndexes = false;
  let mode: BackupImportMode | undefined;
  let force = false;
  let transferOutFile: string | undefined;
  const positionals: string[] = [];

  for (let i = 1; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (raw === '--help' || raw === '-h') {
      out(formatBackupHelpText());
      return 0;
    }
    if (!raw.startsWith('-')) {
      positionals.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const assertNoVal = (): string | null => (
      inlineVal !== undefined ? `Flag "${flag}" does not accept a value` : null
    );
    const takeVal = (): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } => {
      if (inlineVal !== undefined) {
        if (inlineVal.length === 0) return { ok: false, error: `Flag "${flag}" requires a non-empty value` };
        return { ok: true, value: inlineVal };
      }
      const next = argv[++i];
      if (next === undefined || next.length === 0 || next.startsWith('-')) {
        return { ok: false, error: `Flag "${flag}" requires a value` };
      }
      return { ok: true, value: next };
    };

    switch (flag) {
      case '--passphrase':
        return emitUsageError(
          'Refusing --passphrase on command line (visible in process listings). Use --passphrase-file <path>, GOODVIBES_BACKUP_PASSPHRASE, or a hidden TTY prompt.',
          errorOutput,
          out,
          errOut,
        );
      case '--token':
        return emitUsageError(
          'Refusing --token on command line (visible in process listings). Use --token-file <path>, --token-stdin, GOODVIBES_DAEMON_TOKEN, or a hidden TTY prompt.',
          errorOutput,
          out,
          errOut,
        );
      case '--data-dir': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        dataDirExplicit = resolve(cwd, res.value);
        break;
      }
      case '--target': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        targetDirExplicit = resolve(cwd, res.value);
        break;
      }
      case '--passphrase-file': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        passphraseFile = res.value;
        break;
      }
      case '--token-file': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        tokenFile = res.value;
        break;
      }
      case '--token-stdin':
      case '--stdin': {
        const err = assertNoVal();
        if (err) return emitUsageError(err, errorOutput, out, errOut);
        tokenStdin = true;
        break;
      }
      case '--include-code-indexes': {
        const err = assertNoVal();
        if (err) return emitUsageError(err, errorOutput, out, errOut);
        includeCodeIndexes = true;
        break;
      }
      case '--mode': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        const lowered = res.value.toLowerCase();
        if (lowered !== 'migrate' && lowered !== 'clone') {
          return emitUsageError(`Invalid --mode "${res.value}" (expected migrate or clone)`, errorOutput, out, errOut);
        }
        mode = lowered;
        break;
      }
      case '--force': {
        const err = assertNoVal();
        if (err) return emitUsageError(err, errorOutput, out, errOut);
        force = true;
        break;
      }
      case '--out': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        transferOutFile = resolve(cwd, res.value);
        break;
      }
      case '--json': {
        const err = assertNoVal();
        if (err) return emitUsageError(err, errorOutput, out, errOut);
        output = 'json';
        break;
      }
      case '--output':
      case '-o': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        if (res.value !== 'text' && res.value !== 'json' && res.value !== 'stream-json') {
          return emitUsageError(`Invalid --output "${res.value}" (expected text, json, or stream-json)`, errorOutput, out, errOut);
        }
        output = res.value;
        break;
      }
      default:
        return emitUsageError(
          `Unknown option "${flag}" for \`goodvibes backup ${subcommand}\``,
          errorOutput,
          out,
          errOut,
        );
    }
  }

  let capturedPassphrase: string | undefined;
  let capturedToken: string | undefined;

  const emitFailure = (err: unknown, exitCode = 1): number => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = scrubSecrets(rawMsg, [capturedPassphrase, capturedToken]);
    if (output === 'json' || output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: exitCode === 2 ? 'usage_error' : 'error', error: safeMsg })}\n`);
    } else {
      errOut(`Error: ${safeMsg}\n`);
    }
    return exitCode;
  };

  try {
    const { exportEncryptedHomeBackup, importEncryptedHomeBackup } = await loadBackupPrimitives();

    if (subcommand === 'export') {
      const outArg = positionals[0];
      if (!outArg || positionals.length > 1) {
        return emitUsageError(
          'Usage: goodvibes backup export <outFile.gvbackup> [--data-dir <dir>] [--passphrase-file <path>] [--include-code-indexes] [--json]',
          output,
          out,
          errOut,
        );
      }
      const extErr = assertGvBackupExtension(outArg, 'Backup output file');
      if (extErr) return emitUsageError(extErr, output, out, errOut);

      const resolvedOut = resolve(cwd, outArg);
      const sourceDir = dataDirExplicit ?? defaultDataDir;
      capturedPassphrase = await resolveBackupPassphrase({
        passphraseFile,
        cwd,
        env,
        isTty,
        stdin: opts?.stdin,
        promptOut: errOut,
        readPassphraseImpl: opts?.readPassphraseImpl,
      });

      const vaultOpts = resolveBackupVaultOptions(opts?.keyStorage, opts?.keychainRunner);
      const res = await exportEncryptedHomeBackup({
        dataDir: sourceDir,
        outFile: resolvedOut,
        passphrase: capturedPassphrase,
        includeCodeIndexes,
        secretsStoreOptions: vaultOpts.exportSecretsStoreOptions,
        ...(opts?.kdfN !== undefined ? { kdfN: opts.kdfN } : {}),
      });

      if (output === 'json' || output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ok: true, action: 'export', ...res }, null, 2)}\n`);
      } else {
        out(formatExportText(res));
      }
      return 0;
    }

    if (subcommand === 'import') {
      const inArg = positionals[0];
      if (!inArg || positionals.length > 1) {
        return emitUsageError(
          'Usage: goodvibes backup import <inFile.gvbackup> [--target <dir>] [--mode migrate|clone] [--force] [--passphrase-file <path>] [--json]',
          output,
          out,
          errOut,
        );
      }
      const resolvedIn = resolve(cwd, inArg);
      const resolvedTarget = targetDirExplicit ?? dataDirExplicit ?? defaultDataDir;
      const effectiveMode: BackupImportMode = mode ?? 'migrate';

      capturedPassphrase = await resolveBackupPassphrase({
        passphraseFile,
        cwd,
        env,
        isTty,
        stdin: opts?.stdin,
        promptOut: errOut,
        readPassphraseImpl: opts?.readPassphraseImpl,
      });

      let heldLock: HeldHomeLock | null = null;
      if (existsSync(join(resolvedTarget, 'owner.writer.sqlite'))) {
        try {
          heldLock = acquireHomeSingleWriterLock(resolvedTarget, { retryMs: 0 });
        } catch (err) {
          if (err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError) {
            return emitFailure(
              new Error(`Cannot import backup into "${resolvedTarget}" while a live daemon holds the writer lock. Stop the daemon first. (${err.message})`),
              1,
            );
          }
          throw err;
        }
      }

      try {
        const vaultOpts = resolveBackupVaultOptions(opts?.keyStorage, opts?.keychainRunner);
        const res = await importEncryptedHomeBackup({
          inFile: resolvedIn,
          targetDir: resolvedTarget,
          passphrase: capturedPassphrase,
          mode: effectiveMode,
          force,
          checkDatabase: assertBackupIsNotNewer,
          ...(vaultOpts.importKeyStorage !== undefined ? { keyStorage: vaultOpts.importKeyStorage } : {}),
          ...(vaultOpts.importSecretsStoreOptions !== undefined ? { secretsStoreOptions: vaultOpts.importSecretsStoreOptions } : {}),
        });

        if (output === 'json' || output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: true, action: 'import', ...res }, null, 2)}\n`);
        } else {
          out(formatImportText(res));
        }
        return 0;
      } finally {
        heldLock?.release();
      }
    }

    // subcommand === 'transfer'
    const targetArg = positionals[0];
    if (!targetArg || positionals.length > 1) {
      return emitUsageError(
        'Usage: goodvibes backup transfer <targetUrl|outFile.gvbackup> [--out <tmpFile.gvbackup>] [--data-dir <dir>] [--mode migrate|clone] [--force] [--passphrase-file <path>] [--token-file <path>|--token-stdin] [--json]',
        output,
        out,
        errOut,
      );
    }

    // Mode A: Local export for transfer when targetArg is a local .gvbackup path (not an http/https URL)
    const isHttpTarget = /^https?:\/\//i.test(targetArg);
    if (!isHttpTarget) {
      const extErr = assertGvBackupExtension(targetArg, 'Transfer target');
      if (extErr) {
        return emitUsageError(
          `Transfer target must be an http(s):// daemon URL or a local ".gvbackup" output path (got "${targetArg}")`,
          output,
          out,
          errOut,
        );
      }
      const resolvedOut = resolve(cwd, targetArg);
      const sourceDir = dataDirExplicit ?? defaultDataDir;
      capturedPassphrase = await resolveBackupPassphrase({
        passphraseFile,
        cwd,
        env,
        isTty,
        stdin: opts?.stdin,
        promptOut: errOut,
        readPassphraseImpl: opts?.readPassphraseImpl,
      });
      const vaultOpts = resolveBackupVaultOptions(opts?.keyStorage, opts?.keychainRunner);
      const exported = await exportEncryptedHomeBackup({
        dataDir: sourceDir,
        outFile: resolvedOut,
        passphrase: capturedPassphrase,
        includeCodeIndexes,
        secretsStoreOptions: vaultOpts.exportSecretsStoreOptions,
        ...(opts?.kdfN !== undefined ? { kdfN: opts.kdfN } : {}),
      });
      if (output === 'json' || output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ok: true, action: 'transfer', direction: 'local-export', ...exported }, null, 2)}\n`);
      } else {
        out(formatExportText(exported));
      }
      return 0;
    }

    // Mode B: Authenticated online download from POST <targetUrl>/api/backup/export (+ optional local import)
    const parsedUrl = validateTransferHttpUrl(targetArg);
    if (transferOutFile !== undefined) {
      const extErr = assertGvBackupExtension(transferOutFile, '--out');
      if (extErr) return emitUsageError(extErr, output, out, errOut);
    }

    capturedToken = await resolveTransferBearerToken({
      targetUrl: parsedUrl,
      defaultDataDir,
      tokenFile,
      tokenStdin,
      cwd,
      env,
      isTty,
      stdin: opts?.stdin,
      stdinText: opts?.stdinText,
      promptOut: errOut,
      readPassphraseImpl: opts?.readPassphraseImpl,
    });

    capturedPassphrase = await resolveBackupPassphrase({
      passphraseFile,
      cwd,
      env,
      isTty,
      stdin: opts?.stdin,
      promptOut: errOut,
      readPassphraseImpl: opts?.readPassphraseImpl,
    });

    const exportEndpoint = `${parsedUrl.toString().replace(/\/+$/, '')}/api/backup/export`;
    const fetchFn = opts?.fetchImpl ?? fetch;
    const response = await fetchFn(exportEndpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${capturedToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/octet-stream',
      },
      body: JSON.stringify({
        passphrase: capturedPassphrase,
        ...(includeCodeIndexes ? { includeCodeIndexes: true } : {}),
      }),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `HTTP redirects are not allowed for authenticated backup transfer (HTTP ${response.status} from ${parsedUrl.origin})`,
      );
    }

    if (!response.ok) {
      const errBody = (await response.text().catch(() => '')).slice(0, 512);
      throw new Error(
        `Online backup export failed with HTTP ${response.status} from ${parsedUrl.origin}${errBody ? `: ${errBody}` : ''}`,
      );
    }

    const rawBytes = new Uint8Array(await response.arrayBuffer());
    if (rawBytes.byteLength === 0) {
      throw new Error(`Online backup export from ${parsedUrl.origin} returned an empty response body`);
    }
    if (rawBytes.byteLength > MAX_DOWNLOAD_BACKUP_BYTES) {
      throw new Error(`Downloaded backup archive exceeds maximum allowed size (${MAX_DOWNLOAD_BACKUP_BYTES} bytes)`);
    }

    let tmpTransferDir: string | null = null;
    let archivePath: string;
    if (transferOutFile !== undefined) {
      archivePath = transferOutFile;
    } else {
      tmpTransferDir = mkdtempSync(join(tmpdir(), 'gvbackup-transfer-'));
      try { chmodSync(tmpTransferDir, 0o700); } catch { /* ignore */ }
      archivePath = join(tmpTransferDir, 'transfer.gvbackup');
    }

    try {
      writeArchiveAtomicPrivate(archivePath, rawBytes);

      const shouldImportLocally =
        targetDirExplicit !== undefined
        || dataDirExplicit !== undefined
        || mode !== undefined
        || transferOutFile === undefined;

      if (!shouldImportLocally) {
        const downloadSummary = {
          sourceUrl: parsedUrl.origin,
          outFile: archivePath,
          bytesWritten: rawBytes.byteLength,
          imported: false,
        };
        if (output === 'json' || output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: true, action: 'transfer', ...downloadSummary }, null, 2)}\n`);
        } else {
          out([
            'Encrypted home backup downloaded:',
            `  Source:  ${sanitizeDisplayText(parsedUrl.origin)}`,
            `  Archive: ${sanitizeDisplayText(archivePath)} (${rawBytes.byteLength} bytes)`,
            '  Next:    Run `goodvibes backup import <archive> --mode migrate|clone` to restore.',
            '',
          ].join('\n'));
        }
        return 0;
      }

      const importTargetDir = targetDirExplicit ?? dataDirExplicit ?? defaultDataDir;
      const effectiveMode: BackupImportMode = mode ?? 'migrate';
      let heldLock: HeldHomeLock | null = null;
      if (existsSync(join(importTargetDir, 'owner.writer.sqlite'))) {
        try {
          heldLock = acquireHomeSingleWriterLock(importTargetDir, { retryMs: 0 });
        } catch (err) {
          if (err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError) {
            return emitFailure(
              new Error(`Cannot import transferred backup into "${importTargetDir}" while a live daemon holds the writer lock. Stop the daemon first. (${err.message})`),
              1,
            );
          }
          throw err;
        }
      }

      try {
        const vaultOpts = resolveBackupVaultOptions(opts?.keyStorage, opts?.keychainRunner);
        const importRes = await importEncryptedHomeBackup({
          inFile: archivePath,
          targetDir: importTargetDir,
          passphrase: capturedPassphrase,
          mode: effectiveMode,
          force,
          checkDatabase: assertBackupIsNotNewer,
          ...(vaultOpts.importKeyStorage !== undefined ? { keyStorage: vaultOpts.importKeyStorage } : {}),
          ...(vaultOpts.importSecretsStoreOptions !== undefined ? { secretsStoreOptions: vaultOpts.importSecretsStoreOptions } : {}),
        });

        if (output === 'json' || output === 'stream-json') {
          out(`${JSON.stringify({
            schemaVersion: 1,
            ok: true,
            action: 'transfer',
            sourceUrl: parsedUrl.origin,
            bytesDownloaded: rawBytes.byteLength,
            ...(transferOutFile !== undefined ? { savedArchive: transferOutFile } : {}),
            imported: true,
            importResult: importRes,
          }, null, 2)}\n`);
        } else {
          out(`Downloaded ${rawBytes.byteLength} bytes from ${sanitizeDisplayText(parsedUrl.origin)}.\n`);
          if (transferOutFile !== undefined) {
            out(`Saved encrypted archive: ${sanitizeDisplayText(transferOutFile)}\n`);
          }
          out(formatImportText(importRes));
        }
        return 0;
      } finally {
        heldLock?.release();
      }
    } finally {
      if (tmpTransferDir) {
        try { rmSync(tmpTransferDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  } catch (err) {
    return emitFailure(err, 1);
  }
}
