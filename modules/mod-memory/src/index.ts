import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { curatorScoreBattery, memoryClassBattery } from './batteries.ts';

export interface MemoryRecord {
  readonly id: string;
  readonly scope: 'global' | 'project' | 'session';
  readonly scopeId?: string | undefined;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly updatedAt: number;
}

export class MemoryStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS mod_memories_fts USING fts5(
        title,
        content,
        tags_json,
        content='mod_memories',
        content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS mod_memories_ai AFTER INSERT ON mod_memories BEGIN
        INSERT INTO mod_memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS mod_memories_ad AFTER DELETE ON mod_memories BEGIN
        INSERT INTO mod_memories_fts(mod_memories_fts, rowid, title, content, tags_json) VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS mod_memories_au AFTER UPDATE ON mod_memories BEGIN
        INSERT INTO mod_memories_fts(mod_memories_fts, rowid, title, content, tags_json) VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
        INSERT INTO mod_memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
      END;
    `);
    // Keep FTS5 index synchronized with any rows inserted prior to module activation (e.g. via import-v3)
    this.db.exec("INSERT INTO mod_memories_fts(mod_memories_fts) VALUES ('rebuild');");
  }

  save(input: {
    readonly id?: string | undefined;
    readonly scope?: 'global' | 'project' | 'session' | undefined;
    readonly scopeId?: string | undefined;
    readonly title: string;
    readonly content: string;
    readonly tags?: readonly string[] | undefined;
  }): MemoryRecord {
    const id = input.id?.trim() || `mem_${randomUUID().slice(0, 10)}`;
    const scope = input.scope ?? 'global';
    const safeScopeId = input.scopeId !== undefined ? redactLocalText(input.scopeId.trim()) : undefined;
    const safeTitle = redactLocalText(input.title.trim());
    const safeContent = redactLocalText(input.content.trim());
    if (!safeTitle || !safeContent) {
      throw new Error('Memory title and content cannot be empty');
    }
    const tags = [...new Set((input.tags ?? []).map((t) => redactLocalText(t.trim()).toLowerCase()).filter(Boolean))];
    const updatedAt = Date.now();
    this.db.query(`
      INSERT INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        scope_id = excluded.scope_id,
        title = excluded.title,
        content = excluded.content,
        tags_json = excluded.tags_json,
        updated_at = excluded.updated_at
    `).run(id, scope, safeScopeId ?? null, safeTitle, safeContent, JSON.stringify(tags), updatedAt);
    return {
      id,
      scope,
      ...(safeScopeId !== undefined ? { scopeId: safeScopeId } : {}),
      title: safeTitle,
      content: safeContent,
      tags,
      updatedAt,
    };
  }

  list(scope?: 'global' | 'project' | 'session', scopeId?: string, limit = 500): MemoryRecord[] {
    const rows = this.db.query<
      { id: string; scope: string; scope_id: string | null; title: string; content: string; tags_json: string; updated_at: number },
      [string | null, string | null, string | null, string | null, number]
    >(
      'SELECT * FROM mod_memories WHERE (? IS NULL OR scope = ?) AND (? IS NULL OR scope_id = ?) ORDER BY updated_at DESC LIMIT ?',
    ).all(scope ?? null, scope ?? null, scopeId ?? null, scopeId ?? null, limit);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope as MemoryRecord['scope'],
      ...(r.scope_id ? { scopeId: r.scope_id } : {}),
      title: r.title,
      content: r.content,
      tags: JSON.parse(r.tags_json) as string[],
      updatedAt: r.updated_at,
    }));
  }

  search(
    query: string,
    limit = 20,
    filter?: { readonly scope?: 'global' | 'project' | 'session' | undefined; readonly scopeId?: string | undefined },
  ): MemoryRecord[] {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return this.list(filter?.scope, filter?.scopeId, limit);

    // Primary ranked FTS5 BM25 query (safely quoting tokens so punctuation never causes FTS syntax errors)
    const ftsExpr = terms
      .map((t) => `"${t.replace(/"/g, '""')}"*`)
      .join(' OR ');
    try {
      const ftsRows = this.db.query<
        { id: string; scope: string; scope_id: string | null; title: string; content: string; tags_json: string; updated_at: number },
        [string, string | null, string | null, string | null, string | null, number]
      >(`
        SELECT m.*
        FROM mod_memories_fts f
        JOIN mod_memories m ON m.rowid = f.rowid
        WHERE mod_memories_fts MATCH ?
          AND (? IS NULL OR m.scope = ?)
          AND (? IS NULL OR m.scope_id = ?)
        ORDER BY bm25(mod_memories_fts), m.updated_at DESC
        LIMIT ?
      `).all(ftsExpr, filter?.scope ?? null, filter?.scope ?? null, filter?.scopeId ?? null, filter?.scopeId ?? null, limit);
      if (ftsRows.length > 0) {
        return ftsRows.map((r) => ({
          id: r.id,
          scope: r.scope as MemoryRecord['scope'],
          ...(r.scope_id ? { scopeId: r.scope_id } : {}),
          title: r.title,
          content: r.content,
          tags: JSON.parse(r.tags_json) as string[],
          updatedAt: r.updated_at,
        }));
      }
    } catch {
      // Fall back to substring match if FTS expression cannot be parsed
    }

    const candidates = this.list(filter?.scope, filter?.scopeId, 1000);
    const lowerTerms = terms.map((t) => t.toLowerCase());
    return candidates
      .map((m) => {
        const hay = `${m.title} ${m.content} ${m.tags.join(' ')}`.toLowerCase();
        const score = lowerTerms.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
        return { m, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.m.updatedAt - a.m.updatedAt)
      .slice(0, limit)
      .map((x) => x.m);
  }

  delete(id: string): boolean {
    const res = this.db.query('DELETE FROM mod_memories WHERE id = ?').run(id);
    return res.changes > 0;
  }
}

