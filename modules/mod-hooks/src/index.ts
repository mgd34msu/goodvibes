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
    return rule;
  }

  list(): HookRule[] {
    return [...this.rules.values()].sort((a, b) => a.priority - b.priority);
  }

  remove(id: string): boolean {
    return this.rules.delete(id);
  }

  clear(): void {
    this.rules.clear();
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

export function createHooksModule(engine = new HookChainEngine()): GoodVibesModule {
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
        handler: async (p) => engine.register(p),
      });
      ctx.registerRpc({
        method: 'hooks.list',
        riskClass: 'read',
        description: 'List registered lifecycle hooks',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ hooks: engine.list() }),
      });
      ctx.registerRpc({
        method: 'hooks.dispatch',
        riskClass: 'read',
        description: 'Evaluate lifecycle hook chain for a stage and tool',
        inputSchema: z.object({ stage: z.enum(['pre-tool', 'post-tool', 'pre-turn', 'post-turn']), toolName: z.string().min(1) }),
        handler: async (p) => engine.dispatch(p.stage, p.toolName),
      });
      ctx.registerRpc({
        method: 'hooks.remove',
        riskClass: 'admin',
        description: 'Remove a lifecycle hook',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: engine.remove(p.id) }),
      });
    },
    dispose() {
      engine.clear();
    },
  });
}
