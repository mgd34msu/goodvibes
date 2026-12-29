import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { CredentialScopeClass } from '@goodvibes/policy';
import {
  commitHomeReplacement,
  dropHomeReplacement,
  endThread,
  endWithout,
  finishHomeReplacement,
  freeSpaceIn,
  Pace,
  prepareHomeReplacement,
  realPath,
  startThread,
  stopCommand,
} from '@goodvibes/sandbox';
import {
  assertNotSymlinkIfExists,
  DEFAULT_BACKUP_SCRYPT_KEY_LEN,
  DEFAULT_BACKUP_SCRYPT_MAXMEM,
  DEFAULT_BACKUP_SCRYPT_N,
  DEFAULT_BACKUP_SCRYPT_P,
  DEFAULT_BACKUP_SCRYPT_R,
  ensurePrivateDirectory,
  GVBACKUP_FORMAT_VERSION,
  GVBACKUP_MAGIC,
  hasAfterword,
  MAX_BACKUP_HEADER_BYTES,
  roomForEntry,
  SealedBackup,
  sealedBackup,
  tarOf,
  validateKdfN,
  type ArchiveEntry,
  type UnpackedEntry,
} from './backup-archive.ts';
import {
  DURABLE_HOME_DIRS, DURABLE_HOME_FILES, isForbiddenHomePath, isKeptDatabase, isStageFolder, LIVE_DATABASES, lookThroughHome,
  LeftOutSchema, makeLinks, ManifestSchema, nameInHome, wholeFoldersIn, type HomeContent, type LeftOut, type Manifest,
} from './backup-content.ts';
import {
  CLONE_MODE_HOST_BOUND_TABLES, CUT_OFF_BY_BACKUP_SETTING, NOT_TAKEN_OVER_TABLE, sizeOfSnapshot, type PreparedMainDatabase,
} from './backup-databases.ts';
import {
  clearBackupLeftovers, dropStageFolder, expectSpace, makeStageFolder, notEnoughSpace, placeForBackup, saidPlainly, writeBackupFile,
  writeFully, type BackupProgress,
} from './backup-files.ts';
import type { DatabaseJob, DatabaseJobName, DatabaseJobReply, DatabaseJobs } from './backup-database-worker-entry.ts';
import {
  EncryptedSecretsStore, hasVaultSetAside, resolveKeyStorageMode, type EncryptedSecretsStoreAsyncOptions, type MasterKeyStorageMode,
} from './index.ts';
import {
  createPlatformAsyncOsKeychainBackend,
  zeroBuffer,
} from './os-keychain.ts';

export {
  clearBackupLeftovers,
  CLONE_MODE_HOST_BOUND_TABLES,
  CUT_OFF_BY_BACKUP_SETTING,
  DEFAULT_BACKUP_SCRYPT_KEY_LEN,
  DEFAULT_BACKUP_SCRYPT_MAXMEM,
  DEFAULT_BACKUP_SCRYPT_N,
  DEFAULT_BACKUP_SCRYPT_P,
  DEFAULT_BACKUP_SCRYPT_R,
  DURABLE_HOME_DIRS,
  DURABLE_HOME_FILES,
  GVBACKUP_FORMAT_VERSION,
  GVBACKUP_MAGIC,
  MAX_BACKUP_HEADER_BYTES,
  NOT_TAKEN_OVER_TABLE,
};
export type { BackupProgress, LeftOut };

/** Exact vault keys representing host-bound cryptographic identities or connector tokens excluded in `clone` mode. */
export const CLONE_MODE_EXCLUDED_VAULT_KEYS: ReadonlySet<string> = new Set([
  'goodvibes_relay_identity',
  'goodvibes_cluster_group_material',
  'goodvibes_cloudflare_tunnel_token',
  'goodvibes_cloudflare_operational_token',
  'goodvibes_cloudflare_access_service_token',
  'goodvibes_cloudflare_worker_token',
  'goodvibes_cloudflare_operator_token',
  'goodvibes_daemon_token',
  'goodvibes_control_token',
  'push.vapid.keypair',
]);

/** Vault key prefixes representing host-bound push/cluster/peer/relay/cloudflare material excluded in `clone` mode. */
export const CLONE_MODE_EXCLUDED_VAULT_PREFIXES: readonly string[] = [
  'goodvibes_cloudflare_',
  'goodvibes_relay_',
  'goodvibes_cluster_',
  'push.apns.',
  'push.fcm.',
  'cluster.worker.',
  'peer.',
  'peers.',
  'peer_link.',
  'remote.relay.',
];

export function isCloneModeExcludedVaultKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) return false;
  if (CLONE_MODE_EXCLUDED_VAULT_KEYS.has(lower)) return true;
  return CLONE_MODE_EXCLUDED_VAULT_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** What an import replaces as a whole: the old one goes even when the backup has none. Other files stay unless the backup has them. */
const REPLACED_HOME_FILES: readonly string[] = [
  'goodvibes.db', 'decisions.db', 'secrets.enc', 'secrets.key', 'secrets.key.meta', 'secrets.key.dpapi',
];

/** With a backup that comes from the service: how large it is at most, as nobody knows before how small it gets packed. */
export const BACKUP_BYTES_HEADER = 'x-goodvibes-backup-bytes';

const VAULT_ENTRY = 'vault/secrets.portable.json';
const MANIFEST_ENTRY = 'manifest.json';

const PortableVaultSchema = z.object({
  version: z.literal(1),
  entries: z.array(
    z.object({
      key: z.string().min(1),
      value: z.string(),
      scope: z.enum(['daemon-needed', 'surface-local']),
      updatedAt: z.number().nonnegative(),
    }),
  ),
});

interface PortableVaultEntry {
  readonly key: string;
  readonly value: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
}

export interface PrepareHomeBackupOptions {
  readonly dataDir: string;
  /** Where `goodvibes.db` is, when that is not in the home folder. */
  readonly mainDatabase?: string | undefined;
  readonly passphrase: string;
  readonly includeCodeIndexes?: boolean | undefined;
  /** For the service, which works with the home folder itself. */
  readonly allowWithoutLock?: boolean | undefined;
  readonly secretsStoreOptions?: EncryptedSecretsStoreAsyncOptions | undefined;
  /** Override scrypt N parameter (for fast unit tests only; production default is 32768). */
  readonly kdfN?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: BackupProgress | undefined;
}

export interface ExportEncryptedHomeBackupOptions extends PrepareHomeBackupOptions {
  readonly outFile: string;
}

export interface HomeBackupContent {
  readonly entryCount: number;
  readonly secretsExported: number;
  readonly includedDatabases: readonly string[];
  readonly includedFiles: readonly string[];
  /** What of the home folder the backup does not hold. */
  readonly leftOut: readonly LeftOut[];
  readonly outboxQuarantined: number;
  readonly createdAt: number;
}

export interface ExportEncryptedHomeBackupResult extends HomeBackupContent {
  readonly outFile: string;
  readonly bytesWritten: number;
}

export type BackupImportMode = 'migrate' | 'clone';

export interface ImportEncryptedHomeBackupOptions {
  readonly inFile: string;
  readonly targetDir: string;
  readonly passphrase: string;
  readonly mode: BackupImportMode;
  readonly force?: boolean | undefined;
  readonly keyStorage?: MasterKeyStorageMode | undefined;
  readonly secretsStoreOptions?: Omit<EncryptedSecretsStoreAsyncOptions, 'keyStorage'> | undefined;
  /** Throws when this GoodVibes could not work with the backup's `goodvibes.db`. Called before anything is replaced. */
  readonly checkDatabase?: ((dbPath: string) => void | Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: BackupProgress | undefined;
}

export interface ImportEncryptedHomeBackupResult extends PreparedMainDatabase {
  readonly targetDir: string;
  readonly mode: BackupImportMode;
  readonly secretsImported: number;
  readonly strippedHostBoundVaultKeys: readonly string[];
  readonly restoredDatabases: readonly string[];
  readonly restoredFiles: readonly string[];
  /** What of the home folder it comes from was not in the backup. */
  readonly leftOut: readonly LeftOut[];
}

function acquireOfflineWriterGuard(dataDir: string): () => void {
  const lockPath = join(dataDir, 'owner.writer.sqlite');
  assertNotSymlinkIfExists(lockPath);
  const db = new Database(lockPath);
  try {
    db.exec('PRAGMA busy_timeout = 0;');
    db.exec('PRAGMA journal_mode = MEMORY;');
    db.exec('BEGIN IMMEDIATE;');
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(/locked|busy/i.test(msg)
      ? `GoodVibes runs with the data in ${dataDir}. End it first with ${stopCommand(dataDir)}, or take the backup from it while it runs: goodvibes backup transfer <its address> --out <file.gvbackup>`
      : `The data in ${dataDir} can't be read: ${msg}`);
  }
  return () => {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
  };
}

const BUNDLED_WORKER = '/$bunfs/root/packages/secrets/src/backup-database-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./backup-database-worker-entry.ts', import.meta.url);
}

