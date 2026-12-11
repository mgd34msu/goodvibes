import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { assertWithinWorkspace } from '@goodvibes/sandbox';

export interface WatcherRecord {
  readonly id: string;
  readonly workspaceRoot: string;
  readonly path: string;
  readonly label: string;
  readonly lastHash: string | null;
  readonly updatedAt: number;
}

export interface WatcherChange {
  readonly watcherId: string;
  readonly path: string;
  readonly label: string;
  readonly previousHash: string | null;
  readonly currentHash: string | null;
}

const MAX_WATCH_FILE_BYTES = 16 * 1024 * 1024;

function hashRegularFileSafe(fullPath: string): string | null {
  try {
    const st = lstatSync(fullPath);
    if (!st.isFile() || st.size > MAX_WATCH_FILE_BYTES) return null;
    return createHash('sha256').update(readFileSync(fullPath)).digest('hex');
  } catch {
    return null;
  }
}

export class WatcherRegistry {
  private readonly watchers = new Map<string, WatcherRecord>();
  private readonly db?: Database | undefined;

  constructor(db?: Database) {
    this.db = db;
    if (db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_watchers (
          id TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL,
          path TEXT NOT NULL,
          label TEXT NOT NULL,
          last_hash TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<
      { id: string; workspace_root: string; path: string; label: string; last_hash: string | null; updated_at: number },
      []
    >('SELECT id, workspace_root, path, label, last_hash, updated_at FROM mod_watchers ORDER BY updated_at DESC').all();
    for (const r of rows) {
      if (this.watchers.has(r.id)) continue;
      this.watchers.set(r.id, {
        id: r.id,
        workspaceRoot: r.workspace_root,
        path: r.path,
        label: r.label,
        lastHash: r.last_hash,
        updatedAt: r.updated_at,
      });
    }
  }

  register(input: { readonly workspaceRoot: string; readonly path: string; readonly label?: string | undefined }): WatcherRecord {
    const canonicalRoot = realpathSync(resolve(input.workspaceRoot));
    const full = assertWithinWorkspace(canonicalRoot, input.path);
    const id = `watch_${randomUUID().slice(0, 10)}`;
    const record: WatcherRecord = {
      id,
      workspaceRoot: canonicalRoot,
      path: input.path,
      label: input.label ?? `Watch ${input.path}`,
      lastHash: hashRegularFileSafe(full),
      updatedAt: Date.now(),
    };
    this.watchers.set(id, record);
    this.db?.query(
      'INSERT OR REPLACE INTO mod_watchers (id, workspace_root, path, label, last_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(record.id, record.workspaceRoot, record.path, record.label, record.lastHash, record.updatedAt);
    return record;
  }

  list(): WatcherRecord[] {
    this.loadFromDb();
    return [...this.watchers.values()];
  }

  remove(id: string): boolean {
    const removedMem = this.watchers.delete(id);
    const removedDb = this.db ? this.db.query('DELETE FROM mod_watchers WHERE id = ?').run(id).changes > 0 : false;
    return removedMem || removedDb;
  }

  clear(): void {
    this.watchers.clear();
  }

  poll(): WatcherChange[] {
    this.loadFromDb();
    const changes: WatcherChange[] = [];
    for (const [id, w] of this.watchers.entries()) {
      let currentHash: string | null = null;
      try {
        const full = assertWithinWorkspace(w.workspaceRoot, w.path);
        currentHash = hashRegularFileSafe(full);
      } catch {
        // Escaped symlink or unreadable path: treat as absent without aborting other watchers
        currentHash = null;
      }
      if (currentHash !== w.lastHash) {
        changes.push({
          watcherId: id,
          path: w.path,
          label: w.label,
          previousHash: w.lastHash,
          currentHash,
        });
        const updatedAt = Date.now();
        this.watchers.set(id, { ...w, lastHash: currentHash, updatedAt });
        this.db?.query('UPDATE mod_watchers SET last_hash = ?, updated_at = ? WHERE id = ?').run(currentHash, updatedAt, id);
      }
    }
    return changes;
  }
}

export function createWatchersModule(
  registryOrDb?: WatcherRegistry | Database,
  options?: {
    readonly onChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
    readonly pollIntervalMs?: number | undefined;
  },
): GoodVibesModule {
  let registry: WatcherRegistry | undefined = registryOrDb instanceof WatcherRegistry ? registryOrDb : undefined;
  const db = registryOrDb && !(registryOrDb instanceof WatcherRegistry) ? registryOrDb : undefined;
  let poller: ReturnType<typeof setInterval> | null = null;
  const getRegistry = (): WatcherRegistry => {
    registry ??= new WatcherRegistry(db);
    return registry;
  };
  return defineModule({
    manifest: {
      id: 'mod-watchers',
      name: 'Workspace Watchers',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Content-hashed live workspace file watchers contained strictly within workspace root',
      capabilities: ['watchers.register', 'watchers.list', 'watchers.poll', 'watchers.remove'],
    },
    setup(ctx) {
      const reg = getRegistry();
      if (options?.onChanges && options.pollIntervalMs && options.pollIntervalMs >= 1_000) {
        poller = setInterval(() => {
          const changes = reg.poll();
          if (changes.length > 0) {
            void Promise.resolve(options.onChanges!(changes)).catch(() => {});
          }
        }, options.pollIntervalMs);
        (poller as unknown as { unref?: () => void }).unref?.();
      }
      ctx.registerRpc({
        method: 'watchers.register',
        riskClass: 'admin',
        description: 'Register a workspace file watcher',
        inputSchema: z.object({ workspaceRoot: z.string().min(1), path: z.string().min(1), label: z.string().optional() }),
        handler: async (p) => reg.register(p),
      });
      ctx.registerRpc({
        method: 'watchers.list',
        riskClass: 'read',
        description: 'List active file watchers',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ watchers: reg.list() }),
      });
      ctx.registerRpc({
        method: 'watchers.poll',
        riskClass: 'read',
        description: 'Poll watchers and report changed files',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ changes: reg.poll() }),
      });
      ctx.registerRpc({
        method: 'watchers.remove',
        riskClass: 'admin',
        description: 'Remove a watcher',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: reg.remove(p.id) }),
      });
    },
    dispose() {
      if (poller) { clearInterval(poller); poller = null; }
      registry?.clear();
    },
  });
}
