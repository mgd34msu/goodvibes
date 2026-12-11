import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';

export type HookStage = 'pre-tool' | 'post-tool' | 'pre-turn' | 'post-turn';
export type HookAction = 'allow' | 'deny' | 'warn';

export interface HookRule {
  readonly id: string;
  readonly name: string;
  readonly stage: HookStage;
  readonly toolPattern: string;
  readonly action: HookAction;
  readonly message: string;
  readonly priority: number;
}

export interface HookDispatchResult {
  readonly allowed: boolean;
  readonly warnings: readonly string[];
  readonly matchedAllowBy?: string | undefined;
  readonly deniedBy?: string | undefined;
  readonly reason?: string | undefined;
}

function matchesToolPattern(pattern: string, toolName: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === toolName;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(toolName);
}

export class HookChainEngine {
  private readonly rules = new Map<string, HookRule>();
  private readonly db?: Database | undefined;

  constructor(db?: Database) {
    this.db = db;
    if (db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_hooks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          stage TEXT NOT NULL,
          tool_pattern TEXT NOT NULL,
          action TEXT NOT NULL,
          message TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 100
        );
      `);
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<
      { id: string; name: string; stage: string; tool_pattern: string; action: string; message: string; priority: number },
      []
    >('SELECT id, name, stage, tool_pattern, action, message, priority FROM mod_hooks ORDER BY priority ASC').all();
    for (const r of rows) {
      if (this.rules.has(r.id)) continue;
      this.rules.set(r.id, {
        id: r.id,
        name: r.name,
        stage: r.stage as HookStage,
        toolPattern: r.tool_pattern,
        action: r.action as HookAction,
        message: r.message,
        priority: r.priority,
      });
    }
  }

  register(input: {
    readonly name: string;
    readonly stage: HookStage;
    readonly toolPattern: string;
    readonly action: HookAction;
    readonly message: string;
    readonly priority?: number | undefined;
  }): HookRule {
    const id = `hook_${randomUUID().slice(0, 10)}`;
    const rule: HookRule = {
      id,
      name: input.name.trim(),
      stage: input.stage,
      toolPattern: input.toolPattern.trim(),
      action: input.action,
      message: input.message.trim(),
      priority: input.priority ?? 100,
    };
    this.rules.set(id, rule);
    this.db?.query(
      'INSERT OR REPLACE INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(rule.id, rule.name, rule.stage, rule.toolPattern, rule.action, rule.message, rule.priority);
    return rule;
  }

  list(): HookRule[] {
    this.loadFromDb();
    return [...this.rules.values()].sort((a, b) => a.priority - b.priority);
  }

  remove(id: string): boolean {
    const removedMem = this.rules.delete(id);
    const removedDb = this.db ? this.db.query('DELETE FROM mod_hooks WHERE id = ?').run(id).changes > 0 : false;
    return removedMem || removedDb;
  }

  clear(): void {
    this.rules.clear();
    this.db?.exec('DELETE FROM mod_hooks');
  }

  dispatch(stage: HookStage, toolName: string): HookDispatchResult {
    const warnings: string[] = [];
    for (const rule of this.list()) {
      if (rule.stage !== stage) continue;
      if (!matchesToolPattern(rule.toolPattern, toolName)) continue;
      if (rule.action === 'allow') {
        return { allowed: true, warnings, matchedAllowBy: rule.name };
      }
      if (rule.action === 'deny') {
        return { allowed: false, warnings, deniedBy: rule.name, reason: rule.message };
      }
      if (rule.action === 'warn') {
        warnings.push(`${rule.name}: ${rule.message}`);
      }
    }
    return { allowed: true, warnings };
  }
}

export function createHooksModule(
  engineOrDb?: HookChainEngine | Database,
  onEngineReady?: (engine: HookChainEngine | null) => void,
): GoodVibesModule {
  let engine: HookChainEngine | undefined = engineOrDb instanceof HookChainEngine ? engineOrDb : undefined;
  const db = engineOrDb && !(engineOrDb instanceof HookChainEngine) ? engineOrDb : undefined;
  const getEngine = (): HookChainEngine => {
    engine ??= new HookChainEngine(db);
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-hooks',
      name: 'Lifecycle Hooks',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Ordered pre/post lifecycle hook chains with deny/warn/allow matchers',
      capabilities: ['hooks.register', 'hooks.list', 'hooks.dispatch', 'hooks.remove'],
    },
    setup(ctx) {
      const eng = getEngine();
      onEngineReady?.(eng);
      ctx.registerRpc({
        method: 'hooks.register',
        riskClass: 'admin',
        description: 'Register a lifecycle hook rule',
        inputSchema: z.object({
          name: z.string().trim().min(1),
          stage: z.enum(['pre-tool', 'post-tool', 'pre-turn', 'post-turn']),
          toolPattern: z.string().trim().min(1),
          action: z.enum(['allow', 'deny', 'warn']),
          message: z.string().trim().min(1),
          priority: z.number().int().optional(),
        }),
        handler: async (p) => eng.register(p),
      });
      ctx.registerRpc({
        method: 'hooks.list',
        riskClass: 'read',
        description: 'List registered lifecycle hooks',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ hooks: eng.list() }),
      });
      ctx.registerRpc({
        method: 'hooks.dispatch',
        riskClass: 'read',
        description: 'Evaluate lifecycle hook chain for a stage and tool',
        inputSchema: z.object({ stage: z.enum(['pre-tool', 'post-tool', 'pre-turn', 'post-turn']), toolName: z.string().min(1) }),
        handler: async (p) => eng.dispatch(p.stage, p.toolName),
      });
      ctx.registerRpc({
        method: 'hooks.remove',
        riskClass: 'admin',
        description: 'Remove a lifecycle hook',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: eng.remove(p.id) }),
      });
    },
    dispose() {
      onEngineReady?.(null);
      if (db) engine = undefined;
      else engine?.clear();
    },
  });
}