/** Does something with a database in a thread of its own, which `signal` ends. */
function inThread<Name extends DatabaseJobName>(
  job: DatabaseJob & readonly [Name, unknown],
  signal: AbortSignal | undefined,
  onProgress?: BackupProgress,
): Promise<ReturnType<DatabaseJobs[Name]>> {
  return new Promise((done, failed) => {
    if (signal?.aborted) return failed(signal.reason);
    const worker = startThread(workerFile());
    endWithout(worker);
    const end = (tell: () => void): void => {
      signal?.removeEventListener('abort', stop);
      endThread(worker);
      tell();
    };
    const stop = (): void => end(() => failed(signal?.reason));
    signal?.addEventListener('abort', stop, { once: true });
    worker.onmessage = ({ data }: MessageEvent<DatabaseJobReply>) => {
      if ('progress' in data) return onProgress?.(...data.progress);
      end(() => {
        if ('error' in data) failed(Object.assign(new Error(data.error), { code: data.code }));
        else done(data.result as ReturnType<DatabaseJobs[Name]>);
      });
    };
    worker.onerror = (event) => end(() => failed(new Error(event.message || 'The work on a database stopped')));
    worker.postMessage(job);
  });
}

/** Every key and password in the vault, in the form in which a backup has them. The vault's own key is never in one. */
async function readVault(dataDir: string, options: EncryptedSecretsStoreAsyncOptions | undefined): Promise<{ readonly data: Buffer; readonly count: number }> {
  const entries: PortableVaultEntry[] = [];
  if (existsSync(join(dataDir, 'secrets.enc'))) {
    const store = await EncryptedSecretsStore.open(dataDir, { ...options, leaveKeyInPlace: true });
    try {
      for (const { key, scope, updatedAt } of store.list()) {
        const value = store.get(key);
        if (value !== undefined) entries.push({ key, value, scope, updatedAt });
      }
    } finally {
      store.dispose();
    }
  }
  return { data: Buffer.from(JSON.stringify({ version: 1, entries }), 'utf8'), count: entries.length };
}

const namedIn = (notWhole: ReadonlyMap<string, string>): readonly LeftOut[] => [...notWhole].map(([path, reason]) => ({ path, reason }));

/** A backup that is ready to be written. Until it is closed, copies of the databases take up room on the disk. */
export class HomeBackup implements HomeBackupContent {
  /** How large it is at most, before it is packed. */
  readonly bytes: number;
  readonly entryCount: number;
  readonly secretsExported: number;
  readonly includedDatabases: readonly string[];
  readonly includedFiles: readonly string[];
  readonly outboxQuarantined: number;
  readonly createdAt: number;
  /** What only the reading showed. */
  private notWhole = new Map<string, string>();

  private constructor(
    private readonly options: PrepareHomeBackupOptions,
    private readonly found: Omit<HomeBackupContent, 'entryCount'> & Pick<HomeContent, 'escapedPaths'> & {
      readonly entries: readonly ArchiveEntry[];
      readonly bytes: number;
    },
    private readonly partBytes: number | undefined,
  ) {
    this.bytes = found.bytes;
    this.entryCount = found.entries.length;
    this.secretsExported = found.secretsExported;
    this.includedDatabases = found.includedDatabases;
    this.includedFiles = found.includedFiles;
    this.outboxQuarantined = found.outboxQuarantined;
    this.createdAt = found.createdAt;
  }

  get leftOut(): readonly LeftOut[] {
    return [...this.found.leftOut, ...namedIn(this.notWhole)];
  }

