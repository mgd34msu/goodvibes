import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved, assertSafeWorkspaceDir, readBoundedJsonStrict, runContained } from '@goodvibes/sandbox';
import { hookContractSearchBattery } from './batteries.ts';

export * from './batteries.ts';

export type HookStage = 'pre-tool' | 'post-tool' | 'pre-turn' | 'post-turn';
export type HookAction = 'allow' | 'deny' | 'warn' | 'ask';
export type HookRunnerKind = 'pattern' | 'command' | 'http' | 'prompt';

export interface HookRule {
  readonly id: string;
  readonly name: string;
  readonly stage: HookStage;
  /** Supports exact tool name, wildcard glob (`git_*`), `Phase:Category:Specific` event paths, or `effect:<riskClass>`. */
  readonly toolPattern: string;
  readonly action: HookAction;
  readonly message: string;
  readonly priority: number;
  readonly runner?: HookRunnerKind | undefined;
  readonly command?: string | undefined;
  readonly url?: string | undefined;
  /** Fire-and-forget background execution — strictly allowed ONLY on post-* stages. */
  readonly asyncBackground?: boolean | undefined;
}

export interface HookDispatchResult {
  readonly allowed: boolean;
  readonly decision?: 'allow' | 'deny' | 'ask' | undefined;
  readonly warnings: readonly string[];
  readonly matchedAllowBy?: string | undefined;
  readonly deniedBy?: string | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Record<string, unknown> | undefined;
  readonly additionalContext?: readonly string[] | undefined;
}

export interface HookTraceRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly stage: HookStage;
  readonly target: string;
  readonly decision: string;
  readonly durationMs: number;
  readonly detail?: string | undefined;
  readonly createdAt: number;
}

const MAX_HOOK_TRACES = 500;

/**
 * Linear-time two-pointer wildcard glob matcher (`*` matches 0+ chars) — guaranteed O(N*M) worst case,
 * completely immune to regex catastrophic backtracking ReDoS.
 */
