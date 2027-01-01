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
import { isThisComputer } from '@goodvibes/contracts';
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
  endAsInterrupted,
  endSignals,
  freeSpaceIn,
  isCloudMetadataHost,
  proxyTo,
  requestHeld,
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
import { helpForCommand } from './cli/help-texts.ts';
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
const PASSPHRASE = 'the passphrase of the backup';
/** `daemon.json` is where a service writes it. */
const TOKEN = 'the token in daemon.json, in the data folder of the other GoodVibes';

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
    throw new Error(`The file with ${label} is not there: "${resolved}"`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`The file with ${label} is only a link, which is not followed: "${resolved}"`);
  }
  if (!st.isFile()) {
    throw new Error(`This is no file to read ${label} from: "${resolved}"`);
  }
  if (st.size > MAX_SECRET_FILE_BYTES) {
    throw new Error(`This file is too large to hold only ${label}: "${resolved}" (more than ${sizeText(MAX_SECRET_FILE_BYTES)})`);
  }
  const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  const fd = openSync(resolved, openFlags);
  try {
    const raw = readFileSync(fd, 'utf8');
    const value = trimAll ? raw.trim() : raw.replace(/\r?\n$/, '');
    if (value.length === 0) {
      throw new Error(`The file with ${label} is empty: "${resolved}"`);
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
    return readSecretFileNoFollow(resolve(input.cwd, input.passphraseFile), PASSPHRASE, false);
  }
  const fromEnv = input.env['GOODVIBES_BACKUP_PASSPHRASE'];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return fromEnv;
  }
  if (input.readPassphraseImpl) {
    const entered = await input.readPassphraseImpl(PASSPHRASE);
    if (entered && entered.length > 0) return entered;
    throw new Error('No passphrase was entered.');
  }
  if (input.isTty) {
    const entered = await readHiddenSecretFromTty(PASSPHRASE, input.promptOut, input.stdin);
    if (entered === null) throw new StoppedError('Stopped.');
    if (entered) return entered;
    throw new Error('No passphrase was entered.');
  }
  throw new Error(
    'The backup needs a passphrase. Give it with --passphrase-file <file> or GOODVIBES_BACKUP_PASSPHRASE, or run this in a terminal, where you are asked.',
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
    return readSecretFileNoFollow(resolve(input.cwd, input.tokenFile), 'the token', true);
  }
  if (input.tokenStdin) {
    const tok = await readSingleLineFromStdin(input.stdinText, input.stdin);
    if (!tok) throw new Error('There was no token on standard input.');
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
    const entered = await input.readPassphraseImpl(TOKEN);
    if (entered && entered.trim().length > 0) return entered.trim();
    throw new Error('No token was entered.');
  }
  if (input.isTty) {
    const entered = await readHiddenSecretFromTty(TOKEN, input.promptOut, input.stdin);
    if (entered === null) throw new StoppedError('Stopped.');
    if (entered.trim()) return entered.trim();
    throw new Error('No token was entered.');
  }

  throw new Error(
    `This needs ${TOKEN}. Give it with --token-file <file>, --token-stdin or GOODVIBES_DAEMON_TOKEN, or run this in a terminal, where you are asked.`,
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
    show: (step, done, all, of) => {
      const now = performance.now();
      if (!write || (shown === step && now - shownAt < PROGRESS_EVERY_MS)) return;
      shown = step;
      shownAt = now;
      const share = all
        ? `: ${Math.min(100, Math.floor(((done ?? 0) / all) * 100))}% of ${of === 'messages' ? `${all.toLocaleString('en-US')} messages` : sizeText(all)}`
        : undefined;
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
  const stop = (signal: NodeJS.Signals): void => {
    endAsInterrupted(signal);
    controller.abort(new StoppedError('Stopped before it was finished. Nothing half done is left.'));
  };
  for (const name of endSignals()) process.on(name, stop);
  try {
    return await work(controller.signal, progress.show);
  } catch (err) {
    throw controller.signal.aborted ? controller.signal.reason : err;
  } finally {
    progress.end();
    for (const name of endSignals()) process.off(name, stop);
  }
}

/** Keeps a service from starting in the home folder while a backup goes into it. */
function lockImportTarget(targetDir: string): HeldHomeLock | null {
  if (!existsSync(join(targetDir, 'owner.writer.sqlite'))) return null;
  try {
    return acquireHomeSingleWriterLock(targetDir, { retryMs: 0 });
  } catch (err) {
    if (err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError) {
      throw new Error(`The backup was not imported. ${err.message}`);
    }
    throw err;
  }
}

function assertGvBackupExtension(filePath: string, flagLabel: string): string | null {
  if (!GVBACKUP_EXT_RE.test(filePath.trim())) {
    return `${flagLabel} must have a name that ends with .gvbackup, so that GoodVibes protects it (it is "${filePath}")`;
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

function validateTransferHttpUrl(rawUrl: string): URL {
  if (/[\x00-\x1f\x7f\s]/.test(rawUrl)) {
    throw new Error(`"${rawUrl}" is no address.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`"${rawUrl}" is no address. One looks like https://other-computer.example:4878`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`The address must begin with https:// or http://, not with ${parsed.protocol}`);
  }
  if (parsed.protocol === 'http:' && !isThisComputer(parsed.hostname)) {
    throw new Error(
      `Over http:// the passphrase and the token could be read on the way to ${parsed.hostname}. Use its https:// address.`,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Give only the address of the other GoodVibes, without a part that begins with ? or #.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Keep the password out of the address. The token goes in with --token-file, --token-stdin or GOODVIBES_DAEMON_TOKEN.');
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new Error(`${parsed.hostname} is where a cloud provider keeps the credentials of its computers. GoodVibes does not go there.`);
  }
  return parsed;
}

function formatExportText(res: ExportEncryptedHomeBackupResult): string {
  return [
    `The backup is written: ${sanitizeDisplayText(res.outFile)} (${sizeText(res.bytesWritten)})`,
    `  Databases:           ${res.includedDatabases.join(', ') || 'none'}`,
    `  Files:               ${res.includedFiles.length}`,
    `  Keys and passwords:  ${res.secretsExported}`,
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
  return [
    `The backup is imported into ${sanitizeDisplayText(res.targetDir)}`,
    `  Databases:           ${res.restoredDatabases.join(', ') || 'none'}`,
    `  Files:               ${res.restoredFiles.length}`,
    `  Keys and passwords:  ${res.secretsImported}`,
    ...(res.mode === 'clone'
      ? [
          '  Paired devices:      none taken over, since the other computer goes on. Pair them with this one again',
          '  On both computers:   The assistant, schedules, watches and chat listeners that are on run here too. The app says so and has a button that stops them here',
        ]
      : []),
    ...formatLeftOut(res.leftOut),
    '  Work under way:      What was at work, due or still to be sent when the backup was made does not go on by itself, and says so where you see it',
    '',
  ].join('\n');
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
    out(helpForCommand('backup') ?? '');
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
      out(helpForCommand('backup') ?? '');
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
          'Other programs could read --passphrase in the command. Use --passphrase-file <file> or GOODVIBES_BACKUP_PASSPHRASE, or leave it out and you are asked.',
          errorOutput,
          out,
          errOut,
        );
      case '--token':
        return emitUsageError(
          'Other programs could read --token in the command. Use --token-file <file>, --token-stdin or GOODVIBES_DAEMON_TOKEN, or leave it out and you are asked.',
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
          'Usage: goodvibes backup export <file.gvbackup>. More: goodvibes backup --help',
          output,
          out,
          errOut,
        );
      }
      const extErr = assertGvBackupExtension(outArg, 'The backup');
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
          'Usage: goodvibes backup import <file.gvbackup>. More: goodvibes backup --help',
          output,
          out,
          errOut,
        );
      }
      const entered = await passphrase();
      const heldLock = lockImportTarget(importTarget);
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
        'Usage: goodvibes backup transfer <address>. More: goodvibes backup --help',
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
          `"${targetArg}" is neither an address that begins with https:// nor a file whose name ends with .gvbackup.`,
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
    const heldLock = shouldImportLocally ? lockImportTarget(importTarget) : null;
    try {
      if (shouldImportLocally) checkImportTarget(importTarget, force);
      return await stoppable(progressTo, async (signal, onProgress) => {
        onProgress(`Waiting for the backup from ${parsedUrl.origin}`);
        // It takes the other side as long to begin as its databases are large, and the way here as long as it takes.
        // It comes no faster than this computer can store it.
        const response = await requestHeld(new URL(`${parsedUrl.toString().replace(/\/+$/, '')}/api/backup/export`), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${capturedToken}`,
            'content-type': 'application/json',
            accept: 'application/octet-stream',
          },
          body: JSON.stringify({
            passphrase: entered,
            ...(includeCodeIndexes ? { includeCodeIndexes: true } : {}),
            ...(transferOutFile !== undefined ? { freeBytes: freeSpaceFor(transferOutFile) } : {}),
          }),
          signal,
          proxy: proxyTo(parsedUrl.hostname),
        });

        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => {});
          throw new Error(
            `${parsedUrl.origin} sends on to another address, and the token goes only to the one you gave (HTTP ${response.status}).`,
          );
        }
        if (response.status === 428) {
          await response.body?.cancel().catch(() => {});
          throw new Error(
            `${parsedUrl.origin} asks for a passkey before it gives the backup, and only a browser can show one. Make the backup on that computer with "goodvibes backup export <file>", bring the file here, and read it in with "goodvibes backup import <file>".`,
          );
        }
        if (!response.ok) {
          const reason = messageIn(await response.text().catch(() => ''));
          throw new Error(
            `${parsedUrl.origin} did not give the backup (HTTP ${response.status})${reason ? `: ${reason}` : ''}`,
          );
        }
        if (!response.body) throw new Error(`${parsedUrl.origin} gave an empty backup.`);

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
                `The backup from ${sanitizeDisplayText(parsedUrl.origin)} is here: ${sanitizeDisplayText(path)} (${sizeText(bytes)})`,
                ...formatLeftOut(leftOut),
                '  To read it in: goodvibes backup import <file> --mode <migrate|clone>',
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
            out(`The backup from ${sanitizeDisplayText(parsedUrl.origin)} is here (${sizeText(bytes)})${transferOutFile !== undefined ? ` and is kept as ${sanitizeDisplayText(transferOutFile)}` : ''}.\n`);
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