  /**
   * Looks through the home folder and copies its databases. Whatever can go wrong before the first byte goes wrong here.
   * `cleanUp` is filled with what has to be done afterwards, also when this fails. `partBytes` is for trying it out.
   */
  static async prepare(options: PrepareHomeBackupOptions, cleanUp: (() => void)[], partBytes?: number): Promise<HomeBackup> {
    const { signal } = options;
    if (typeof options.passphrase !== 'string' || options.passphrase.length === 0) throw new Error('Backup passphrase must be a non-empty string');
    validateKdfN(options.kdfN ?? DEFAULT_BACKUP_SCRYPT_N);
    const wanted = resolve(options.dataDir);
    if (!assertNotSymlinkIfExists(wanted)?.isDirectory()) {
      throw new Error(`Backup source home directory does not exist or is not a directory: "${wanted}"`);
    }
    const dataDir = realPath(wanted);
    if (options.allowWithoutLock !== true) {
      cleanUp.push(acquireOfflineWriterGuard(dataDir));
      finishHomeReplacement(dataDir);
    }
    const createdAt = Date.now();

    const vault = await readVault(dataDir, options.secretsStoreOptions);
    cleanUp.push(() => zeroBuffer(vault.data));
    signal?.throwIfAborted();
    const content = await lookThroughHome(dataDir, options.includeCodeIndexes === true);
    signal?.throwIfAborted();

    const leftOut = [...content.leftOut];
    const databases: { readonly entry: ArchiveEntry; readonly name: string; readonly bytes: number }[] = [];
    let outboxQuarantined = 0;
    const { mainDatabase } = options;
    const includedDatabases = LIVE_DATABASES.filter((name) => content.databases.includes(name) || (name === 'goodvibes.db' && mainDatabase !== undefined));
    const wantedDatabases = [...includedDatabases, ...content.codeIndexes].flatMap((name) => {
      const source = name === 'goodvibes.db' && mainDatabase !== undefined ? mainDatabase : join(dataDir, ...name.split('/'));
      try {
        return [{ name, source, bytes: sizeOfSnapshot(source) }];
      } catch (err) {
        if (!content.codeIndexes.includes(name)) throw err;
        leftOut.push({ path: name, reason: `it could not be read (${err instanceof Error ? err.message : String(err)})` });
        return [];
      }
    });
    if (wantedDatabases.length > 0) {
      const stage = makeStageFolder(dataDir, wantedDatabases.reduce((sum, { bytes }) => sum + bytes, 0), 'the copy of the databases that is made first');
      cleanUp.push(() => dropStageFolder(stage));
      for (const [i, { name, source }] of wantedDatabases.entries()) {
        options.onProgress?.(`Copying ${name}`);
        const target = join(stage, `${i}.db`);
        try {
          const job = { source, target, isMain: name === 'goodvibes.db', isInUse: options.allowWithoutLock === true, now: createdAt };
          outboxQuarantined += await inThread(['copy', job], signal, options.onProgress);
        } catch (err) {
          throw saidPlainly(err, stage);
        }
        databases.push({ name, bytes: Bun.file(target).size, entry: { type: 'file', path: `home/${name}`, mode: 0o600, file: target, folder: stage } });
      }
    }

    const manifest = {
      version: GVBACKUP_FORMAT_VERSION,
      createdAt,
      secretsExported: vault.count,
      includedDatabases,
      includeCodeIndexes: options.includeCodeIndexes === true,
      links: content.links,
      sameFiles: content.sameFiles,
      escapedPaths: content.escapedPaths,
      leftOut,
    };
    const manifestRoom = roomForEntry(MANIFEST_ENTRY, Buffer.byteLength(JSON.stringify(manifest)) + 40);
    const bytes = manifestRoom + roomForEntry(VAULT_ENTRY, vault.data.byteLength) + content.bytes
      + databases.reduce((sum, database) => sum + roomForEntry(database.entry.path, database.bytes), 0) + 1024;
    return new HomeBackup(options, {
      bytes,
      secretsExported: vault.count,
      includedDatabases,
      includedFiles: [...databases.map(({ name }) => name).filter((name) => content.codeIndexes.includes(name)), ...content.files],
      leftOut,
      outboxQuarantined,
      createdAt,
      escapedPaths: manifest.escapedPaths,
      entries: [
        { type: 'data', path: MANIFEST_ENTRY, mode: 0o600, data: Buffer.from(JSON.stringify({ ...manifest, bytes }), 'utf8') },
        { type: 'data', path: VAULT_ENTRY, mode: 0o600, data: vault.data },
        ...databases.map(({ entry }) => entry),
        ...content.entries,
      ],
    }, partBytes);
  }

  /**
   * Throws when there is not enough space for it where it goes. Nobody knows before how small it gets packed, so when that
   * matters it is packed once to find out.
   */
  async expectToFit(free: number | undefined, where: string): Promise<void> {
    if (free === undefined || this.bytes <= free) return;
    let bytes = 0;
    for await (const piece of this.pieces('Finding out how large the backup gets')) bytes += piece.byteLength;
    if (bytes > free) throw notEnoughSpace('the backup', where, bytes, free);
  }

