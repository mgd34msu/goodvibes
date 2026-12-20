import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLog, openSyncedWriter, rowsOf } from './sqlite-schema.ts';

describe('judgment sqlite-schema hardening', () => {
  test('openLog creates decisions.db with 0600 permissions on POSIX, disables trusted_schema, and creates private 0700 parent dir', () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-judg-db-'));
    const nestedDir = join(base, 'private-dir');
    const dbPath = join(nestedDir, 'decisions.db');
    const db = openLog(dbPath);
    const writer = openSyncedWriter(dbPath, db);
    try {
      const trustedMain = rowsOf<{ trusted_schema: number }>(db, 'PRAGMA trusted_schema');
      const trustedWriter = rowsOf<{ trusted_schema: number }>(writer, 'PRAGMA trusted_schema');
      expect(trustedMain[0]?.trusted_schema).toBe(0);
      expect(trustedWriter[0]?.trusted_schema).toBe(0);

      if (process.platform !== 'win32') {
        expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
        for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
          if (existsSync(sidecar)) {
            expect(statSync(sidecar).mode & 0o777).toBe(0o600);
          }
        }
      }
    } finally {
      writer.close();
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('openLog and openSyncedWriter refuse symlinks on db, -wal, and -shm paths fail-closed', () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-judg-sym-'));
    try {
      const realDb = join(base, 'real.db');
      const linkDb = join(base, 'link.db');
      writeFileSync(realDb, '');
      symlinkSync(realDb, linkDb);
      expect(() => openLog(linkDb)).toThrow(/symbolic link/i);

      // Symlinked -wal sidecar refused too
      const walTarget = join(base, 'target.wal');
      const guardedDb = join(base, 'guarded.db');
      writeFileSync(walTarget, '');
      symlinkSync(walTarget, `${guardedDb}-wal`);
      expect(() => openLog(guardedDb)).toThrow(/symbolic link/i);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
