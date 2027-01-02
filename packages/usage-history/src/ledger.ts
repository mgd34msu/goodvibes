/** What every reply in GoodVibes used, as the program that gave it said. */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { UsageCount, UsageReplies } from '@goodvibes/contracts/usage';
import { costsFromRunningTotals, runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { serverOfCall, toolsUsed, type CalledTool, type ToolsUsed } from './tools-used.ts';

export { serverOfCall, toolsUsed, type CalledTool, type ToolsUsed } from './tools-used.ts';

export const MAX_RECORDED_TOKENS_PER_TURN = 1_000_000_000;
export const MAX_RECORDED_COST_USD = 1_000_000;

const LEDGER_DDL = `
  CREATE TABLE usage_ledger (
    place INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    agent TEXT,
    conversation TEXT,
    folder TEXT,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    recorded_at INTEGER NOT NULL
  );
  CREATE INDEX idx_usage_ledger_recorded ON usage_ledger(recorded_at);
  CREATE INDEX idx_usage_ledger_session ON usage_ledger(session_id);
  CREATE INDEX idx_usage_ledger_conversation ON usage_ledger(conversation) WHERE conversation IS NOT NULL;
`;

/**
 * Up to 4.3.0 the observability module kept the ledger, while it was on, and recorded a cost nobody had named as 0.
 * Only Claude Code and OpenCode name one for every reply, so only their 0 stands for a reply that cost nothing.
 */
const CARRY_FORWARD = `
  INSERT INTO usage_ledger (id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, recorded_at)
  SELECT id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens,
    CASE WHEN cost_usd = 0 AND driver_id NOT IN ('claude-code', 'opencode') THEN NULL ELSE cost_usd END, recorded_at
  FROM mod_usage_ledger ORDER BY recorded_at, rowid
`;

/** The module recorded the running total of a Claude Code conversation on each turn; its second migration corrects that. */
function correctClaudeCodeCosts(db: Database): void {
  const isCorrected = db.query("SELECT 1 FROM schema_migrations WHERE namespace = 'mod-observe' AND version = 2").get() !== null;
  if (isCorrected) return;
  const rows = db.query<{ place: number; sessionId: string; total: number }, []>(
    "SELECT place, session_id AS sessionId, cost_usd AS total FROM usage_ledger WHERE driver_id = 'claude-code' ORDER BY session_id, place",
  ).all();
  const costs = costsFromRunningTotals(rows);
  const update = db.query('UPDATE usage_ledger SET cost_usd = ? WHERE place = ?');
  rows.forEach((row, index) => update.run(costs[index] ?? row.total, row.place));
}

const hasTable = (db: Database, name: string): boolean =>
  db.query<{ n: number }, [string]>("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;

/**
 * `usage_replies` has how long each reply was worked on, without the time it was paused. `ended_at` is NULL for one that has
 * not come to its end, and `thinking` for one from before it was noted. `usage_tools` counts the replies that took in a skill,
 * and the calls of the tools of a plugin or an MCP server. Both outlive the chats.
 */
const REPLIES_DDL = `
  CREATE TABLE usage_replies (
    turn_id TEXT PRIMARY KEY,
    thinking TEXT,
    took_ms INTEGER NOT NULL,
    ended_at INTEGER
  ) WITHOUT ROWID;
  CREATE TABLE usage_tools (
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    uses INTEGER NOT NULL,
    PRIMARY KEY (kind, name)
  ) WITHOUT ROWID;
`;

/** What was given here and not brought in from elsewhere: a message is changed for the last time when its reply ends. */
const REPLIES_THERE = `
  INSERT INTO usage_replies (turn_id, took_ms, ended_at)
  SELECT turn_id, max(0, max(updated_at) - min(created_at)), max(updated_at) FROM messages
  WHERE role = 'assistant' AND turn_id IS NOT NULL AND is_from_elsewhere IS NULL
    AND session_id IN (SELECT session_id FROM usage_ledger)
  GROUP BY turn_id HAVING sum(delivery_state <> 'sent') = 0
`;

function addTools(db: Database, { skills, plugins }: ToolsUsed): void {
  const add = db.query(`
    INSERT INTO usage_tools (kind, name, uses) VALUES (?, ?, ?) ON CONFLICT (kind, name) DO UPDATE SET uses = uses + excluded.uses
  `);
  for (const skill of skills) add.run('skill', skill, 1);
  for (const [plugin, uses] of plugins) add.run('plugin', plugin, uses);
}

function countToolsThere(db: Database): void {
  const rows = db.query<{ calls: string }, []>(`
    SELECT json_group_array(json_object('toolName', call.value ->> 'toolName', 'label', call.value ->> 'label')) AS calls
    FROM messages, json_each(tools_json) AS call
    WHERE role = 'assistant' AND turn_id IS NOT NULL AND is_from_elsewhere IS NULL AND session_id IN (SELECT session_id FROM usage_ledger)
      AND (instr(tools_json, 'mcp') > 0 OR instr(tools_json, 'Reading skill ') > 0 OR instr(tools_json, 'SKILL.md') > 0)
      AND call.value ->> 'toolName' IS NOT NULL AND call.value ->> 'label' IS NOT NULL
    GROUP BY turn_id
  `).all();
  for (const { calls } of rows) addTools(db, toolsUsed(JSON.parse(calls) as readonly CalledTool[], serverOfCall));
}

/**
 * `by_hand` is what the user added of use that GoodVibes did not see. Up to 4.7.1 only its missing folder and conversation told
 * it from a reply, and for a program with records of its own it was not counted: that goes to the end, where it is taken over.
 */
const ADDED_BY_HAND = `
  ALTER TABLE usage_ledger ADD COLUMN by_hand INTEGER NOT NULL DEFAULT 0;
  UPDATE usage_ledger SET by_hand = 1, place = place + (SELECT max(place) FROM usage_ledger)
  WHERE folder IS NULL AND conversation IS NULL AND driver_id NOT IN ('native', 'acp')
    AND recorded_at > (SELECT applied_at FROM schema_migrations WHERE namespace = 'usage-ledger' AND version = 1);
`;

const MIGRATIONS: readonly SchemaMigrationSpec[] = [{
  version: 1,
  name: 'usage_ledger_v1',
  checksumSource: LEDGER_DDL + CARRY_FORWARD,
  up(db) {
    runStatements(db, LEDGER_DDL);
    if (!hasTable(db, 'mod_usage_ledger')) return;
    db.exec(CARRY_FORWARD);
    correctClaudeCodeCosts(db);
  },
}, {
  version: 2,
  name: 'usage_replies',
  checksumSource: REPLIES_DDL + REPLIES_THERE,
  up(db) {
    runStatements(db, REPLIES_DDL);
    if (!hasTable(db, 'messages')) return;
    db.exec(REPLIES_THERE);
    countToolsThere(db);
  },
}, {
  version: 3,
  name: 'usage_added_by_hand',
  checksumSource: ADDED_BY_HAND,
  up: (db) => { runStatements(db, ADDED_BY_HAND); },
}];

export interface ReplyUsage {
  readonly sessionId: string;
  readonly driverId: string;
  /** Which agent it was, for the driver that runs any ACP agent. */
  readonly agent?: string | undefined;
  /** The program's own id of the conversation, by which its records name it. */
  readonly conversation?: string | undefined;
  readonly folder?: string | undefined;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly thinkingTokens?: number | undefined;
  /** Missing when it is not known. */
  readonly costUsd?: number | undefined;
  /** The user added it: GoodVibes did not see it, and neither do the records of the program have it. */
  readonly isByHand?: boolean | undefined;
}

/** A reply, or the part of it since it went on after a pause. */
export interface ReplyWork {
  readonly turnId: string;
  /** The thinking level it was asked for at; empty for the one the model has by itself. */
  readonly thinking: string;
  readonly tookMs: number;
  /** It came to its end, and wasn't stopped. */
  readonly isWhole: boolean;
  readonly tools: ToolsUsed;
}

export interface LedgerRow {
  /** Where the row stands in the ledger; later rows stand further on. */
  readonly place: number;
  readonly id: string;
  readonly sessionId: string;
  readonly driverId: string;
  readonly agent: string | null;
  readonly folder: string | null;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thinkingTokens: number;
  readonly costUsd: number | null;
  readonly recordedAt: number;
  readonly isByHand: 0 | 1;
}

export function clampTokenCount(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_RECORDED_TOKENS_PER_TURN, Math.floor(value)));
}