function matchGlob(pattern: string, target: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === target;
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < target.length) {
    if (pi < pattern.length && pattern[pi] === target[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

/**
 * Match a hook pattern against tool name, optional `effect:<class>` matcher, or `Phase:Category:Specific` event path.
 */
export function matchesHookPattern(
  pattern: string,
  target: string,
  meta?: { readonly effectClass?: string | undefined; readonly eventPath?: string | undefined },
): boolean {
  const p = pattern.trim();
  if (p.startsWith('effect:')) {
    const want = p.slice('effect:'.length).trim().toLowerCase();
    return Boolean(meta?.effectClass && matchGlob(want, meta.effectClass.toLowerCase()));
  }
  if (p.includes(':') && meta?.eventPath) {
    return matchGlob(p.toLowerCase(), meta.eventPath.toLowerCase());
  }
  return matchGlob(p, target);
}

function parseRichHookJson(raw: string): {
  readonly decision?: 'allow' | 'deny' | 'ask' | undefined;
  readonly allow?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Record<string, unknown> | undefined;
  readonly additionalContext?: string | undefined;
} | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const dec = parsed['decision'];
    const decision = dec === 'allow' || dec === 'deny' || dec === 'ask' ? dec : undefined;
    const allow = typeof parsed['allow'] === 'boolean' ? parsed['allow'] : undefined;
    const reason = typeof parsed['reason'] === 'string' ? parsed['reason'] : undefined;
    const updatedInput = parsed['updatedInput'] && typeof parsed['updatedInput'] === 'object' && !Array.isArray(parsed['updatedInput'])
      ? (parsed['updatedInput'] as Record<string, unknown>)
      : undefined;
    const additionalContext = typeof parsed['additionalContext'] === 'string' ? parsed['additionalContext'] : undefined;
    return {
      ...(decision ? { decision } : {}),
      ...(allow !== undefined ? { allow } : {}),
      ...(reason ? { reason } : {}),
      ...(updatedInput ? { updatedInput } : {}),
      ...(additionalContext ? { additionalContext } : {}),
    };
  } catch {
    return null;
  }
}

export class HookChainEngine {
  private readonly rules = new Map<string, HookRule>();
  private readonly db?: Database | undefined;
  private readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
  private readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  private readonly memoryTraces: HookTraceRecord[] = [];

  constructor(
    db?: Database,
    options?: {
      readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    },
  ) {
    this.db = db;
    this.isNeverRun = options?.isNeverRun;
    this.judgmentPort = options?.judgmentPort;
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
          url TEXT,
          async_background INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS mod_hook_traces (
          id TEXT PRIMARY KEY,
          rule_id TEXT NOT NULL,
          rule_name TEXT NOT NULL,
          stage TEXT NOT NULL,
          target TEXT NOT NULL,
          decision TEXT NOT NULL,
          duration_ms INTEGER NOT NULL,
          detail TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_hook_traces_created ON mod_hook_traces(created_at DESC);
      `);
      const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_hooks)').all().map((c) => c.name));
      if (!cols.has('runner')) db.exec('ALTER TABLE mod_hooks ADD COLUMN runner TEXT');
      if (!cols.has('command')) db.exec('ALTER TABLE mod_hooks ADD COLUMN command TEXT');
      if (!cols.has('url')) db.exec('ALTER TABLE mod_hooks ADD COLUMN url TEXT');
      if (!cols.has('async_background')) db.exec('ALTER TABLE mod_hooks ADD COLUMN async_background INTEGER NOT NULL DEFAULT 0');
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<
      {
        id: string; name: string; stage: string; tool_pattern: string; action: string; message: string;
        priority: number; runner: string | null; command: string | null; url: string | null; async_background: number | null;
      },
      []
    >('SELECT id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background FROM mod_hooks ORDER BY priority ASC').all();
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
        ...(r.async_background === 1 ? { asyncBackground: true } : {}),
      });
    }
  }

  private recordTrace(entry: Omit<HookTraceRecord, 'id' | 'createdAt'>): void {
    const rec: HookTraceRecord = {
      id: `htr_${randomUUID().slice(0, 10)}`,
      ...entry,
      ...(entry.detail ? { detail: redactLocalText(entry.detail).slice(0, 300) } : {}),
      createdAt: Date.now(),
    };
    if (this.db) {
      this.db.query(
        'INSERT INTO mod_hook_traces (id, rule_id, rule_name, stage, target, decision, duration_ms, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(rec.id, rec.ruleId, rec.ruleName, rec.stage, rec.target, rec.decision, rec.durationMs, rec.detail ?? null, rec.createdAt);
      this.db.query(
        'DELETE FROM mod_hook_traces WHERE id NOT IN (SELECT id FROM mod_hook_traces ORDER BY created_at DESC, rowid DESC LIMIT ?)',
      ).run(MAX_HOOK_TRACES);
    } else {
      this.memoryTraces.unshift(rec);
      if (this.memoryTraces.length > MAX_HOOK_TRACES) this.memoryTraces.length = MAX_HOOK_TRACES;
    }
  }

  listTraces(limit = 50): HookTraceRecord[] {
    const clamped = Math.max(1, Math.min(MAX_HOOK_TRACES, limit));
    if (!this.db) return this.memoryTraces.slice(0, clamped);
    return this.db.query<
      { id: string; rule_id: string; rule_name: string; stage: string; target: string; decision: string; duration_ms: number; detail: string | null; created_at: number },
      [number]
    >('SELECT * FROM mod_hook_traces ORDER BY created_at DESC, rowid DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      ruleId: r.rule_id,
      ruleName: r.rule_name,
      stage: r.stage as HookStage,
      target: r.target,
      decision: r.decision,
      durationMs: r.duration_ms,
      ...(r.detail ? { detail: r.detail } : {}),
      createdAt: r.created_at,
    }));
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
    readonly asyncBackground?: boolean | undefined;
  }): HookRule {
    if (input.asyncBackground && (input.stage === 'pre-tool' || input.stage === 'pre-turn')) {
      throw new Error(`Background async hooks are forbidden on blocking stage "${input.stage}" (only allowed on post-tool / post-turn).`);
    }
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
      ...(input.asyncBackground ? { asyncBackground: true } : {}),
    };
    this.rules.set(id, rule);
    this.db?.query(
      'INSERT OR REPLACE INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(rule.id, rule.name, rule.stage, rule.toolPattern, rule.action, rule.message, rule.priority, rule.runner ?? null, rule.command ?? null, rule.url ?? null, rule.asyncBackground ? 1 : 0);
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

  dispatch(
    stage: HookStage,
    toolName: string,
    meta?: { readonly effectClass?: string | undefined; readonly eventPath?: string | undefined },
  ): HookDispatchResult {
    const warnings: string[] = [];
    for (const rule of this.list()) {
      if (rule.stage !== stage) continue;
      if (!matchesHookPattern(rule.toolPattern, toolName, meta)) continue;
      if (rule.runner === 'command' || rule.runner === 'http' || rule.runner === 'prompt') continue;
      const t0 = Date.now();
      if (rule.action === 'allow') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: Date.now() - t0 });
        return { allowed: true, decision: 'allow', warnings, matchedAllowBy: rule.name };
      }
      if (rule.action === 'deny') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: Date.now() - t0, detail: rule.message });
        return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: rule.message };
      }
      if (rule.action === 'ask') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: Date.now() - t0, detail: rule.message });
        return { allowed: false, decision: 'ask', warnings, deniedBy: rule.name, reason: rule.message };
      }
      if (rule.action === 'warn') {
        warnings.push(`${rule.name}: ${rule.message}`);
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'warn', durationMs: Date.now() - t0, detail: rule.message });
      }
    }
    return { allowed: true, decision: 'allow', warnings };
  }

  /** Async hook runner supporting pattern, contained `command` (rich JSON output), SSRF-checked `http`, effect/event-path matchers, traces, and post-hook background execution. */
  async dispatchAsync(
    stage: HookStage,
    toolName: string,
    context?: {
      readonly cwd?: string | undefined;
      readonly sessionId?: string | undefined;
      readonly summary?: string | undefined;
      readonly effectClass?: string | undefined;
      readonly eventPath?: string | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
    },
  ): Promise<HookDispatchResult> {
    const warnings: string[] = [];
    const additionalContext: string[] = [];
    let updatedInput: Record<string, unknown> | undefined;

    for (const rule of this.list()) {
      if (rule.stage !== stage) continue;
      if (!matchesHookPattern(rule.toolPattern, toolName, context)) continue;

      if (rule.runner === 'command' && rule.command) {
        const cwd = assertSafeWorkspaceDir(context?.cwd || process.cwd());
        const blockedReason = this.isNeverRun?.(rule.command, cwd);
        if (blockedReason) {
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: blockedReason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: `Hook command blocked by never-run policy: ${blockedReason}` };
        }
        const runCmd = async () => runContained(['sh', '-c', rule.command!], {
          cwd,
          workspaceRoot: cwd,
          useBubblewrap: true,
          timeoutMs: 15_000,
          maxOutputBytes: 64 * 1024,
          env: {
            GV_HOOK_STAGE: stage,
            GV_HOOK_TOOL: toolName,
            ...(context?.sessionId ? { GV_HOOK_SESSION_ID: context.sessionId } : {}),
            ...(context?.effectClass ? { GV_HOOK_EFFECT: context.effectClass } : {}),
          },
        });
        if (rule.asyncBackground && (stage === 'post-tool' || stage === 'post-turn')) {
          void runCmd().catch(() => { /* fire-and-forget post hook */ });
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'background', durationMs: 0 });
          continue;
        }
        const t0 = Date.now();
        const res = await runCmd();
        const dur = Date.now() - t0;
        if (res.exitCode !== 0) {
          const reason = redactLocalText((res.stderr || res.stdout || rule.message).trim().slice(0, 300));
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason };
        }
        const rich = parseRichHookJson(res.stdout);
        if (rich) {
          if (rich.additionalContext) additionalContext.push(redactLocalText(rich.additionalContext));
          if (rich.updatedInput) updatedInput = rich.updatedInput;
          if (rich.decision === 'deny' || rich.allow === false) {
            const reason = redactLocalText(rich.reason ?? rule.message);
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (rich.decision === 'ask') {
            const reason = redactLocalText(rich.reason ?? rule.message);
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'ask', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
        }
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: dur });
        continue;
      }

      if (rule.runner === 'http' && rule.url) {
        const fetchImpl = context?.fetchImpl ?? fetch;
        const safeUrl = await assertSafeServiceBaseUrlResolved(rule.url, `Hook "${rule.name}" URL`, {
          allowQuery: true,
          ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
        });
        const invokeHttp = async () => fetchImpl(safeUrl, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            stage,
            toolName,
            sessionId: context?.sessionId,
            summary: context?.summary,
            effectClass: context?.effectClass,
            eventPath: context?.eventPath,
          }),
        });
        if (rule.asyncBackground && (stage === 'post-tool' || stage === 'post-turn')) {
          void invokeHttp().then((r) => r.body?.cancel().catch(() => {})).catch(() => {});
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'background', durationMs: 0 });
          continue;
        }
        const t0 = Date.now();
        const resp = await invokeHttp();
        const dur = Date.now() - t0;
        if (!resp.ok) {
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: `HTTP ${resp.status}` });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: `HTTP hook rejected (HTTP ${resp.status})` };
        }
        const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
        const isJsonResp = contentType.includes('application/json') || contentType === '';
        if (isJsonResp) {
          let data: {
            allow?: boolean; decision?: 'allow' | 'deny' | 'ask'; reason?: string;
            updatedInput?: Record<string, unknown>; additionalContext?: string;
          };
          try {
            data = (await readBoundedJsonStrict(resp, 32 * 1024, 'HTTP hook')) as typeof data;
          } catch (err) {
            const detail = redactLocalText(err instanceof Error ? err.message : 'Malformed or oversized JSON from HTTP hook');
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: `HTTP hook returned invalid JSON response: ${detail}` };
          }
          if (typeof data.additionalContext === 'string') additionalContext.push(redactLocalText(data.additionalContext));
          if (data.updatedInput && typeof data.updatedInput === 'object' && !Array.isArray(data.updatedInput)) {
            updatedInput = data.updatedInput;
          }
          if (data.allow === false || data.decision === 'deny') {
            const reason = redactLocalText(data.reason ?? rule.message);
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason };
          }
          if (data.decision === 'ask') {
            const reason = redactLocalText(data.reason ?? rule.message);
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'ask', warnings, deniedBy: rule.name, reason };
          }
        } else {
          await resp.body?.cancel().catch(() => {});
        }
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: dur });
        continue;
      }

      if (rule.runner === 'prompt') {
        const port = this.judgmentPort?.();
        if (!port) {
          // Without a System One port, fail-closed for deny/ask rules and NEVER silently auto-allow
          if (rule.action === 'deny' || rule.action === 'ask') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: rule.action, durationMs: 0, detail: 'Prompt hook evaluation unavailable' });
            return { allowed: false, decision: rule.action, warnings, deniedBy: rule.name, reason: rule.message };
          }
          continue;
        }
        const t0 = Date.now();
        try {
          const run = await hookContractSearchBattery.run(
            port,
            { ruleDescription: rule.message, toolName, summary: context?.summary ?? '' },
            { site: 'mod-hooks.prompt-rule' },
          );
          const dur = Date.now() - t0;
          const reading = run.readings.applies;
          if (reading.outcome !== 'act') {
            // Abstain / uncertainty: fail-closed for deny/ask rules, skip allow/warn rules
            if (rule.action === 'deny' || rule.action === 'ask') {
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: rule.action, durationMs: dur, detail: 'Prompt hook abstained (fail-closed)' });
              return { allowed: false, decision: rule.action, warnings, deniedBy: rule.name, reason: rule.message };
            }
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur });
            continue;
          }
          if (reading.verdict !== 'yes') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur });
            continue;
          }
        } catch {
          if (rule.action === 'deny' || rule.action === 'ask') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: rule.action, durationMs: 0, detail: 'Prompt hook evaluation unavailable' });
            return { allowed: false, decision: rule.action, warnings, deniedBy: rule.name, reason: rule.message };
          }
          continue;
        }
      }

      if (rule.action === 'allow') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: 0 });
        return {
          allowed: true,
          decision: 'allow',
          warnings,
          matchedAllowBy: rule.name,
          ...(updatedInput ? { updatedInput } : {}),
          ...(additionalContext.length ? { additionalContext } : {}),
        };
      }
      if (rule.action === 'deny' || rule.action === 'ask') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: rule.action, durationMs: 0, detail: rule.message });
        return {
          allowed: false,
          decision: rule.action,
          warnings,
          deniedBy: rule.name,
          reason: rule.message,
          ...(additionalContext.length ? { additionalContext } : {}),
        };
      }
      if (rule.action === 'warn') {
        warnings.push(`${rule.name}: ${rule.message}`);
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'warn', durationMs: 0, detail: rule.message });
      }
    }
    return {
      allowed: true,
      decision: 'allow',
      warnings,
      ...(updatedInput ? { updatedInput } : {}),
      ...(additionalContext.length ? { additionalContext } : {}),
    };
  }
}

export function createHooksModule(
  engineOrDb?: HookChainEngine | Database,
  onEngineReady?: (engine: HookChainEngine | null) => void,
  options?: {
    readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  },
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
      description: 'Pre/post tool and turn hook rules supporting effect/event-path matchers, rich JSON decisions, bounded trace logs, and async post-hooks',
      capabilities: ['hooks.register', 'hooks.list', 'hooks.remove', 'hooks.dispatch', 'hooks.traces'],
    },
    setup(ctx) {
      const eng = getEngine();
      onEngineReady?.(eng);
      ctx.registerRpc({
        method: 'hooks.register',
        riskClass: 'admin',
        description: 'Register a lifecycle hook rule (asyncBackground forbidden on pre-* stages)',
        inputSchema: z.object({
          name: z.string().min(1),
          stage: z.enum(['pre-tool', 'post-tool', 'pre-turn', 'post-turn']),
          toolPattern: z.string().min(1),
          action: z.enum(['allow', 'deny', 'warn', 'ask']),
          message: z.string().min(1),
          priority: z.number().int().optional(),
          runner: z.enum(['pattern', 'command', 'http', 'prompt']).optional(),
          command: z.string().optional(),
          url: z.string().url().optional(),
          asyncBackground: z.boolean().optional(),
        }),
        handler: async (p) => eng.register(p),
      });
      ctx.registerRpc({
        method: 'hooks.list',
        riskClass: 'read',
        description: 'List registered lifecycle hook rules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ rules: eng.list() }),
      });
      ctx.registerRpc({
        method: 'hooks.remove',
        riskClass: 'admin',
        description: 'Remove a lifecycle hook rule',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: eng.remove(p.id) }),
      });
      ctx.registerRpc({
        method: 'hooks.dispatch',
        riskClass: 'read',
        description: 'Test-dispatch a hook stage against registered rules',
        inputSchema: z.object({
          stage: z.enum(['pre-tool', 'post-tool', 'pre-turn', 'post-turn']),
          toolName: z.string().min(1),
          effectClass: z.string().optional(),
          eventPath: z.string().optional(),
        }),
        handler: async (p) => eng.dispatch(p.stage, p.toolName, { effectClass: p.effectClass, eventPath: p.eventPath }),
      });
      ctx.registerRpc({
        method: 'hooks.traces',
        riskClass: 'read',
        description: 'Inspect recent hook execution traces',
        inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
        handler: async (p) => ({ traces: eng.listTraces(p?.limit ?? 50) }),
      });
    },
    dispose() {
      onEngineReady?.(null);
      engine = undefined;
    },
  });
}