  /** The file of the backup, piece by piece. It is read, packed and sealed as it is taken. */
  async* pieces(step = 'Writing the backup'): AsyncGenerator<Buffer> {
    const { passphrase, kdfN = DEFAULT_BACKUP_SCRYPT_N, signal, onProgress } = this.options;
    const { entries, createdAt, bytes } = this.found;
    this.notWhole = new Map();
    async function* oneByOne(): AsyncGenerator<ArchiveEntry> {
      for (const entry of entries) {
        signal?.throwIfAborted();
        yield entry;
      }
    }
    const tar = tarOf(oneByOne(), Math.floor(createdAt / 1000), (path, reason) => {
      this.notWhole.set(nameInHome(path.replace(/^home\//, ''), this.found), reason);
    }, () => (this.notWhole.size > 0 ? JSON.stringify(namedIn(this.notWhole)) : ''));
    async function* counted(): AsyncGenerator<Buffer> {
      let done = 0;
      for await (const piece of tar) {
        yield piece;
        done += piece.byteLength;
        onProgress?.(step, done, bytes);
      }
    }
    for await (const piece of sealedBackup(counted(), { passphrase, kdfN, createdAt, bytes, partBytes: this.partBytes })) {
      signal?.throwIfAborted();
      yield piece;
    }
  }
}

/**
 * A backup that is taken piece by piece, e.g. as the answer to a request. What can go wrong before its first byte is
 * thrown here. It has to be closed, also when it was read to its end.
 */
export async function openEncryptedHomeBackup(
  options: PrepareHomeBackupOptions,
  partBytes?: number,
): Promise<{ readonly backup: HomeBackup; close(): void }> {
  const cleanUp: (() => void)[] = [];
  const close = (): void => {
    for (const act of cleanUp.splice(0).reverse()) act();
  };
  try {
    return { backup: await HomeBackup.prepare(options, cleanUp, partBytes), close };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Export a portable, AEAD-encrypted full-home backup (`.gvbackup`) from a GoodVibes v4 home directory. `partBytes` seals it
 * in parts of this size, as is done with a very large one.
 */
export async function exportEncryptedHomeBackup(
  options: ExportEncryptedHomeBackupOptions,
  partBytes?: number,
): Promise<ExportEncryptedHomeBackupResult> {
  placeForBackup(options.outFile);
  const { backup, close } = await openEncryptedHomeBackup(options, partBytes);
  try {
    const folder = dirname(resolve(options.outFile));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    await backup.expectToFit(freeSpaceIn(folder), `in "${folder}"`);
    const { path, bytes } = await writeBackupFile(options.outFile, backup.pieces());
    const { entryCount, secretsExported, includedDatabases, includedFiles, leftOut, outboxQuarantined, createdAt } = backup;
    return { outFile: path, bytesWritten: bytes, entryCount, secretsExported, includedDatabases, includedFiles, leftOut, outboxQuarantined, createdAt };
  } finally {
    close();
  }
}

async function readManifest(entry: UnpackedEntry): Promise<Manifest> {
  try {
    return ManifestSchema.parse(JSON.parse((await entry.whole()).toString('utf8')));
  } catch (err) {
    throw new Error(`Invalid manifest inside backup archive: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Throws unless a backup file is whole and can be opened with the passphrase. Says what it was made without. */
export async function checkEncryptedHomeBackup(
  file: string,
  passphrase: string,
  onProgress?: BackupProgress,
): Promise<{ readonly leftOut: readonly LeftOut[] }> {
  const backup = await SealedBackup.open(resolve(file), passphrase);
  try {
    const packedSize = await backup.check((done, all) => onProgress?.('Checking the backup', done, all));
    let leftOut: readonly LeftOut[] = [];
    for await (const entry of backup.entries()) {
      if (entry.path === MANIFEST_ENTRY) ({ leftOut } = await readManifest(entry));
      if (!hasAfterword(packedSize)) break;
    }
    return { leftOut: [...leftOut, ...notWholeIn(backup)] };
  } finally {
    await backup.close();
  }
}

/** What turned out not to be whole only while the backup was written, long after its manifest. */
function notWholeIn({ afterword }: SealedBackup): readonly LeftOut[] {
  if (!afterword) return [];
  try {
    return z.array(LeftOutSchema).parse(JSON.parse(afterword));
  } catch (err) {
    throw new Error(`Invalid end of the backup archive: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A private folder for a backup on its way into `targetDir`. `bytes`: how much is in it, which has to fit there. */
export function openTransferFolder(targetDir: string, bytes: number): { readonly path: string; close(): void } {
  const target = resolve(targetDir);
  const isNew = !existsSync(target);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const dropTarget = (): void => {
    if (isNew && readdirSync(target).length === 0) rmdirSync(target);
  };
  try {
    expectSpace(target, bytes, 'what is in the backup');
    const path = makeStageFolder(realPath(target), bytes, 'the backup');
    return {
      path,
      close: () => {
        dropStageFolder(path);
        dropTarget();
      },
    };
  } catch (err) {
    dropTarget();
    throw err;
  }
}

/** Saves a backup that comes from somewhere else, once all of it is there and it can be opened. */
export async function saveEncryptedHomeBackup(
  pieces: AsyncIterable<Uint8Array>,
  outFile: string,
  passphrase: string,
  onProgress?: BackupProgress,
): Promise<{ readonly path: string; readonly bytes: number; readonly leftOut: readonly LeftOut[] }> {
  let leftOut: readonly LeftOut[] = [];
  async function* counted(): AsyncGenerator<Uint8Array> {
    let done = 0;
    for await (const piece of pieces) {
      yield piece;
      done += piece.byteLength;
      onProgress?.('Receiving the backup', done);
    }
  }
  const saved = await writeBackupFile(outFile, counted(), async (path) => {
    ({ leftOut } = await checkEncryptedHomeBackup(path, passphrase, onProgress));
  });
  return { ...saved, leftOut };
}

const SMALL_FILE_BYTES = 1024 * 1024;

/** Writes one file of a backup. It is not in safety then: that takes far less time for all of them together, see `syncTree`. */
async function writeEntry(path: string, entry: UnpackedEntry, onWritten: (bytes: number) => void): Promise<void> {
  if (entry.size <= SMALL_FILE_BYTES) {
    const data = await entry.whole();
    // With thousands of small files, waiting for each would take longer than writing it.
    writeFileSync(path, data, { mode: entry.mode, flag: 'wx' });
    return onWritten(data.byteLength);
  }
  const file = await open(path, 'wx', entry.mode);
  try {
    for await (const piece of entry.pieces()) {
      await writeFully(file, piece);
      onWritten(piece.byteLength);
    }
  } finally {
    await file.close();
  }
}

interface Unpacked {
  readonly leftOut: readonly LeftOut[];
  readonly vault: readonly PortableVaultEntry[];
  readonly restoredDatabases: readonly string[];
  readonly restoredFiles: readonly string[];
}

function parseVault(data: Buffer): readonly PortableVaultEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString('utf8'));
  } catch {
    throw new Error('Invalid portable vault JSON inside backup archive');
  } finally {
    zeroBuffer(data);
  }
  const { success, data: vault, error } = PortableVaultSchema.safeParse(parsed);
  if (!success) throw new Error(`Invalid portable vault payload: ${error.message}`);
  return vault.entries;
}

/** Unpacks a backup that has been checked into the empty folder `into`. */
async function unpack(
  backup: SealedBackup, packedSize: number, into: string, signal: AbortSignal | undefined, onProgress: BackupProgress | undefined,
): Promise<Unpacked> {
  let manifest = ManifestSchema.parse({});
  let vault: readonly PortableVaultEntry[] = [];
  const restoredDatabases: string[] = [];
  const restoredFiles: string[] = [];
  const pace = new Pace();
  let done = 0;
  const onWritten = (written: number): void => {
    signal?.throwIfAborted();
    done += written;
    onProgress?.('Unpacking the backup', done, manifest.bytes ?? packedSize);
  };
  let bytes = 0;
  let isFirst = true;
  try {
    for await (const entry of backup.entries()) {
      signal?.throwIfAborted();
      if (isFirst) {
        isFirst = false;
        const isManifest = entry.path === MANIFEST_ENTRY;
        if (isManifest) manifest = await readManifest(entry);
        expectSpace(into, manifest.bytes ?? packedSize, 'what is in the backup');
        if (isManifest) continue;
      }
      // `manifest.bytes` counts more than the content.
      done += roomForEntry(entry.path, 0);
      bytes += entry.size;
      if (manifest.bytes !== undefined && bytes > manifest.bytes) throw new Error('The backup holds more than it says');
      if (entry.path === VAULT_ENTRY) {
        vault = parseVault(await entry.whole());
        continue;
      }
      if (!entry.path.startsWith('home/')) throw new Error(`Refused unexpected top-level entry in backup archive: "${entry.path}"`);
      const stored = entry.path.slice('home/'.length);
      if (stored.length === 0 || isForbiddenHomePath(stored)) throw new Error(`Refused forbidden home file in backup archive: "${entry.path}"`);
      const name = nameInHome(stored, manifest);
      const path = join(into, ...name.split('/'));
      if (entry.type === 'directory') {
        mkdirSync(path, { recursive: true, mode: 0o700 });
        continue;
      }
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      await writeEntry(path, entry, onWritten);
      if (pace.isDue()) await pace.rest();
      (LIVE_DATABASES.some((database) => database === name) ? restoredDatabases : restoredFiles).push(name);
    }
  } catch (err) {
    throw saidPlainly(err, into);
  }
  makeLinks(into, manifest);
  return { leftOut: [...manifest.leftOut, ...notWholeIn(backup)], vault, restoredDatabases, restoredFiles };
}

/**
 * What is beside the databases of the home folder and goes with them: what SQLite has there, the copies from before an
 * update, and what a version that was undone has left. Another database would be mixed up with it.
 */
function besideDatabases(homeDir: string, isNew: (name: string) => boolean): readonly string[] {
  return readdirSync(homeDir).filter((name) => {
    const [, database, sidecar] = /^((?:goodvibes|decisions|usage)\.db)(?:(-wal|-shm|-journal)|\.from-[\w.-]+|\.rollback-backup[\w.-]*)$/.exec(name) ?? [];
    if (database === undefined || isNew(name)) return false;
    // What SQLite has beside one that is replaced goes with the replacement.
    return isNew(database) ? sidecar === undefined : REPLACED_HOME_FILES.includes(database);
  });
}

/** Throws when a backup can't go into a folder, e.g. because there is something in it that would be lost. */
export function checkImportTarget(targetDir: string, force: boolean): void {
  const target = resolve(targetDir);
  const there = assertNotSymlinkIfExists(target);
  if (!there) return;
  if (!there.isDirectory()) throw new Error(`Backup import target "${target}" exists and is not a directory`);
  finishHomeReplacement(target);
  // What a transfer that was cut off has left does not count, and neither does the one that goes on.
  if (!force && readdirSync(target).some((name) => !isStageFolder(name))) {
    throw new Error(`There is data in "${target}" already. To replace it with the data from the backup, add --force. Nothing was changed.`);
  }
}

/**
 * Import a portable AEAD-encrypted GoodVibes v4 backup (`.gvbackup`) into `targetDir`.
 */
export async function importEncryptedHomeBackup(
  opts: ImportEncryptedHomeBackupOptions,
): Promise<ImportEncryptedHomeBackupResult> {
  if (typeof opts.passphrase !== 'string' || opts.passphrase.length === 0) {
    throw new Error('Backup passphrase must be a non-empty string');
  }
  if (opts.mode !== 'migrate' && opts.mode !== 'clone') {
    throw new Error(`Invalid backup import mode "${String(opts.mode)}" (expected "migrate" or "clone")`);
  }

  const resolvedTargetDir = resolve(opts.targetDir);

  const wasThere = existsSync(resolvedTargetDir);
  checkImportTarget(resolvedTargetDir, opts.force === true);

  const sOpts = opts.secretsStoreOptions;
  const keychain = sOpts?.asyncKeychain ?? sOpts?.keychain ?? createPlatformAsyncOsKeychainBackend({
    dataDir: resolvedTargetDir,
    runner: sOpts?.asyncKeychainRunner ?? sOpts?.keychainRunner,
    ...(sOpts?.platform !== undefined ? { platform: sOpts.platform } : {}),
    ...(sOpts?.env !== undefined ? { env: sOpts.env } : {}),
  });
  if (
    opts.force === true
    && !(sOpts?.asyncKeychain || sOpts?.keychain || sOpts?.asyncKeychainRunner || sOpts?.keychainRunner)
    && opts.keyStorage !== 'file'
    && existsSync(join(resolvedTargetDir, 'secrets.key.meta'))
  ) {
    throw new Error(
      `Cannot force-overwrite keychain-backed vault in "${resolvedTargetDir}" without an OS keychain backend or runner (provide secretsStoreOptions.keychainRunner/asyncKeychainRunner, or set keyStorage: "file" explicitly).`,
    );
  }
  const isKeychainEnforced = resolveKeyStorageMode({ keyStorage: opts.keyStorage, env: sOpts?.env }) === 'keychain';
  if (isKeychainEnforced && !(await keychain?.isAvailable())) {
    throw new Error('OS keychain is unavailable while keyStorage="keychain" is enforced. Nothing has been changed.');
  }

  const backup = await SealedBackup.open(resolve(opts.inFile), opts.passphrase);
  let isPreparing = false;
  try {
    // 1. All of it is checked before anything is unpacked
    const packedSize = await backup.check((done, all) => {
      opts.signal?.throwIfAborted();
      opts.onProgress?.('Checking the backup', done, all);
    });

    // 2. Write the new files into a private folder inside targetDir. Until step 5 nothing of the old data is touched.
    ensurePrivateDirectory(resolvedTargetDir);
    isPreparing = true;
    const stagedHomeDir = prepareHomeReplacement(resolvedTargetDir);
    const { leftOut, vault, restoredDatabases, restoredFiles } = await unpack(backup, packedSize, stagedHomeDir, opts.signal, opts.onProgress);
    const isNew = (name: string): boolean => existsSync(join(stagedHomeDir, name));

    // 3. Make the databases ready for this computer
    let main: PreparedMainDatabase = {
      newRuntimeEpoch: 0, outboxQuarantined: 0, droppedVec0Tables: [], rebuiltFtsTables: [], clearedHostBoundTables: [],
    };
    try {
      const now = Date.now();
      const isClone = opts.mode === 'clone';
      const isWorkingOn = (name: string): string => {
        opts.onProgress?.(`Making ${name} ready`);
        return join(stagedHomeDir, name);
      };
      if (isNew('goodvibes.db')) {
        const path = isWorkingOn('goodvibes.db');
        await opts.checkDatabase?.(path);
        main = await inThread(['prepare', { path, isClone, now }], opts.signal, opts.onProgress);
      }
      for (const name of readdirSync(stagedHomeDir)) {
        if (name.startsWith('goodvibes.db.') && isKeptDatabase(name) && !/-(?:wal|shm|journal)$/.test(name)) {
          await inThread(['prepareKept', { path: isWorkingOn(name), isClone, now }], opts.signal);
        }
      }
    } catch (err) {
      throw saidPlainly(err, stagedHomeDir);
    }

    // 4. Filter host-bound cryptographic identities in clone mode, then mint a fresh local
    //    32-byte master key & re-encrypt all imported secrets beside the other new files.
    const isStripped = ({ key }: PortableVaultEntry): boolean => opts.mode === 'clone' && isCloneModeExcludedVaultKey(key);
    const entriesToImport = vault.filter((entry) => !isStripped(entry));
    if (entriesToImport.length > 0) {
      // The key goes into `secrets.key`, where every service can read it. One that has an OS keychain moves it there itself.
      const newVault = new EncryptedSecretsStore(stagedHomeDir, { keyStorage: 'file' });
      try {
        newVault.putFromBackup(entriesToImport);
      } finally {
        newVault.dispose();
      }
      rmSync(join(stagedHomeDir, 'secrets.lock.sqlite'), { force: true });
    }
    opts.onProgress?.('Writing everything out to the disk');
    try {
      await inThread(['sync', { folder: stagedHomeDir }], opts.signal);
    } catch (err) {
      throw saidPlainly(err, stagedHomeDir);
    }

    // 5. Everything is there and in safety: replace the old data in one step
    commitHomeReplacement(resolvedTargetDir, [
      ...REPLACED_HOME_FILES.filter((name) => !isNew(name)),
      ...besideDatabases(resolvedTargetDir, isNew),
    ], wholeFoldersIn(stagedHomeDir));

    if (opts.force === true && !hasVaultSetAside(resolvedTargetDir)) {
      // The key of the vault that was replaced is of no more use in the OS keychain.
      try {
        if (await keychain?.isAvailable()) await keychain?.deleteMasterKey();
      } catch {
        // Best-effort: the vault does not refer to it any more
      }
    }
    if (isKeychainEnforced && entriesToImport.length > 0) {
      (await EncryptedSecretsStore.open(resolvedTargetDir, { ...sOpts, keyStorage: 'keychain' })).dispose();
    }

    return {
      targetDir: resolvedTargetDir,
      mode: opts.mode,
      secretsImported: entriesToImport.length,
      strippedHostBoundVaultKeys: vault.filter(isStripped).map(({ key }) => key),
      restoredDatabases,
      restoredFiles,
      ...main,
      leftOut,
    };
  } finally {
    await backup.close();
    if (isPreparing) {
      try {
        dropHomeReplacement(resolvedTargetDir);
        if (!wasThere && readdirSync(resolvedTargetDir).length === 0) rmdirSync(resolvedTargetDir);
      } catch { /* the next one to claim the folder drops it */ }
    }
  }
}
