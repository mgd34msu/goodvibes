import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink } from './event-sink.ts';
import { CORE_MIGRATIONS, runSchemaMigrations } from './migrations.ts';

describe('one-time workspace folder trust persistence & migration', () => {
  test('core migration v6 grandfathers all pre-existing projects into trusted_workspaces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-trust-mig-'));
    const dbPath = join(dir, 'upgrade.sqlite');
    const existingRepo = join(dir, 'existing-repo');
    mkdirSync(existingRepo, { recursive: true });

    try {
      // Simulate a v4 database at schema v5 containing an existing project
      const preDb = new Database(dbPath);
      const preMigrations = CORE_MIGRATIONS.filter((m) => m.version <= 5);
      runSchemaMigrations(preDb, 'core', preMigrations);
      preDb.query(
        'INSERT INTO projects (id, name, path, default_branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('proj_legacy_1', 'Legacy Repo', existingRepo, 'main', 1_700_000_000_000, 1_700_000_005_000);
      preDb.close();

      // Opening with EventSink runs migration v6 and grandfathers the existing project
      const sink = new EventSink(dbPath);
      try {
        expect(sink.getWorkspaceTrust(existingRepo)).toBe('trusted');
        expect(sink.isWorkspaceTrusted(existingRepo)).toBe(true);
        expect(sink.getWorkspaceTrust(join(existingRepo, 'packages', 'app'))).toBe('trusted');
        const list = sink.listTrustedWorkspaces();
        expect(list.some((w) => w.path === existingRepo && w.trusted)).toBe(true);
      } finally {
        sink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('getWorkspaceTrust normalizes symlinks, matches nested subdirectories, and avoids sibling prefix false positives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-trust-paths-'));
    const realRepo = join(dir, 'repo');
    const siblingRepo = join(dir, 'repo-extra');
    const nestedDir = join(realRepo, 'src', 'nested');
    const symlinkRepo = join(dir, 'repo-link');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(siblingRepo, { recursive: true });
    symlinkSync(realRepo, symlinkRepo);

    const sink = new EventSink(':memory:');
    try {
      expect(sink.getWorkspaceTrust(realRepo)).toBe('unknown');
      expect(sink.isWorkspaceTrusted(realRepo)).toBe(false);

      const saved = sink.setWorkspaceTrust(symlinkRepo, true);
      expect(saved.path).toBe(realpathSync(realRepo));
      expect(saved.trusted).toBe(true);

      // Both canonical path, symlink path, nested subdirectory, and non-existent subdirs under symlinked parents are trusted
      expect(sink.getWorkspaceTrust(realRepo)).toBe('trusted');
      expect(sink.getWorkspaceTrust(symlinkRepo)).toBe('trusted');
      expect(sink.getWorkspaceTrust(nestedDir)).toBe('trusted');
      expect(sink.getWorkspaceTrust(join(symlinkRepo, 'not-yet-created', 'sub'))).toBe('trusted');
      expect(sink.isWorkspaceTrusted(nestedDir)).toBe(true);

      // Sibling folder sharing a string prefix is NOT trusted
      expect(sink.getWorkspaceTrust(siblingRepo)).toBe('unknown');
      expect(sink.isWorkspaceTrusted(siblingRepo)).toBe(false);

      // Marking untrusted updates the record in place without duplicates
      const updated = sink.setWorkspaceTrust(realRepo, false);
      expect(updated.trusted).toBe(false);
      expect(sink.getWorkspaceTrust(realRepo)).toBe('untrusted');
      expect(sink.getWorkspaceTrust(nestedDir)).toBe('untrusted');
      expect(sink.isWorkspaceTrusted(realRepo)).toBe(false);
      expect(sink.listTrustedWorkspaces()).toHaveLength(1);
    } finally {
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
