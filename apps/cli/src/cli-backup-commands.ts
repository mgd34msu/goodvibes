import { Database } from 'bun:sqlite';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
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
  freeSpaceIn,
  isCloudMetadataHost,
  sizeText,
  wasConnectionLost,
  type ContainedKeychainCommandRunner,
} from '@goodvibes/sandbox';
import type {
  BackupImportMode,
  BackupProgress,
  ExportEncryptedHomeBackupOptions,
  ExportEncryptedHomeBackupResult,
  ImportEncryptedHomeBackupOptions,
  ImportEncryptedHomeBackupResult,
  LeftOut,
  MasterKeyStorageMode,
} from '@goodvibes/secrets';
import { emitUsageError, resolveGoodVibesV4HomeFast } from './cli/args-parse.ts';
import { readLiveDiscovery } from './cli-daemon-bootstrap.ts';
import { readHiddenSecretFromTty } from './subcommands.ts';
import { sanitizeDisplayText, stripAllAnsi } from './tui/ansi-sanitize.ts';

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
  readonly keyStorage?: MasterKeyStorageMode | undefined;
  readonly keychainRunner?: ContainedKeychainCommandRunner | undefined;
}

export function resolveBackupVaultOptions(
  keyStorage: BackupCommandOptions['keyStorage'],
  keychainRunnerOverride?: ContainedKeychainCommandRunner,
): {
  readonly exportSecretsStoreOptions: ExportEncryptedHomeBackupOptions['secretsStoreOptions'];
  readonly importKeyStorage?: MasterKeyStorageMode | undefined;
  readonly importSecretsStoreOptions?: ImportEncryptedHomeBackupOptions['secretsStoreOptions'];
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

/** The free space where a file is to go; the folder for it may not be there yet. */
function freeSpaceFor(file: string): number | undefined {
  let folder = dirname(resolve(file));
  while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
  return freeSpaceIn(folder);
}

/** What a service says when it could not make the backup. */
function messageIn(answer: string): string {
  try {
    const parsed: unknown = JSON.parse(answer);
    if (parsed && typeof parsed === 'object' && 'message' in parsed && typeof parsed.message === 'string') return parsed.message;
  } catch {
    // It is not from GoodVibes.
  }
  return answer.slice(0, 512);
}

const PROGRESS_EVERY_MS = 200;

class StoppedError extends Error {}

/** One line that says how far it is, for as long as `write` is given and until `end` is called. */
function progressLine(write: ((text: string) => void) | undefined): { readonly show: BackupProgress; end(): void } {
  let shown = '';
  let shownAt = 0;
  return {
    show: (step, done, all) => {
      const now = performance.now();
      if (!write || (shown === step && now - shownAt < PROGRESS_EVERY_MS)) return;
      shown = step;
      shownAt = now;
      const share = all ? `: ${Math.min(100, Math.floor(((done ?? 0) / all) * 100))} % of ${sizeText(all)}` : undefined;
      write(`\r\x1b[K${step}${share ?? (done === undefined ? '…' : `: ${sizeText(done)}`)}`);
    },
    end: () => {
      if (shown) write?.('\r\x1b[K');
      shown = '';
    },
  };
}

/** Says how far the work is, and lets Ctrl+C and the end of the terminal stop it in a way that leaves nothing behind. */
async function stoppable<T>(
  write: ((text: string) => void) | undefined,
  work: (signal: AbortSignal, onProgress: BackupProgress) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const progress = progressLine(write);
  const stop = (): void => controller.abort(new StoppedError('Stopped before it was finished. Nothing half done is left.'));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const name of signals) process.on(name, stop);
  try {
    return await work(controller.signal, progress.show);
  } catch (err) {
    throw controller.signal.aborted ? controller.signal.reason : err;
  } finally {
    progress.end();
    for (const name of signals) process.off(name, stop);
  }
}

/** Keeps a service from starting in the home folder while a backup goes into it. */
function lockImportTarget(targetDir: string, what: string): HeldHomeLock | null {
  if (!existsSync(join(targetDir, 'owner.writer.sqlite'))) return null;
  try {
    return acquireHomeSingleWriterLock(targetDir, { retryMs: 0 });
  } catch (err) {
    if (err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError) {
      throw new Error(`Cannot import ${what} into "${targetDir}" while a live daemon holds the writer lock. Stop the daemon first. (${err.message})`);
    }
    throw err;
  }
}

