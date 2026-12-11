import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved, assertSafeWorkspaceDir, readBoundedJsonStrict, runContained } from '@goodvibes/sandbox';

export type HookStage = 'pre-tool' | 'post-tool' | 'pre-turn' | 'post-turn';
export type HookAction = 'allow' | 'deny' | 'warn';
export type HookRunnerKind = 'pattern' | 'command' | 'http' | 'prompt';

export interface HookRule {
  readonly id: string;
  readonly name: string;
  readonly stage: HookStage;
  readonly toolPattern: string;
  readonly action: HookAction;
  readonly message: string;
  readonly priority: number;
  readonly runner?: HookRunnerKind | undefined;
  readonly command?: string | undefined;
  readonly url?: string | undefined;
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
  private readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;

  constructor(db?: Database, options?: { readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined }) {
    this.db = db;
    this.isNeverRun = options?.isNeverRun;
    if (db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_hooks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          stage TEXT NOT NULL,
          tool_pattern TEXT NOT NULL,
          action TEXT NOT NULL,
          message TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 100,
          runner TEXT,
          command TEXT,
          url TEXT
        );
      `);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_hooks)').all().map((c) => c.name));
      if (!cols.has('runner')) db.exec('ALTER TABLE mod_hooks ADD COLUMN runner TEXT');
      if (!cols.has('command')) db.exec('ALTER TABLE mod_hooks ADD COLUMN command TEXT');
      if (!cols.has('url')) db.exec('ALTER TABLE mod_hooks ADD COLUMN url TEXT');
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<
      { id: string; name: string; stage: string; tool_pattern: string; action: string; message: string; priority: number; runner: string | null; command: string | null; url: string | null },
      []
    >('SELECT id, name, stage, tool_pattern, action, message, priority, runner, command, url FROM mod_hooks ORDER BY priority ASC').all();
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
        ...(r.runner ? { runner: r.runner as HookRunnerKind } : {}),
        ...(r.command ? { command: r.command } : {}),
        ...(r.url ? { url: r.url } : {}),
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
    readonly runner?: HookRunnerKind | undefined;
    readonly command?: string | undefined;
    readonly url?: string | undefined;
  }): HookRule {
    const id = `hook_${randomUUID().slice(0, 10)}`;
    const runner = input.runner ?? (input.command ? 'command' : input.url ? 'http' : 'pattern');
    const rule: HookRule = {
      id,
      name: input.name.trim(),
      stage: input.stage,
      toolPattern: input.toolPattern.trim(),
      action: input.action,
      message: input.message.trim(),
      priority: input.priority ?? 100,
      runner,
      ...(input.command?.trim() ? { command: input.command.trim() } : {}),
      ...(input.url?.trim() ? { url: input.url.trim() } : {}),
    };
    this.rules.set(id, rule);
    this.db?.query(
      'INSERT OR REPLACE INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority, runner, command, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(rule.id, rule.name, rule.stage, rule.toolPattern, rule.action, rule.message, rule.priority, rule.runner ?? null, rule.command ?? null, rule.url ?? null);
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
      if (rule.runner === 'command' || rule.runner === 'http') continue;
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

  /** Async hook runner supporting pattern, contained `command`, SSRF-checked `http`, and advisory `prompt` hooks. */
  async dispatchAsync(
    stage: HookStage,
    toolName: string,
    context?: { readonly cwd?: string | undefined; readonly sessionId?: string | undefined; readonly summary?: string | undefined; readonly fetchImpl?: typeof fetch | undefined },
  ): Promise<HookDispatchResult> {
    const warnings: string[] = [];
    for (const rule of this.list()) {
      if (rule.stage !== stage) continue;
      if (!matchesToolPattern(rule.toolPattern, toolName)) continue;

      if (rule.runner === 'command' && rule.command) {
        const cwd = assertSafeWorkspaceDir(context?.cwd || process.cwd());
        const blockedReason = this.isNeverRun?.(rule.command, cwd);
        if (blockedReason) {
          return { allowed: false, warnings, deniedBy: rule.name, reason: `Hook command blocked by never-run policy: ${blockedReason}` };
        }
        const res = await runContained(['sh', '-c', rule.command], {
          cwd,
          workspaceRoot: cwd,
          useBubblewrap: true,
          timeoutMs: 15_000,
          maxOutputBytes: 64 * 1024,
          env: {
            GV_HOOK_STAGE: stage,
            GV_HOOK_TOOL: toolName,
            ...(context?.sessionId ? { GV_HOOK_SESSION_ID: context.sessionId } : {}),
          },
        });
        if (res.exitCode !== 0) {
          const reason = redactLocalText((res.stderr || res.stdout || rule.message).trim().slice(0, 300));
          return { allowed: false, warnings, deniedBy: rule.name, reason };
        }
        continue;
      }

      if (rule.runner === 'http' && rule.url) {
        const fetchImpl = context?.fetchImpl ?? fetch;
        const safeUrl = await assertSafeServiceBaseUrlResolved(rule.url, `Hook "${rule.name}" URL`, {
          allowQuery: true,
          ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
        });
        const resp = await fetchImpl(safeUrl, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ stage, toolName, sessionId: context?.sessionId, summary: context?.summary }),
        });
        if (!resp.ok) {
          return { allowed: false, warnings, deniedBy: rule.name, reason: `HTTP hook rejected (HTTP ${resp.status})` };
        }
        try {
          const data = (await readBoundedJsonStrict(resp, 32 * 1024, 'HTTP hook')) as { allow?: boolean; reason?: string };
          if (data.allow === false) {
            return { allowed: false, warnings, deniedBy: rule.name, reason: redactLocalText(data.reason ?? rule.message) };
          }
        } catch { /* non-JSON 2xx treated as allow */ }
        continue;
      }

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
  options?: { readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined },
): GoodVibesModule {
  let engine: HookChainEngine | undefined = engineOrDb instanceof HookChainEngine ? engineOrDb : undefined;
  const db = engineOrDb && !(engineOrDb instanceof HookChainEngine) ? engineOrDb : undefined;
  const getEngine = (): HookChainEngine => {
    engine ??= new HookChainEngine(db, options);
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-hooks',
      name: 'Lifecycle Hooks',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Ordered pre/post lifecycle hook chains with pattern, contained command, HTTP, and prompt runners',
      capabilities: ['hooks.register', 'hooks.list', 'hooks.dispatch', 'hooks.remove'],
    },
    setup(ctx) {
      const eng = getEngine();
      onEngineReady?.(eng);
      ctx.registerRpc({
        method: 'hooks.register',
        riskClass: 'admin',
        description: 'Register a lifecycle hook rule (pattern, contained command, HTTP, or prompt)',
        inputSchema: z.object({
          name: z.string().trim().min(1),
          stage: z.enum(['pre-tool', 'post-tool', 'pre-turn', 'post-turn']),
          toolPattern: z.string().trim().min(1),
          action: z.enum(['allow', 'deny', 'warn']),
          message: z.string().trim().min(1),
          priority: z.number().int().optional(),
          runner: z.enum(['pattern', 'command', 'http', 'prompt']).optional(),
          command: z.string().trim().min(1).optional(),
          url: z.string().url().optional(),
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
        riskClass: 'exec',
        description: 'Evaluate lifecycle hook chain for a stage and tool',
        inputSchema: z.object({
          stage: z.enum(['pre-tool', 'post-tool', 'pre-turn', 'post-turn']),
          toolName: z.string().min(1),
          cwd: z.string().optional(),
        }),
        handler: async (p) => eng.dispatchAsync(p.stage, p.toolName, { cwd: p.cwd }),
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