export function recordedCost(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(MAX_RECORDED_COST_USD, value)) : undefined;
}

export class UsageLedger {
  constructor(private readonly db: Database) {
    runSchemaMigrations(db, 'usage-ledger', MIGRATIONS);
  }

  recordUsage(used: ReplyUsage): { readonly id: string; readonly recordedAt: number } {
    const id = `usg_${randomUUID().slice(0, 10)}`;
    const recordedAt = Date.now();
    const named = (text: string, length: number): string => text.trim().slice(0, length);
    this.db.query(`
      INSERT INTO usage_ledger (id, session_id, driver_id, agent, conversation, folder, model, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, thinking_tokens, cost_usd, recorded_at, by_hand)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      named(used.sessionId, 256) || 'unknown',
      named(used.driverId, 128) || 'unknown',
      used.agent ?? null,
      used.conversation ?? null,
      used.folder ?? null,
      named(used.model, 256) || 'unknown',
      clampTokenCount(used.inputTokens),
      clampTokenCount(used.outputTokens),
      clampTokenCount(used.cacheReadTokens ?? 0),
      clampTokenCount(used.cacheWriteTokens ?? 0),
      clampTokenCount(used.thinkingTokens ?? 0),
      recordedCost(used.costUsd) ?? null,
      recordedAt,
      used.isByHand === true,
    );
    return { id, recordedAt };
  }

  recordReply({ turnId, thinking, tookMs, isWhole, tools }: ReplyWork): void {
    this.db.transaction(() => {
      this.db.query(`
        INSERT INTO usage_replies (turn_id, thinking, took_ms, ended_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (turn_id) DO UPDATE SET thinking = excluded.thinking, took_ms = took_ms + excluded.took_ms, ended_at = excluded.ended_at
      `).run(turnId, thinking, Math.max(0, Math.round(tookMs)), isWhole ? Date.now() : null);
      addTools(this.db, tools);
    })();
  }

  /** What all replies come to that were given here. */
  replies(): UsageReplies {
    const longest = this.db.query<{ took: number | null }, []>('SELECT max(took_ms) AS took FROM usage_replies WHERE ended_at IS NOT NULL').get();
    const thinking = this.db.query<UsageCount, []>(
      'SELECT thinking AS name, count(*) AS count FROM usage_replies WHERE thinking IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1',
    ).all();
    const uses = this.db.query<UsageCount, [string]>('SELECT name, uses AS count FROM usage_tools WHERE kind = ? ORDER BY uses DESC, name');
    return {
      ...(typeof longest?.took === 'number' ? { longestMs: longest.took } : {}),
      thinking,
      skills: uses.all('skill'),
      plugins: uses.all('plugin'),
    };
  }

  /** What a reply has cost, known only after it was recorded. The answer is what was recorded of its cost until then. */
  recordCost(id: string, costUsd: number): number {
    const row = this.db.query<{ cost: number | null }, [string]>('SELECT cost_usd AS cost FROM usage_ledger WHERE id = ?').get(id);
    this.db.query('UPDATE usage_ledger SET cost_usd = ? WHERE id = ?').run(recordedCost(costUsd) ?? null, id);
    return row?.cost ?? 0;
  }

  /** The rows of these drivers that stand after `place`, and what was added by hand for any program, oldest first. */
  rowsAfter(place: number, driverIds: readonly string[], limit: number): LedgerRow[] {
    return this.db.query<LedgerRow, [number, string, number]>(`
      SELECT place, id, session_id AS sessionId, driver_id AS driverId, agent, folder, model, input_tokens AS inputTokens,
        output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
        thinking_tokens AS thinkingTokens, cost_usd AS costUsd, recorded_at AS recordedAt, by_hand AS isByHand
      FROM usage_ledger
      WHERE place > ? AND (by_hand = 1 OR driver_id IN (SELECT value FROM json_each(?)))
      ORDER BY place LIMIT ?
    `).all(place, JSON.stringify(driverIds), limit);
  }

  lastPlace(): number {
    return this.db.query<{ place: number | null }, []>('SELECT max(place) AS place FROM usage_ledger').get()?.place ?? 0;
  }

  /** What a session has cost so far, as far as it is known. */
  spentIn(sessionId: string): number {
    return this.db.query<{ spent: number | null }, [string]>('SELECT sum(cost_usd) AS spent FROM usage_ledger WHERE session_id = ?').get(sessionId)?.spent ?? 0;
  }

  /** The programs a session used, each with the conversations it had with them. */
  programsOf(sessionId: string): ReadonlyArray<{ readonly driverId: string; readonly agent: string | null; readonly conversation: string | null }> {
    return this.db.query<{ driverId: string; agent: string | null; conversation: string | null }, [string]>(
      'SELECT DISTINCT driver_id AS driverId, agent, conversation FROM usage_ledger WHERE session_id = ?',
    ).all(sessionId);
  }

  /** The last conversation a session had with a program, as the program names it. */
  lastConversation(sessionId: string, driverId: string): string | undefined {
    return this.db.query<{ conversation: string }, [string, string]>(
      'SELECT conversation FROM usage_ledger WHERE session_id = ? AND driver_id = ? AND conversation IS NOT NULL ORDER BY place DESC LIMIT 1',
    ).get(sessionId, driverId)?.conversation;
  }

  /** The session a conversation of a program was held in. */
  sessionOf(conversation: string): string | undefined {
    return this.db.query<{ sessionId: string }, [string]>(
      'SELECT session_id AS sessionId FROM usage_ledger WHERE conversation = ? ORDER BY place DESC LIMIT 1',
    ).get(conversation)?.sessionId;
  }

  /** Those of these sessions in which a reply was given, also when they have been deleted since. */
  withReplies(sessionIds: readonly string[]): string[] {
    return this.db.query<{ id: string }, [string]>(
      'SELECT value AS id FROM json_each(?) WHERE EXISTS (SELECT 1 FROM usage_ledger WHERE session_id = value)',
    ).all(JSON.stringify(sessionIds)).map(({ id }) => id);
  }
}
