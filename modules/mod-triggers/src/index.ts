import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface TriggerRule {
  readonly id: string;
  readonly name: string;
  readonly eventType: string;
  readonly contains?: string | undefined;
  readonly actionPrompt: string;
  readonly cooldownMs: number;
  readonly enabled: boolean;
  readonly lastFiredAt?: number | undefined;
}

export class TriggerEngine {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_triggers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        event_type TEXT NOT NULL,
        contains TEXT,
        action_prompt TEXT NOT NULL,
        cooldown_ms INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_fired_at INTEGER
      );
    `);
  }

  create(input: {
    readonly name: string;
    readonly eventType: string;
    readonly contains?: string | undefined;
    readonly actionPrompt: string;
    readonly cooldownMs?: number | undefined;
  }): TriggerRule {
    const name = redactLocalText(input.name.trim());
    const eventType = input.eventType.trim();
    const actionPrompt = redactLocalText(input.actionPrompt.trim());
    const contains = input.contains !== undefined ? redactLocalText(input.contains) : undefined;
    if (!name || !eventType || !actionPrompt) {
      throw new Error('Trigger name, eventType, and actionPrompt cannot be empty');
    }
    const id = `trig_${randomUUID().slice(0, 10)}`;
    const cooldownMs = Math.max(0, input.cooldownMs ?? 0);
    this.db.query(
      'INSERT INTO mod_triggers (id, name, event_type, contains, action_prompt, cooldown_ms, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)',
    ).run(id, name, eventType, contains ?? null, actionPrompt, cooldownMs);
    return {
      id,
      name,
      eventType,
      ...(contains !== undefined ? { contains } : {}),
      actionPrompt,
      cooldownMs,
      enabled: true,
    };
  }

  list(): TriggerRule[] {
    return this.db.query<
      { id: string; name: string; event_type: string; contains: string | null; action_prompt: string; cooldown_ms: number; enabled: number; last_fired_at: number | null },
      []
    >('SELECT * FROM mod_triggers ORDER BY rowid DESC').all().map((r) => ({
      id: r.id,
      name: r.name,
      eventType: r.event_type,
      ...(r.contains !== null ? { contains: r.contains } : {}),
      actionPrompt: r.action_prompt,
      cooldownMs: r.cooldown_ms,
      enabled: r.enabled === 1,
      ...(r.last_fired_at !== null ? { lastFiredAt: r.last_fired_at } : {}),
    }));
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_triggers WHERE id = ?').run(id).changes > 0;
  }

  evaluate(eventType: string, payloadText: string, now = Date.now()): TriggerRule[] {
    const fired: TriggerRule[] = [];
    for (const rule of this.list()) {
      if (!rule.enabled) continue;
      if (rule.eventType !== '*' && rule.eventType !== eventType) continue;
      if (rule.contains && !payloadText.includes(rule.contains)) continue;
      if (rule.lastFiredAt !== undefined && now - rule.lastFiredAt < rule.cooldownMs) continue;
      this.db.query('UPDATE mod_triggers SET last_fired_at = ? WHERE id = ?').run(now, rule.id);
      fired.push({ ...rule, lastFiredAt: now });
    }
    return fired;
  }
}

export function createTriggersModule(
  db: Database,
  onEngineReady?: (engine: TriggerEngine | null) => void,
): GoodVibesModule {
  let engine: TriggerEngine | null = null;
  const getEngine = (): TriggerEngine => {
    if (!engine) engine = new TriggerEngine(db);
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-triggers',
      name: 'Event Triggers',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Event-driven trigger rules with bounded cooldowns',
      capabilities: ['triggers.create', 'triggers.list', 'triggers.evaluate', 'triggers.delete'],
    },
    setup(ctx) {
      onEngineReady?.(getEngine());
      ctx.registerRpc({
        method: 'triggers.create',
        riskClass: 'write',
        description: 'Create an event trigger rule',
        inputSchema: z.object({
          name: z.string().trim().min(1),
          eventType: z.string().trim().min(1),
          contains: z.string().optional(),
          actionPrompt: z.string().trim().min(1),
          cooldownMs: z.number().int().nonnegative().optional(),
        }),
        handler: async (p) => getEngine().create(p),
      });
      ctx.registerRpc({
        method: 'triggers.list',
        riskClass: 'read',
        description: 'List trigger rules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ triggers: getEngine().list() }),
      });
      ctx.registerRpc({
        method: 'triggers.evaluate',
        riskClass: 'write',
        description: 'Evaluate an event against active trigger rules and record cooldown firings',
        inputSchema: z.object({ eventType: z.string().min(1), payloadText: z.string() }),
        handler: async (p) => ({ fired: getEngine().evaluate(p.eventType, p.payloadText) }),
      });
      ctx.registerRpc({
        method: 'triggers.delete',
        riskClass: 'write',
        description: 'Delete a trigger rule',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getEngine().delete(p.id) }),
      });
    },
    dispose() {
      onEngineReady?.(null);
    },
  });
}