function assertGvBackupExtension(filePath: string, flagLabel: string): string | null {
  if (!GVBACKUP_EXT_RE.test(filePath.trim())) {
    return `${flagLabel} must end with ".gvbackup" so policy protection guards the encrypted archive (got "${filePath}")`;
  }
  return null;
}

async function* piecesUntilLost(body: ReadableStream<Uint8Array>, origin: string): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (let piece = await reader.read(); !piece.done; piece = await reader.read()) yield piece.value;
  } catch (err) {
    throw wasConnectionLost(err) ? new Error(`The connection to ${origin} was lost before the whole backup was here`) : err;
  } finally {
    await reader.cancel().catch(() => {});
  }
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

function formatExportText(res: ExportEncryptedHomeBackupResult): string {
  return [
    'Encrypted home backup exported:',
    `  Archive:             ${sanitizeDisplayText(res.outFile)}`,
    `  Size:                ${sizeText(res.bytesWritten)} (${res.entryCount} entries)`,
    `  Secrets exported:    ${res.secretsExported}`,
    `  Databases included:  ${res.includedDatabases.length > 0 ? res.includedDatabases.join(', ') : 'none'}`,
    `  Files included:      ${res.includedFiles.length}`,
    `  Outbox quarantined:  ${res.outboxQuarantined}`,
    ...formatLeftOut(res.leftOut),
    '',
  ].join('\n');
}

const NAMES_IN_A_LINE = 8;

/** What a backup does not hold, one line for each reason. */
function formatLeftOut(leftOut: readonly LeftOut[]): readonly string[] {
  const byReason = new Map<string, string[]>();
  for (const { path, reason } of leftOut) byReason.set(reason, [...(byReason.get(reason) ?? []), path]);
  return [...byReason].map(([reason, paths]) => {
    const more = paths.length - NAMES_IN_A_LINE;
    const names = `${paths.slice(0, NAMES_IN_A_LINE).join(', ')}${more > 0 ? ` and ${more} more, which --json lists` : ''}`;
    return `  Not in the backup:   ${sanitizeDisplayText(names)} (${sanitizeDisplayText(reason)})`;
  });
}