export function createMemoryModule(
  db: Database,
  options?: { readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined },
): GoodVibesModule {
  let store: MemoryStore | null = null;
  const getStore = (): MemoryStore => {
    if (!store) store = new MemoryStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-memory',
      name: 'Persistent Memory',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Cross-session operator & project memory store with redacted persistence',
      capabilities: ['memory.save', 'memory.search', 'memory.list', 'memory.delete'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'memory.save',
        riskClass: 'write',
        description: 'Save or update a memory entry',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          scope: z.enum(['global', 'project', 'session']).optional(),
          scopeId: z.string().trim().min(1).optional(),
          title: z.string().trim().min(1),
          content: z.string().trim().min(1),
          tags: z.array(z.string()).optional(),
        }),
        handler: async (p) => getStore().save(p),
      });
      ctx.registerRpc({
        method: 'memory.search',
        riskClass: 'read',
        description: 'Search stored memories',
        inputSchema: z.object({
          query: z.string(),
          limit: z.number().int().positive().max(100).optional(),
          scope: z.enum(['global', 'project', 'session']).optional(),
          scopeId: z.string().optional(),
        }),
        handler: async (p) => ({
          memories: getStore().search(p.query, p.limit ?? 20, { scope: p.scope, scopeId: p.scopeId }),
        }),
      });
      ctx.registerRpc({
        method: 'memory.list',
        riskClass: 'read',
        description: 'List memories',
        inputSchema: z.object({ scope: z.enum(['global', 'project', 'session']).optional(), scopeId: z.string().optional() }).optional(),
        handler: async (p) => ({ memories: getStore().list(p?.scope, p?.scopeId) }),
      });
      ctx.registerRpc({
        method: 'memory.delete',
        riskClass: 'write',
        description: 'Delete a memory entry',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
      ctx.registerRpc({
        method: 'memory.curate',
        riskClass: 'read',
        description: 'Score candidate memory durability, secret safety, and class via System One batteries',
        inputSchema: z.object({ text: z.string().trim().min(1) }),
        handler: async (p) => {
          const safe = redactLocalText(p.text);
          if (safe !== p.text) {
            return { evaluatedBy: 'rule', promote: false, containsSecret: true, kind: 'fact', durability: 0 };
          }
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', promote: safe.length >= 16, containsSecret: false, kind: 'fact', durability: 2 };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Memory curation timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const [scoreRun, classRun] = await Promise.all([
              curatorScoreBattery.run(port, { text: safe }, { site: 'mod-memory.curate', signal: controller.signal }),
              memoryClassBattery.run(port, { text: safe }, { site: 'mod-memory.curate', signal: controller.signal }),
            ]);
            const containsSecret = !(scoreRun.readings.contains_secret.outcome === 'act' && scoreRun.readings.contains_secret.verdict === 'no');
            const durability = scoreRun.readings.durability.level;
            const kind = classRun.readings.kind.choice;
            const promote = !containsSecret && durability >= 2;
            scoreRun.recordAction(promote ? 'memory:promote' : 'memory:reject');
            return { evaluatedBy: 'system-one', promote, containsSecret, kind, durability };
          } finally {
            clearTimeout(timer);
          }
        },
      });
      ctx.registerTool?.({
        name: 'memory_save',
        description: 'Save a durable memory about the user, preferences, or project conventions.',
        riskClass: 'write',
        inputSchema: z.object({
          title: z.string().trim().min(1),
          content: z.string().trim().min(1),
          tags: z.array(z.string()).optional(),
          scope: z.enum(['global', 'project', 'session']).optional(),
        }),
        activityLabel: (input) => `Saving memory: ${(input as { title?: string }).title ?? ''}`,
        execute: async (input) => {
          const saved = getStore().save(input as { title: string; content: string; tags?: string[]; scope?: 'global' | 'project' | 'session' });
          return { output: `Saved memory ${saved.id}: ${saved.title}`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'memory_search',
        description: 'Search persistent cross-session memories by keywords.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(30).optional() }),
        activityLabel: (input) => `Searching memory: ${(input as { query?: string }).query ?? ''}`,
        execute: async (input) => {
          const p = input as { query: string; limit?: number };
          const found = getStore().search(p.query, p.limit ?? 10);
          return {
            output: found.map((m) => `- [${m.id}] ${m.title}: ${m.content}`).join('\n') || '(no matching memories)',
            detail: `${found.length} memories`,
          };
        },
      });
    },
  });
}

export * from './batteries.ts';
