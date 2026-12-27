import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  CLONE_MODE_HOST_BOUND_TABLES,
  EncryptedSecretsStore,
  exportEncryptedHomeBackup,
  GVBACKUP_FORMAT_VERSION,
  GVBACKUP_MAGIC,
  importEncryptedHomeBackup,
  MemoryKeychainBackend,
} from './index.ts';

const TEST_KDF_N = 1_024;
const tempDirs: string[] = [];

function makePrivateTempDir(prefix = 'gv-backup-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function buildRawTarHeader(opts: {
  readonly name: string;
  readonly size: number;
  readonly typeflag: string;
  readonly linkname?: string | undefined;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(opts.name, 0, 100, 'utf8');
  header.write('0000600\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${opts.size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(opts.typeflag, 156, 1, 'ascii');
  if (opts.linkname) {
    header.write(opts.linkname, 157, 100, 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function craftEncryptedArchiveFromRawTar(tarBytes: Buffer, passphrase: string): Buffer {
  const gzipped = gzipSync(tarBytes);
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const headerObj = {
    version: GVBACKUP_FORMAT_VERSION,
    format: 'gvbackup',
    kdf: {
      algorithm: 'scrypt',
      N: TEST_KDF_N,
      r: 8,
      p: 1,
      keyLen: 32,
      saltB64: salt.toString('base64'),
    },
    cipher: {
      algorithm: 'aes-256-gcm',
      ivB64: iv.toString('base64'),
    },
    compression: 'gzip',
    createdAt: Date.now(),
  };
  const headerJsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerJsonBuf.byteLength, 0);
  const aad = Buffer.concat([Buffer.from(GVBACKUP_MAGIC, 'ascii'), lenBuf, headerJsonBuf]);
  const key = scryptSync(passphrase, salt, 32, { N: TEST_KDF_N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(gzipped), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([aad, ciphertext, tag]);
}

function seedSampleHome(homeDir: string): {
  readonly origClusterNodeId: string;
  readonly rawSecretValue: string;
  readonly opRefValue: string;
  readonly internalRefValue: string;
} {
  const now = 1_755_000_000_000;
  const rawSecretValue = 'synthetic-secret-value-zeta-987654321';
  const opRefValue = 'op://Engineering/SyntheticItem/credential';
  const internalRefValue = 'secret://PRIMARY_DEMO_SECRET';
  const origClusterNodeId = '11111111-2222-4333-8444-555555555555';

  // Seed secrets vault (file storage so we can inspect master key bytes too)
  const store = new EncryptedSecretsStore(homeDir, { keyStorage: 'file' });
  store.set('PRIMARY_DEMO_SECRET', rawSecretValue, 'daemon-needed');
  store.set('OP_REF_DEMO', opRefValue, 'daemon-needed');
  store.set('ALIAS_REF_DEMO', internalRefValue, 'surface-local');
  store.dispose();

  // Seed goodvibes.db with core tables, outbox, FTS base tables, vec0 shadows, cluster identity & 11 host-bound tables
  const gdb = new Database(join(homeDir, 'goodvibes.db'));
  gdb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE runtime_meta (
      key TEXT PRIMARY KEY,
      value_int INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO runtime_meta (key, value_int, updated_at) VALUES ('runtime_epoch', 7, ${now});
    INSERT INTO runtime_meta (key, value_int, updated_at) VALUES ('messages_fts_backfilled', 1, ${now});

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      active_turn_id TEXT,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO sessions (id, title, status, active_turn_id, updated_at)
    VALUES ('sess_1', 'Migration Test', 'running', 'turn_9', ${now});

    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      delivery_state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO messages (id, session_id, role, content, delivery_state, updated_at)
    VALUES ('m1', 'sess_1', 'assistant', 'Portable encrypted backup astrophysics note', 'settled', ${now});

    CREATE TABLE outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      replay_class TEXT NOT NULL,
      owner_epoch INTEGER,
      status TEXT NOT NULL,
      last_error TEXT
    );
    INSERT INTO outbox (kind, replay_class, owner_epoch, status) VALUES ('send_payment', 'process_bound', 15, 'running');
    INSERT INTO outbox (kind, replay_class, owner_epoch, status) VALUES ('sync_ui', 'replay_safe', 15, 'running');
    INSERT INTO outbox (kind, replay_class, owner_epoch, status) VALUES ('old_job', 'process_bound', 2, 'done');

    CREATE TABLE mod_memories (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL
    );
    INSERT INTO mod_memories (id, title, content, tags_json)
    VALUES ('mem_1', 'Backup Memory', 'Cross-platform FTS rebuild verification', '["ops"]');

    CREATE TABLE mod_knowledge_nodes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      slug TEXT NOT NULL
    );
    INSERT INTO mod_knowledge_nodes (id, title, body, slug)
    VALUES ('kn_1', 'Backup Knowledge', 'Portable sqlite vector shadow stripping', 'backup-kn');

    -- Simulated platform-bound vec0 shadow tables (must be stripped on import for cross-OS portability)
    CREATE TABLE mod_memory_vec0_chunks (chunk_id INTEGER PRIMARY KEY, blob_data BLOB);
    INSERT INTO mod_memory_vec0_chunks (chunk_id, blob_data) VALUES (1, X'cafebabe');
    CREATE TABLE mod_knowledge_vec0_info (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO mod_knowledge_vec0_info (key, value) VALUES ('dims', '384');

    CREATE TABLE mod_cluster_identity (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      node_id TEXT NOT NULL,
      label TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO mod_cluster_identity (singleton, node_id, label, created_at)
    VALUES (1, '${origClusterNodeId}', 'primary-node', ${now});
  `);
  for (const tbl of CLONE_MODE_HOST_BOUND_TABLES) {
    gdb.exec(`
      CREATE TABLE ${tbl} (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      INSERT INTO ${tbl} (id, payload) VALUES ('row_${tbl}', 'bound-state');
    `);
  }
  gdb.close();

  // Seed decisions.db
  const ddb = new Database(join(homeDir, 'decisions.db'));
  ddb.exec(`
    CREATE TABLE decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, rule TEXT NOT NULL);
    INSERT INTO decisions (rule) VALUES ('allow:read_file');
  `);
  ddb.close();

  // Seed durable home files & directories
  writeFileSync(join(homeDir, 'providers.json'), JSON.stringify({ defaultProvider: 'openai' }), { mode: 0o600 });
  writeFileSync(join(homeDir, 'keybindings.json'), JSON.stringify({ submit: 'Enter' }), { mode: 0o600 });
  mkdirSync(join(homeDir, 'skills', 'deploy'), { recursive: true, mode: 0o700 });
  writeFileSync(join(homeDir, 'skills', 'deploy', 'SKILL.md'), '# Deploy Skill\n', { mode: 0o600 });
  mkdirSync(join(homeDir, 'code-indexes'), { recursive: true, mode: 0o700 });
  writeFileSync(join(homeDir, 'code-indexes', 'repo.idx'), 'index-blob', { mode: 0o600 });

  // Seed host-local excluded files/dirs that MUST NEVER be exported
  writeFileSync(join(homeDir, 'daemon.json'), JSON.stringify({ port: 4444 }), { mode: 0o600 });
  writeFileSync(join(homeDir, 'lifecycle.json'), JSON.stringify({ pid: 12345 }), { mode: 0o600 });
  mkdirSync(join(homeDir, 'cache'), { recursive: true, mode: 0o700 });
  writeFileSync(join(homeDir, 'cache', 'temp.bin'), 'cached-junk', { mode: 0o600 });
  mkdirSync(join(homeDir, 'backups'), { recursive: true, mode: 0o700 });
  writeFileSync(join(homeDir, 'backups', 'old.gvbackup'), 'nested-backup', { mode: 0o600 });

  return { origClusterNodeId, rawSecretValue, opRefValue, internalRefValue };
}

describe('Encrypted Home Backup & Import', () => {
  test('never leaks plaintext secrets or raw master keys in .gvbackup and round-trips cross-directory with fresh master key', async () => {
    const srcHome = makePrivateTempDir('gv-bk-src-');
    const outDir = makePrivateTempDir('gv-bk-out-');
    const dstMigrate = makePrivateTempDir('gv-bk-migrate-');
    const outFile = join(outDir, 'home.gvbackup');
    const passphrase = 'correct-horse-battery-staple-test';

    const seeded = seedSampleHome(srcHome);
    // A token whose address was changed afterwards.
    const srcStore = new EncryptedSecretsStore(srcHome, { keyStorage: 'file' });
    srcStore.setAll({ LINEAR_API_KEY: 'linear-demo', LINEAR_API_URL: 'https://one.example.test/graphql' });
    srcStore.setAll({ LINEAR_API_URL: 'https://two.example.test/graphql' });
    srcStore.dispose();
    const srcMasterKeyHex = readFileSync(join(srcHome, 'secrets.key'), 'utf8').trim();
    const srcMasterKeyRaw = Buffer.from(srcMasterKeyHex, 'hex');

    const exportRes = await exportEncryptedHomeBackup({
      dataDir: srcHome,
      outFile,
      passphrase,
      secretsStoreOptions: { keyStorage: 'file' },
      kdfN: TEST_KDF_N,
    });

    expect(exportRes.secretsExported).toBe(5);
    expect(exportRes.includedDatabases).toEqual(['goodvibes.db', 'decisions.db']);
    expect(exportRes.includedFiles).toContain('providers.json');
    expect(exportRes.includedFiles).toContain('keybindings.json');
    expect(exportRes.includedFiles).toContain('skills/deploy/SKILL.md');
    expect(exportRes.includedFiles).not.toContain('code-indexes/repo.idx');
    expect(exportRes.outboxQuarantined).toBe(1);

    if (process.platform !== 'win32') {
      expect(statSync(outFile).mode & 0o777).toBe(0o600);
    }

    // Zero plaintext secret values or raw master key material anywhere in .gvbackup bytes!
    const archiveBytes = readFileSync(outFile);
    expect(archiveBytes.subarray(0, 8).toString('ascii')).toBe(GVBACKUP_MAGIC);
    expect(archiveBytes.includes(Buffer.from(seeded.rawSecretValue, 'utf8'))).toBe(false);
    expect(archiveBytes.includes(Buffer.from(seeded.opRefValue, 'utf8'))).toBe(false);
    expect(archiveBytes.includes(Buffer.from(srcMasterKeyHex, 'utf8'))).toBe(false);
    expect(archiveBytes.includes(srcMasterKeyRaw)).toBe(false);

    // Import in migrate mode into a brand-new directory
    const importRes = await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstMigrate,
      passphrase,
      mode: 'migrate',
      keyStorage: 'file',
    });

    expect(importRes.secretsImported).toBe(5);
    expect(importRes.restoredDatabases).toEqual(['goodvibes.db', 'decisions.db']);
    expect(importRes.droppedVec0Tables).toContain('mod_memory_vec0_chunks');
    expect(importRes.droppedVec0Tables).toContain('mod_knowledge_vec0_info');
    expect(importRes.rebuiltFtsTables).toContain('messages_fts');
    expect(importRes.rebuiltFtsTables).toContain('mod_memories_fts');
    expect(importRes.rebuiltFtsTables).toContain('mod_knowledge_fts');
    expect(importRes.clearedHostBoundTables).toEqual([]);
    expect(importRes.rotatedClusterNodeId).toBeUndefined();
    expect(importRes.newRuntimeEpoch).toBeGreaterThan(7);

    // Brand-new master key was minted on target!
    const dstMasterKeyHex = readFileSync(join(dstMigrate, 'secrets.key'), 'utf8').trim();
    expect(dstMasterKeyHex).not.toBe(srcMasterKeyHex);

    // All secrets decrypt identically under the brand-new target master key (preserving op:// & secret:// refs)
    const targetStore = await EncryptedSecretsStore.open(dstMigrate, { keyStorage: 'file' });
    try {
      expect(targetStore.get('PRIMARY_DEMO_SECRET')).toBe(seeded.rawSecretValue);
      expect(targetStore.get('OP_REF_DEMO')).toBe(seeded.opRefValue);
      expect(targetStore.get('ALIAS_REF_DEMO')).toBe(seeded.internalRefValue);
      expect([targetStore.get('LINEAR_API_KEY'), targetStore.savedFor('LINEAR_API_KEY')]).toEqual(['linear-demo', 'https://one.example.test']);
    } finally {
      targetStore.dispose();
    }

    // Excluded host-local files were NOT copied
    expect(existsSync(join(dstMigrate, 'daemon.json'))).toBe(false);
    expect(existsSync(join(dstMigrate, 'lifecycle.json'))).toBe(false);
    expect(existsSync(join(dstMigrate, 'cache'))).toBe(false);
    expect(existsSync(join(dstMigrate, 'backups'))).toBe(false);
    expect(existsSync(join(dstMigrate, 'code-indexes'))).toBe(false);

    // Durable files were restored
    expect(JSON.parse(readFileSync(join(dstMigrate, 'providers.json'), 'utf8'))).toEqual({ defaultProvider: 'openai' });
    expect(readFileSync(join(dstMigrate, 'skills', 'deploy', 'SKILL.md'), 'utf8')).toBe('# Deploy Skill\n');

    // Verify goodvibes.db state in migrate mode (identity & paired devices preserved, vec0 stripped, FTS5 searchable, outbox quarantined)
    const gdb = new Database(join(dstMigrate, 'goodvibes.db'));
    try {
      expect(gdb.query<{ node_id: string }, []>('SELECT node_id FROM mod_cluster_identity WHERE singleton = 1').get()?.node_id).toBe(
        seeded.origClusterNodeId,
      );
      for (const tbl of CLONE_MODE_HOST_BOUND_TABLES) {
        const cnt = gdb.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${tbl}"`).get()?.c ?? 0;
        expect(cnt).toBe(1);
      }
      expect(gdb.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE '%_vec0%'").all()).toEqual([]);
      expect(
        gdb.query<{ message_id: string }, [string]>('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?').all('astrophysics'),
      ).toEqual([{ message_id: 'm1' }]);
      expect(
        gdb.query<{ id: string }, [string]>('SELECT m.id FROM mod_memories_fts f JOIN mod_memories m ON m.rowid = f.rowid WHERE mod_memories_fts MATCH ?').all('rebuild'),
      ).toEqual([{ id: 'mem_1' }]);
      expect(
        gdb.query<{ id: string }, [string]>('SELECT k.id FROM mod_knowledge_fts f JOIN mod_knowledge_nodes k ON k.rowid = f.rowid WHERE mod_knowledge_fts MATCH ?').all('stripping'),
      ).toEqual([{ id: 'kn_1' }]);

      const outbox = gdb
        .query<{ kind: string; status: string; owner_epoch: number | null }, []>('SELECT kind, status, owner_epoch FROM outbox ORDER BY kind ASC')
        .all();
      expect(outbox).toEqual([
        { kind: 'send_payment', status: 'unknown', owner_epoch: null },
        { kind: 'sync_ui', status: 'pending', owner_epoch: null },
      ]);
    } finally {
      gdb.close();
    }

    // Verify decisions.db restored
    const ddb = new Database(join(dstMigrate, 'decisions.db'));
    try {
      expect(ddb.query<{ rule: string }, []>('SELECT rule FROM decisions').all()).toEqual([{ rule: 'allow:read_file' }]);
    } finally {
      ddb.close();
    }
  });

  test('plugins, their home folders and skills go along whole, whatever their files are called, and what is left out is named', async () => {
    const root = makePrivateTempDir('gv-bk-plugins-');
    const from = join(root, 'from');
    const to = join(root, 'to');
    const outFile = join(root, 'home.gvbackup');
    const passphrase = 'plugins-test-phrase';
    const put = (home: string, path: string, text: string, mode = 0o600): void => {
      mkdirSync(join(home, path, '..'), { recursive: true });
      writeFileSync(join(home, path), text, { mode });
    };
    const home = 'plugin-homes/plugin-notes%40mine';
    put(from, `${home}/.local/bin/tool`, '#!/bin/sh\n', 0o755);
    put(from, `${home}/Notes/Prüfung.txt`, 'mine');
    put(from, `${home}/.cache/again`, 'again');
    put(from, `${home}/build/CACHEDIR.TAG`, '');
    put(from, `${home}/build/out`, 'again');
    mkdirSync(join(from, home, 'empty'));
    symlinkSync(join(from, home, '.local/bin/tool'), join(from, home, 'run'));
    symlinkSync('/nowhere/else', join(from, home, 'away'));
    for (let i = 0; i <= 5_000; i += 1) put(from, `plugin-homes/hook-pack-large/${i}`, '');
    put(from, 'ecosystem/plugins/machines/schemas/daemon.json', '{}');
    put(from, 'skills/release/templates/owner.md', 'owner');
    symlinkSync('templates/owner.md', join(from, 'skills/release/latest.md'));
    symlinkSync('/nowhere/else', join(from, 'skills/release/away.md'));
    // What agents have not committed yet, a file from a mail that the user has changed, and a sign-in of the agent's browser
    put(from, 'worktrees/subagent-1/src/new.ts', 'not committed');
    put(from, 'worktrees/subagent-1/node_modules/left/index.js', 'again');
    symlinkSync('/nowhere/else', join(from, 'worktrees/subagent-1/shared'));
    const cutOff = 'opened-files/file_1/Offer.docx.goodvibes.tmp.4321.0123456789ab';
    put(from, 'opened-files/file_1/Offer.docx', 'changed');
    put(from, cutOff, 'cha');
    const profile = 'browser/profiles/default';
    put(from, `${profile}/Default/Cookies`, 'signed in');
    put(from, `${profile}/Default/Code Cache/js/1`, 'again');
    symlinkSync('computer-1234', join(from, profile, 'SingletonLock'));
    // What GoodVibes was saving when it ended, for a file that isn't there any more
    const unfinished = 'file-changes/4321-1-AbCdEf/new';
    put(from, unfinished, 'all of it');
    put(from, 'notes.txt', 'mine');
    put(to, `${home}/Notes/old.txt`, 'old');
    symlinkSync('/nowhere', join(to, home, 'run'));
    put(to, 'skills/release/templates/former.md', 'old');

    const exported = await exportEncryptedHomeBackup({ dataDir: from, outFile, passphrase, secretsStoreOptions: { keyStorage: 'file' }, kdfN: TEST_KDF_N });
    expect(exported.leftOut).toEqual([
      { path: `${profile}/Default/Code Cache`, reason: 'it is a cache' },
      { path: 'notes.txt', reason: 'GoodVibes does not know it' },
      { path: cutOff, reason: 'it was cut off before it was whole' },
      { path: `${home}/.cache`, reason: 'it is a cache' },
      { path: `${home}/build`, reason: 'it is a cache' },
      { path: 'skills/release/away.md', reason: 'it is a link to "/nowhere/else", which is somewhere else' },
      { path: 'worktrees/subagent-1/node_modules', reason: 'package managers fill it again' },
    ]);
    const imported = await importEncryptedHomeBackup({ inFile: outFile, targetDir: to, passphrase, mode: 'migrate', force: true, keyStorage: 'file' });
    expect(imported.leftOut).toEqual(exported.leftOut);
    expect(readdirSync(join(to, 'plugin-homes/hook-pack-large'))).toHaveLength(5_001);
    expect(readFileSync(join(to, 'ecosystem/plugins/machines/schemas/daemon.json'), 'utf8')).toBe('{}');
    expect(readFileSync(join(to, unfinished), 'utf8')).toBe('all of it');
    expect(readdirSync(join(to, 'skills'), { recursive: true }).map(String).sort()).toEqual([
      'release', 'release/latest.md', 'release/templates', 'release/templates/owner.md',
    ]);
    expect(readFileSync(join(to, 'skills/release/latest.md'), 'utf8')).toBe('owner');
    expect(readdirSync(join(to, home), { recursive: true }).map(String).sort()).toEqual([
      '.local', '.local/bin', '.local/bin/tool', 'Notes', 'Notes/Prüfung.txt', 'away', 'empty', 'run',
    ]);
    expect(readFileSync(join(to, home, 'Notes/Prüfung.txt'), 'utf8')).toBe('mine');
    expect(statSync(join(to, home, '.local/bin/tool')).mode & 0o777).toBe(0o700);
    expect([readlinkSync(join(to, home, 'run')), readlinkSync(join(to, home, 'away'))]).toEqual(['.local/bin/tool', '/nowhere/else']);
    expect(readFileSync(join(to, 'worktrees/subagent-1/src/new.ts'), 'utf8')).toBe('not committed');
    expect(readlinkSync(join(to, 'worktrees/subagent-1/shared'))).toBe('/nowhere/else');
    expect(readFileSync(join(to, 'opened-files/file_1/Offer.docx'), 'utf8')).toBe('changed');
    expect(readdirSync(join(to, profile), { recursive: true }).map(String).sort()).toEqual(['Default', 'Default/Cookies']);
  });

  test('mode="clone" rotates mod_cluster_identity.node_id, clears all 11 host-bound tables, and binds secrets to target OS keychain', async () => {
    const srcHome = makePrivateTempDir('gv-bk-clone-src-');
    const outDir = makePrivateTempDir('gv-bk-clone-out-');
    const dstClone = makePrivateTempDir('gv-bk-clone-dst-');
    const outFile = join(outDir, 'clone.gvbackup');
    const passphrase = 'clone-passphrase-test';

    const seeded = seedSampleHome(srcHome);
    await exportEncryptedHomeBackup({
      dataDir: srcHome,
      outFile,
      passphrase,
      includeCodeIndexes: true,
      secretsStoreOptions: { keyStorage: 'file' },
      kdfN: TEST_KDF_N,
    });

    const targetKeychain = new MemoryKeychainBackend();
    const res = await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstClone,
      passphrase,
      mode: 'clone',
      keyStorage: 'keychain',
      secretsStoreOptions: { keychain: targetKeychain },
    });

    expect(res.mode).toBe('clone');
    expect(res.rotatedClusterNodeId).toBeDefined();
    expect(res.rotatedClusterNodeId).not.toBe(seeded.origClusterNodeId);
    expect(res.clearedHostBoundTables).toEqual([...CLONE_MODE_HOST_BOUND_TABLES]);
    expect(existsSync(join(dstClone, 'code-indexes', 'repo.idx'))).toBe(true);
    // Keychain storage was used on target (no plaintext secrets.key written!)
    expect(existsSync(join(dstClone, 'secrets.key'))).toBe(false);
    expect(existsSync(join(dstClone, 'secrets.key.meta'))).toBe(true);

    const store = await EncryptedSecretsStore.open(dstClone, {
      keyStorage: 'keychain',
      keychain: targetKeychain,
    });
    try {
      expect(store.get('PRIMARY_DEMO_SECRET')).toBe(seeded.rawSecretValue);
    } finally {
      store.dispose();
    }

    const gdb = new Database(join(dstClone, 'goodvibes.db'));
    try {
      const nodeId = gdb.query<{ node_id: string }, []>('SELECT node_id FROM mod_cluster_identity WHERE singleton = 1').get()?.node_id;
      expect(nodeId).toBe(res.rotatedClusterNodeId);
      expect(nodeId).not.toBe(seeded.origClusterNodeId);
      for (const tbl of CLONE_MODE_HOST_BOUND_TABLES) {
        const cnt = gdb.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM "${tbl}"`).get()?.c ?? -1;
        expect(cnt).toBe(0);
      }
    } finally {
      gdb.close();
    }
  });

  test('fails closed on tampered ciphertext, tampered header AAD, wrong passphrase, tar-slip, symlinks, and non-empty target without force', async () => {
    const srcHome = makePrivateTempDir('gv-bk-adv-src-');
    const outDir = makePrivateTempDir('gv-bk-adv-out-');
    const outFile = join(outDir, 'valid.gvbackup');
    const passphrase = 'adversarial-passphrase';

    seedSampleHome(srcHome);
    await exportEncryptedHomeBackup({
      dataDir: srcHome,
      outFile,
      passphrase,
      secretsStoreOptions: { keyStorage: 'file' },
      kdfN: TEST_KDF_N,
    });

    // 1. Wrong passphrase fails closed
    await expect(
      importEncryptedHomeBackup({
        inFile: outFile,
        targetDir: makePrivateTempDir('gv-bk-wrongpw-'),
        passphrase: 'totally-wrong-passphrase',
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/authentication failed/i);

    // 2. Tampered ciphertext (1-bit flip) fails closed
    const validBytes = readFileSync(outFile);
    const tamperedCipher = Buffer.from(validBytes);
    const flipIdx = tamperedCipher.byteLength - 20;
    tamperedCipher[flipIdx] = (tamperedCipher[flipIdx] ?? 0) ^ 0x01;
    const tamperedCipherPath = join(outDir, 'tampered-cipher.gvbackup');
    writeFileSync(tamperedCipherPath, tamperedCipher, { mode: 0o600 });
    await expect(
      importEncryptedHomeBackup({
        inFile: tamperedCipherPath,
        targetDir: makePrivateTempDir('gv-bk-tamper1-'),
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/authentication failed/i);

    // 3. Tampered header AAD fails closed
    const tamperedHeader = Buffer.from(validBytes);
    const idx = tamperedHeader.indexOf(Buffer.from('"createdAt"', 'utf8'));
    expect(idx).toBeGreaterThan(12);
    // Flip a digit in createdAt inside the JSON header (keeps valid JSON while breaking AAD)
    const colonIdx = tamperedHeader.indexOf(0x3a, idx);
    tamperedHeader[colonIdx + 2] = tamperedHeader[colonIdx + 2] === 0x30 ? 0x31 : 0x30;
    const tamperedHeaderPath = join(outDir, 'tampered-header.gvbackup');
    writeFileSync(tamperedHeaderPath, tamperedHeader, { mode: 0o600 });
    await expect(
      importEncryptedHomeBackup({
        inFile: tamperedHeaderPath,
        targetDir: makePrivateTempDir('gv-bk-tamper2-'),
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/authentication failed/i);

    // 4. Tar-slip (`../evil.txt`) inside validly encrypted archive fails closed
    const evilPayload = Buffer.from('pwned', 'utf8');
    const evilPadded = Buffer.concat([evilPayload, Buffer.alloc(512 - evilPayload.byteLength, 0)]);
    const tarSlipBytes = Buffer.concat([
      buildRawTarHeader({ name: '../evil.txt', size: evilPayload.byteLength, typeflag: '0' }),
      evilPadded,
      Buffer.alloc(1024, 0),
    ]);
    const tarSlipPath = join(outDir, 'tar-slip.gvbackup');
    writeFileSync(tarSlipPath, craftEncryptedArchiveFromRawTar(tarSlipBytes, passphrase), { mode: 0o600 });
    const slipTarget = makePrivateTempDir('gv-bk-slip-');
    await expect(
      importEncryptedHomeBackup({
        inFile: tarSlipPath,
        targetDir: slipTarget,
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/unsafe path segment/i);
    expect(existsSync(join(slipTarget, '..', 'evil.txt'))).toBe(false);

    // 5. Symlink entry (`typeflag = '2'`) inside validly encrypted archive fails closed
    const symlinkTar = Buffer.concat([
      buildRawTarHeader({ name: 'home/sneaky', size: 0, typeflag: '2', linkname: '/etc/passwd' }),
      Buffer.alloc(1024, 0),
    ]);
    const symlinkArchivePath = join(outDir, 'symlink.gvbackup');
    writeFileSync(symlinkArchivePath, craftEncryptedArchiveFromRawTar(symlinkTar, passphrase), { mode: 0o600 });
    await expect(
      importEncryptedHomeBackup({
        inFile: symlinkArchivePath,
        targetDir: makePrivateTempDir('gv-bk-sym-'),
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/linkname|disallowed tar entry type/i);

    // 5b. Symlink entry without linkname & hardlink entry fail closed on typeflag
    const bareSymlinkTar = Buffer.concat([
      buildRawTarHeader({ name: 'home/bare-sym', size: 0, typeflag: '2' }),
      Buffer.alloc(1024, 0),
    ]);
    const bareSymPath = join(outDir, 'bare-symlink.gvbackup');
    writeFileSync(bareSymPath, craftEncryptedArchiveFromRawTar(bareSymlinkTar, passphrase), { mode: 0o600 });
    await expect(
      importEncryptedHomeBackup({
        inFile: bareSymPath,
        targetDir: makePrivateTempDir('gv-bk-baresym-'),
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/disallowed tar entry type/i);

    const hardlinkTar = Buffer.concat([
      buildRawTarHeader({ name: 'home/bare-hard', size: 0, typeflag: '1' }),
      Buffer.alloc(1024, 0),
    ]);
    const hardlinkPath = join(outDir, 'hardlink.gvbackup');
    writeFileSync(hardlinkPath, craftEncryptedArchiveFromRawTar(hardlinkTar, passphrase), { mode: 0o600 });
    await expect(
      importEncryptedHomeBackup({
        inFile: hardlinkPath,
        targetDir: makePrivateTempDir('gv-bk-hard-'),
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/disallowed tar entry type/i);

    // 6. Non-empty target directory refuses import unless force === true
    const nonEmptyTarget = makePrivateTempDir('gv-bk-nonempty-');
    writeFileSync(join(nonEmptyTarget, 'existing.txt'), 'keep-me', { mode: 0o600 });
    await expect(
      importEncryptedHomeBackup({
        inFile: outFile,
        targetDir: nonEmptyTarget,
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      }),
    ).rejects.toThrow(/There is data in .* already\./);

    // With force: true, import succeeds cleanly
    const forcedRes = await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: nonEmptyTarget,
      passphrase,
      mode: 'migrate',
      force: true,
      keyStorage: 'file',
    });
    expect(forcedRes.secretsImported).toBe(3);

    // An import that cannot go through leaves the old data as it was
    const before = { db: readFileSync(join(nonEmptyTarget, 'goodvibes.db')), key: readFileSync(join(nonEmptyTarget, 'secrets.key'), 'utf8') };
    rmSync(join(nonEmptyTarget, 'providers.json'), { force: true });
    symlinkSync(join(nonEmptyTarget, 'existing.txt'), join(nonEmptyTarget, 'providers.json'));
    const importAgain = (checkDatabase?: () => void): Promise<unknown> => importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: nonEmptyTarget,
      passphrase,
      mode: 'migrate',
      force: true,
      keyStorage: 'file',
      checkDatabase,
    });
    await expect(importAgain()).rejects.toThrow(/providers\.json" is a link and in the way/);
    await expect(importAgain(() => { throw new Error('made by a newer version'); })).rejects.toThrow(/newer version/);
    expect(readFileSync(join(nonEmptyTarget, 'goodvibes.db')).equals(before.db)).toBe(true);
    expect(readFileSync(join(nonEmptyTarget, 'secrets.key'), 'utf8')).toBe(before.key);
    const kept = new EncryptedSecretsStore(nonEmptyTarget, { keyStorage: 'file' });
    expect(kept.list().length).toBe(3);
    kept.dispose();
  });

  test('offline export fails closed when owner.writer.sqlite is locked, while the service that holds the lock can export', async () => {
    const srcHome = makePrivateTempDir('gv-bk-lock-src-');
    const outDir = makePrivateTempDir('gv-bk-lock-out-');
    const dstDir = makePrivateTempDir('gv-bk-lock-dst-');
    const passphrase = 'lock-check-passphrase';

    seedSampleHome(srcHome);

    // Hold writer lock
    const lockDb = new Database(join(srcHome, 'owner.writer.sqlite'));
    lockDb.exec('PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE;');
    try {
      await expect(
        exportEncryptedHomeBackup({
          dataDir: srcHome,
          outFile: join(outDir, 'offline-should-fail.gvbackup'),
          passphrase,
          secretsStoreOptions: { keyStorage: 'file' },
          kdfN: TEST_KDF_N,
        }),
      ).rejects.toThrow('GoodVibes runs with the data in');

      const onlineOut = join(outDir, 'online-ok.gvbackup');
      const expRes = await exportEncryptedHomeBackup({
        dataDir: srcHome,
        outFile: onlineOut,
        passphrase,
        allowWithoutLock: true,
        secretsStoreOptions: { keyStorage: 'file' },
        kdfN: TEST_KDF_N,
      });
      expect(expRes.includedDatabases).toContain('goodvibes.db');

      const impRes = await importEncryptedHomeBackup({
        inFile: onlineOut,
        targetDir: dstDir,
        passphrase,
        mode: 'migrate',
        keyStorage: 'file',
      });
      expect(impRes.restoredDatabases).toContain('goodvibes.db');
      expect(impRes.secretsImported).toBe(3);
    } finally {
      try { lockDb.exec('ROLLBACK;'); } catch { /* ignore */ }
      lockDb.close();
    }
  });

  test('clone mode strips host-bound cryptographic vault identities while preserving user API keys, and migrate mode preserves all', async () => {
    const srcHome = makePrivateTempDir('gv-bk-clone-vault-src-');
    const outDir = makePrivateTempDir('gv-bk-clone-vault-out-');
    const dstClone = makePrivateTempDir('gv-bk-clone-vault-dst-');
    const dstMigrate = makePrivateTempDir('gv-bk-migrate-vault-dst-');
    const outFile = join(outDir, 'vault-identities.gvbackup');
    const passphrase = 'clone-vault-isolation-passphrase';

    const store = new EncryptedSecretsStore(srcHome, { keyStorage: 'file' });
    const openaiVal = ['user', 'openai', 'val', '1'].join('_');
    store.set('OPENAI_API_KEY', openaiVal, 'daemon-needed');
    store.set('GOODVIBES_RELAY_IDENTITY', '{"kty":"EC","d":"host-relay-priv"}', 'daemon-needed');
    store.set('GOODVIBES_CLUSTER_GROUP_MATERIAL', '{"groupKey":"host-cluster-key"}', 'daemon-needed');
    store.set('GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN', 'cf-tunnel-host-token', 'daemon-needed');
    store.set('push.vapid.keypair', '{"privateKey":"host-vapid"}', 'daemon-needed');
    store.set('push.apns.cert', 'host-apns-cert', 'daemon-needed');
    store.set('push.fcm.sa', 'host-fcm-sa', 'daemon-needed');
    store.set('cluster.worker.node1', 'host-worker-tok', 'daemon-needed');
    store.set('peer.alpha', 'host-peer-tok', 'daemon-needed');
    store.dispose();

    await exportEncryptedHomeBackup({
      dataDir: srcHome,
      outFile,
      passphrase,
      secretsStoreOptions: { keyStorage: 'file' },
      kdfN: TEST_KDF_N,
    });

    // Clone mode MUST strip all host-bound vault identities and preserve OPENAI_API_KEY
    const cloneRes = await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstClone,
      passphrase,
      mode: 'clone',
      keyStorage: 'file',
    });
    expect(cloneRes.secretsImported).toBe(1);
    expect(cloneRes.strippedHostBoundVaultKeys).toEqual(
      expect.arrayContaining([
        'GOODVIBES_RELAY_IDENTITY',
        'GOODVIBES_CLUSTER_GROUP_MATERIAL',
        'GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN',
        'push.vapid.keypair',
        'push.apns.cert',
        'push.fcm.sa',
        'cluster.worker.node1',
        'peer.alpha',
      ]),
    );
    const clonedStore = await EncryptedSecretsStore.open(dstClone, { keyStorage: 'file' });
    try {
      expect(clonedStore.get('OPENAI_API_KEY')).toBe(openaiVal);
      expect(clonedStore.has('GOODVIBES_RELAY_IDENTITY')).toBe(false);
      expect(clonedStore.has('GOODVIBES_CLUSTER_GROUP_MATERIAL')).toBe(false);
      expect(clonedStore.has('GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN')).toBe(false);
      expect(clonedStore.has('push.vapid.keypair')).toBe(false);
      expect(clonedStore.has('push.apns.cert')).toBe(false);
      expect(clonedStore.has('cluster.worker.node1')).toBe(false);
      expect(clonedStore.has('peer.alpha')).toBe(false);
    } finally {
      clonedStore.dispose();
    }

    // Migrate mode preserves all 9 entries intact
    const migRes = await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstMigrate,
      passphrase,
      mode: 'migrate',
      keyStorage: 'file',
    });
    expect(migRes.secretsImported).toBe(9);
    expect(migRes.strippedHostBoundVaultKeys).toEqual([]);
  });

  test('force restore of an empty vault deletes any prior OS keychain slot, and SQLite settlement enforces cancelled delivery_state, suspended active_turn_id clearing, non-background fleet_nodes idle, and unknown replay_class quarantine', async () => {
    const srcHome = makePrivateTempDir('gv-bk-settle-src-');
    const outDir = makePrivateTempDir('gv-bk-settle-out-');
    const dstHome = makePrivateTempDir('gv-bk-settle-dst-');
    const outFile = join(outDir, 'settle.gvbackup');
    const passphrase = 'settle-recovery-passphrase';

    // Seed goodvibes.db with streaming message, suspended session with stale active_turn_id,
    // running non-background & background fleet_nodes, and unknown replay_class outbox row; ZERO vault secrets!
    const srcDb = new Database(join(srcHome, 'goodvibes.db'));
    srcDb.exec(`
      CREATE TABLE runtime_meta (key TEXT PRIMARY KEY, value_int INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO runtime_meta (key, value_int, updated_at) VALUES ('runtime_epoch', 3, 1000);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, active_turn_id TEXT, updated_at INTEGER NOT NULL);
      INSERT INTO sessions (id, status, active_turn_id, updated_at) VALUES ('s_run', 'running', 't1', 1000);
      INSERT INTO sessions (id, status, active_turn_id, updated_at) VALUES ('s_susp', 'suspended', 't_stale', 1000);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, content TEXT NOT NULL, delivery_state TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO messages (id, session_id, content, delivery_state, updated_at) VALUES ('m_stream', 's_run', 'partial', 'streaming', 1000);
      CREATE TABLE fleet_nodes (id TEXT PRIMARY KEY, status TEXT NOT NULL, is_background_service INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      INSERT INTO fleet_nodes (id, status, is_background_service, updated_at) VALUES ('fn_fg', 'running', 0, 1000);
      INSERT INTO fleet_nodes (id, status, is_background_service, updated_at) VALUES ('fn_bg', 'running', 1, 1000);
      CREATE TABLE outbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, replay_class TEXT, owner_epoch INTEGER, last_error TEXT);
      INSERT INTO outbox (id, kind, status, replay_class, owner_epoch, last_error) VALUES ('o_custom', 'custom_op', 'running', 'custom_non_safe', 3, NULL);
      INSERT INTO outbox (id, kind, status, replay_class, owner_epoch, last_error) VALUES ('o_safe', 'safe_op', 'running', 'replay_safe', 3, NULL);
    `);
    srcDb.close();

    await exportEncryptedHomeBackup({
      dataDir: srcHome,
      outFile,
      passphrase,
      secretsStoreOptions: { keyStorage: 'file' },
      kdfN: TEST_KDF_N,
    });

    // Seed targetDir with an existing keychain-backed vault
    let deletedKeychainCount = 0;
    let storedKey: Buffer | null = null;
    const stubKeychain = {
      name: 'stub-kc',
      isAvailable: () => true,
      getMasterKey: () => storedKey,
      setMasterKey: (k: Buffer) => { storedKey = Buffer.from(k); },
      deleteMasterKey: () => {
        deletedKeychainCount += 1;
        const had = storedKey !== null;
        storedKey = null;
        return had;
      },
    };
    const priorStore = new EncryptedSecretsStore(dstHome, { keychain: stubKeychain });
    priorStore.set('OPENAI_API_KEY', ['old', 'key', '1'].join('_'));
    priorStore.dispose();
    expect(storedKey).not.toBeNull();

    await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstHome,
      passphrase,
      mode: 'migrate',
      force: true,
      secretsStoreOptions: { keychain: stubKeychain },
    });

    // Force-restoring empty vault cleared the prior OS keychain slot
    expect(deletedKeychainCount).toBeGreaterThanOrEqual(1);
    expect(storedKey).toBeNull();

    // Verify SQLite settlement invariants
    const gdb = new Database(join(dstHome, 'goodvibes.db'));
    try {
      expect(gdb.query<{ delivery_state: string }, []>("SELECT delivery_state FROM messages WHERE id = 'm_stream'").get()?.delivery_state).toBe('cancelled');
      expect(gdb.query<{ status: string; active_turn_id: string | null }, []>("SELECT status, active_turn_id FROM sessions WHERE id = 's_run'").get()).toEqual({ status: 'idle', active_turn_id: null });
      expect(gdb.query<{ status: string; active_turn_id: string | null }, []>("SELECT status, active_turn_id FROM sessions WHERE id = 's_susp'").get()).toEqual({ status: 'suspended', active_turn_id: null });
      expect(gdb.query<{ status: string }, []>("SELECT status FROM fleet_nodes WHERE id = 'fn_fg'").get()?.status).toBe('idle');
      expect(gdb.query<{ status: string }, []>("SELECT status FROM fleet_nodes WHERE id = 'fn_bg'").get()?.status).toBe('running');
      expect(gdb.query<{ status: string }, []>("SELECT status FROM outbox WHERE id = 'o_custom'").get()?.status).toBe('unknown');
      expect(gdb.query<{ status: string }, []>("SELECT status FROM outbox WHERE id = 'o_safe'").get()?.status).toBe('pending');
    } finally {
      gdb.close();
    }
  });

  test('force restore forwards platform/env to asyncKeychainRunner and fails closed when secrets.key.meta exists without a keychain runner', async () => {
    const srcHome = makePrivateTempDir('gv-bk-kc-runner-src-');
    const outDir = makePrivateTempDir('gv-bk-kc-runner-out-');
    const dstHome = makePrivateTempDir('gv-bk-kc-runner-dst-');
    const outFile = join(outDir, 'kc-runner.gvbackup');
    const passphrase = 'kc-runner-passphrase';

    const srcDb = new Database(join(srcHome, 'goodvibes.db'));
    srcDb.exec('CREATE TABLE runtime_meta (key TEXT PRIMARY KEY, value_int INTEGER NOT NULL, updated_at INTEGER NOT NULL);');
    srcDb.close();

    await exportEncryptedHomeBackup({
      dataDir: srcHome,
      outFile,
      passphrase,
      secretsStoreOptions: { keyStorage: 'file' },
      kdfN: TEST_KDF_N,
    });

    // Seed dstHome with a keychain-backed vault metadata file
    writeFileSync(
      join(dstHome, 'secrets.key.meta'),
      JSON.stringify({ version: 1, storage: 'keychain', backend: 'macos-keychain', fingerprint: '0123456789abcdef', updatedAt: Date.now() }),
    );

    // 1. Without a keychain runner/backend and without explicit keyStorage:'file', force restore MUST fail closed!
    await expect(
      importEncryptedHomeBackup({
        inFile: outFile,
        targetDir: dstHome,
        passphrase,
        mode: 'migrate',
        force: true,
      }),
    ).rejects.toThrow(/keychain-backed vault/i);
    expect(existsSync(join(dstHome, 'secrets.key.meta'))).toBe(true);

    // 2. With asyncKeychainRunner + custom platform:'darwin' + custom env, force restore invokes security delete-generic-password
    const invokedArgvs: Array<{ argv: readonly string[]; env?: Readonly<Record<string, string | undefined>> | undefined }> = [];
    const customEnv = { CUSTOM_KC_ENV: '1', HOME: dstHome };
    await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstHome,
      passphrase,
      mode: 'migrate',
      force: true,
      secretsStoreOptions: {
        platform: 'darwin',
        env: customEnv,
        asyncKeychainRunner: async (argv) => {
          invokedArgvs.push({ argv, env: customEnv });
          return { exitCode: 0, stdout: '/usr/bin/security\n', stderr: '' };
        },
      },
    });
    expect(
      invokedArgvs.some((call) => call.argv[0] === 'security' && call.argv[1] === 'delete-generic-password'),
    ).toBe(true);
    expect(existsSync(join(dstHome, 'secrets.key.meta'))).toBe(false);
  });

  test('clone mode clears mod_peer_links, mod_share_links, daemon_phone_commands, mod_ci_continuations, mod_cloudflare_*, mod_cluster_* tables and all goodvibes_cloudflare_* vault tokens, while migrate mode preserves them', async () => {
    const srcHome = makePrivateTempDir('gv-bk-clone-all-src-');
    const outDir = makePrivateTempDir('gv-bk-clone-all-out-');
    const dstClone = makePrivateTempDir('gv-bk-clone-all-dst-');
    const dstMigrate = makePrivateTempDir('gv-bk-migrate-all-dst-');
    const outFile = join(outDir, 'all-host-bound.gvbackup');
    const passphrase = 'clone-all-host-bound-passphrase';

    const hostTables = [
      'mod_peer_links',
      'mod_share_links',
      'daemon_phone_commands',
      'mod_ci_continuations',
      'mod_cloudflare_tunnels',
      'mod_cloudflare_state',
      'mod_cluster_nodes',
      'mod_cluster_meta',
      'mod_cluster_authority',
      'mod_cluster_job_leases',
      'mod_cluster_job_claims',
      'mod_cluster_fencing_tokens',
      'mod_cluster_config_replica',
      'mod_cluster_config_held',
      'mod_cluster_secret_revisions',
    ] as const;

    const srcDb = new Database(join(srcHome, 'goodvibes.db'));
    for (const tbl of hostTables) {
      srcDb.exec(`CREATE TABLE ${tbl} (id TEXT PRIMARY KEY, token_hash TEXT);`);
      srcDb.exec(`INSERT INTO ${tbl} (id, token_hash) VALUES ('row1', 'hash1');`);
    }
    srcDb.close();

    const store = new EncryptedSecretsStore(srcHome, { keyStorage: 'file' });
    const openaiVal = ['user', 'openai', 'val', '2'].join('_');
    store.set('OPENAI_API_KEY', openaiVal, 'daemon-needed');
    store.set('GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN', 'cf-op-tok', 'daemon-needed');
    store.set('GOODVIBES_CLOUDFLARE_ACCESS_SERVICE_TOKEN', 'cf-access-tok', 'daemon-needed');
    store.set('GOODVIBES_CLOUDFLARE_WORKER_TOKEN', 'cf-worker-tok', 'daemon-needed');
    store.set('GOODVIBES_CLOUDFLARE_OPERATOR_TOKEN', 'cf-operator-tok', 'daemon-needed');
    store.dispose();

    await exportEncryptedHomeBackup({
      dataDir: srcHome,
      outFile,
      passphrase,
      secretsStoreOptions: { keyStorage: 'file' },
      kdfN: TEST_KDF_N,
    });

    // Clone mode clears ALL host-bound tables and strips ALL 4 Cloudflare tokens
    const cloneRes = await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstClone,
      passphrase,
      mode: 'clone',
      keyStorage: 'file',
    });
    expect(cloneRes.clearedHostBoundTables).toEqual(expect.arrayContaining([...hostTables]));
    expect(cloneRes.secretsImported).toBe(1);
    expect(cloneRes.strippedHostBoundVaultKeys).toEqual(
      expect.arrayContaining([
        'GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN',
        'GOODVIBES_CLOUDFLARE_ACCESS_SERVICE_TOKEN',
        'GOODVIBES_CLOUDFLARE_WORKER_TOKEN',
        'GOODVIBES_CLOUDFLARE_OPERATOR_TOKEN',
      ]),
    );
    const cloneDb = new Database(join(dstClone, 'goodvibes.db'));
    try {
      for (const tbl of hostTables) {
        const cnt = cloneDb.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${tbl}`).get()?.c;
        expect(cnt, `clone mode must clear ${tbl}`).toBe(0);
      }
    } finally {
      cloneDb.close();
    }
    const clonedStore = await EncryptedSecretsStore.open(dstClone, { keyStorage: 'file' });
    try {
      expect(clonedStore.get('OPENAI_API_KEY')).toBe(openaiVal);
      expect(clonedStore.has('GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN')).toBe(false);
      expect(clonedStore.has('GOODVIBES_CLOUDFLARE_ACCESS_SERVICE_TOKEN')).toBe(false);
      expect(clonedStore.has('GOODVIBES_CLOUDFLARE_WORKER_TOKEN')).toBe(false);
      expect(clonedStore.has('GOODVIBES_CLOUDFLARE_OPERATOR_TOKEN')).toBe(false);
    } finally {
      clonedStore.dispose();
    }

    // Migrate mode preserves ALL host-bound tables and all 5 vault keys
    const migrateRes = await importEncryptedHomeBackup({
      inFile: outFile,
      targetDir: dstMigrate,
      passphrase,
      mode: 'migrate',
      keyStorage: 'file',
    });
    expect(migrateRes.clearedHostBoundTables).toEqual([]);
    expect(migrateRes.secretsImported).toBe(5);
    const migDb = new Database(join(dstMigrate, 'goodvibes.db'));
    try {
      for (const tbl of hostTables) {
        const cnt = migDb.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${tbl}`).get()?.c;
        expect(cnt, `migrate mode must preserve ${tbl}`).toBe(1);
      }
    } finally {
      migDb.close();
    }
  });
});