function formatImportText(res: ImportEncryptedHomeBackupResult): string {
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
  lines.push(
    ...formatLeftOut(res.leftOut),
    '  Work under way:      What was at work, due or still to be sent when the backup was made does not go on by itself, and says so where you see it',
    '',
  );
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
    const {
      BACKUP_BYTES_HEADER, checkImportTarget, exportEncryptedHomeBackup, importEncryptedHomeBackup, openTransferFolder,
      saveEncryptedHomeBackup,
    } = await import('@goodvibes/secrets');
    const vaultOpts = resolveBackupVaultOptions(opts?.keyStorage, opts?.keychainRunner);
    const progressTo = output === 'text' && process.stderr.isTTY ? errOut : undefined;
    const passphrase = async (): Promise<string> => {
      capturedPassphrase = await resolveBackupPassphrase({
        passphraseFile,
        cwd,
        env,
        isTty,
        stdin: opts?.stdin,
        promptOut: errOut,
        readPassphraseImpl: opts?.readPassphraseImpl,
      });
      return capturedPassphrase;
    };
    const exportTo = async (outFile: string): Promise<ExportEncryptedHomeBackupResult> => {
      const entered = await passphrase();
      return stoppable(progressTo, (signal, onProgress) => exportEncryptedHomeBackup({
        dataDir: dataDirExplicit ?? defaultDataDir,
        outFile,
        passphrase: entered,
        includeCodeIndexes,
        secretsStoreOptions: vaultOpts.exportSecretsStoreOptions,
        ...(opts?.kdfN !== undefined ? { kdfN: opts.kdfN } : {}),
        signal,
        onProgress,
      }));
    };
    const importTarget = targetDirExplicit ?? dataDirExplicit ?? defaultDataDir;
    const importFrom = (
      inFile: string, entered: string, signal: AbortSignal, onProgress: BackupProgress,
    ): Promise<ImportEncryptedHomeBackupResult> => importEncryptedHomeBackup({
      inFile,
      targetDir: importTarget,
      passphrase: entered,
      mode: mode ?? 'migrate',
      force,
      checkDatabase: assertBackupIsNotNewer,
      ...(vaultOpts.importKeyStorage !== undefined ? { keyStorage: vaultOpts.importKeyStorage } : {}),
      ...(vaultOpts.importSecretsStoreOptions !== undefined ? { secretsStoreOptions: vaultOpts.importSecretsStoreOptions } : {}),
      signal,
      onProgress,
    });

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

      const res = await exportTo(resolve(cwd, outArg));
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
      const entered = await passphrase();
      const heldLock = lockImportTarget(importTarget, 'backup');
      try {
        const res = await stoppable(progressTo, (signal, onProgress) => importFrom(resolve(cwd, inArg), entered, signal, onProgress));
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
      const exported = await exportTo(resolve(cwd, targetArg));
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

    const entered = await passphrase();

    const shouldImportLocally =
      targetDirExplicit !== undefined
      || dataDirExplicit !== undefined
      || mode !== undefined
      || transferOutFile === undefined;
    // What stands in the way of the import is told before anything is downloaded.
    const heldLock = shouldImportLocally ? lockImportTarget(importTarget, 'transferred backup') : null;
    try {
      if (shouldImportLocally) checkImportTarget(importTarget, force);
      return await stoppable(progressTo, async (signal, onProgress) => {
        onProgress(`Waiting for the backup from ${parsedUrl.origin}`);
        // It takes the other side as long to begin as its databases are large, and the way here as long as it takes.
        const request: RequestInit & { readonly timeout: false } = {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${capturedToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/octet-stream',
          },
          body: JSON.stringify({
            passphrase: entered,
            ...(includeCodeIndexes ? { includeCodeIndexes: true } : {}),
            ...(transferOutFile !== undefined ? { freeBytes: freeSpaceFor(transferOutFile) } : {}),
          }),
          signal,
          timeout: false,
        };
        const response = await (opts?.fetchImpl ?? fetch)(`${parsedUrl.toString().replace(/\/+$/, '')}/api/backup/export`, request);

        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => {});
          throw new Error(
            `HTTP redirects are not allowed for authenticated backup transfer (HTTP ${response.status} from ${parsedUrl.origin})`,
          );
        }
        if (!response.ok) {
          const reason = messageIn(await response.text().catch(() => ''));
          throw new Error(
            `Online backup export failed with HTTP ${response.status} from ${parsedUrl.origin}${reason ? `: ${reason}` : ''}`,
          );
        }
        if (!response.body) throw new Error(`Online backup export from ${parsedUrl.origin} returned an empty response body`);

        const size = Number(response.headers.get(BACKUP_BYTES_HEADER) ?? response.headers.get('content-length') ?? 0);
        const folder = transferOutFile === undefined ? openTransferFolder(importTarget, size) : undefined;
        try {
          const { path, bytes, leftOut } = await saveEncryptedHomeBackup(
            piecesUntilLost(response.body, parsedUrl.origin),
            folder ? join(folder.path, 'transfer.gvbackup') : transferOutFile!,
            entered,
            onProgress,
          );
          const isJson = output === 'json' || output === 'stream-json';

          if (!shouldImportLocally) {
            const summary = { sourceUrl: parsedUrl.origin, outFile: path, bytesWritten: bytes, imported: false, leftOut };
            out(isJson
              ? `${JSON.stringify({ schemaVersion: 1, ok: true, action: 'transfer', ...summary }, null, 2)}\n`
              : [
                'Encrypted home backup downloaded:',
                `  Source:  ${sanitizeDisplayText(parsedUrl.origin)}`,
                `  Archive: ${sanitizeDisplayText(path)} (${sizeText(bytes)})`,
                ...formatLeftOut(leftOut),
                '  Next:    Run `goodvibes backup import <archive> --mode migrate|clone` to restore.',
                '',
              ].join('\n'));
            return 0;
          }

          const importRes = await importFrom(path, entered, signal, onProgress);
          if (isJson) {
            out(`${JSON.stringify({
              schemaVersion: 1,
              ok: true,
              action: 'transfer',
              sourceUrl: parsedUrl.origin,
              bytesDownloaded: bytes,
              ...(transferOutFile !== undefined ? { savedArchive: transferOutFile } : {}),
              imported: true,
              importResult: importRes,
            }, null, 2)}\n`);
          } else {
            out(`Downloaded ${sizeText(bytes)} from ${sanitizeDisplayText(parsedUrl.origin)}.\n`);
            if (transferOutFile !== undefined) {
              out(`Saved encrypted archive: ${sanitizeDisplayText(transferOutFile)}\n`);
            }
            out(formatImportText(importRes));
          }
          return 0;
        } finally {
          folder?.close();
        }
      });
    } finally {
      heldLock?.release();
    }
  } catch (err) {
    return emitFailure(err, err instanceof StoppedError ? 130 : 1);
  }
}
