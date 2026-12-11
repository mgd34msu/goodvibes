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
    return record;
  }

  list(): WatcherRecord[] {
    return [...this.watchers.values()];
  }

  remove(id: string): boolean {
    return this.watchers.delete(id);
  }

  clear(): void {
    this.watchers.clear();
  }

  poll(): WatcherChange[] {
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
        this.watchers.set(id, { ...w, lastHash: currentHash, updatedAt: Date.now() });
      }
    }
    return changes;
  }
}

export function createWatchersModule(registry = new WatcherRegistry()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-watchers',
      name: 'Workspace Watchers',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Content-hashed workspace file watchers contained strictly within workspace root',
      capabilities: ['watchers.register', 'watchers.list', 'watchers.poll', 'watchers.remove'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'watchers.register',
        riskClass: 'write',
        description: 'Register a workspace file watcher',
        inputSchema: z.object({ workspaceRoot: z.string().min(1), path: z.string().min(1), label: z.string().optional() }),
        handler: async (p) => registry.register(p),
      });
      ctx.registerRpc({
        method: 'watchers.list',
        riskClass: 'read',
        description: 'List active file watchers',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ watchers: registry.list() }),
      });
      ctx.registerRpc({
        method: 'watchers.poll',
        riskClass: 'read',
        description: 'Poll watchers and report changed files',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ changes: registry.poll() }),
      });
      ctx.registerRpc({
        method: 'watchers.remove',
        riskClass: 'write',
        description: 'Remove a watcher',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: registry.remove(p.id) }),
      });
    },
    dispose() {
      registry.clear();
    },
  });
}
