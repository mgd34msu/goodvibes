/** Adds up the entries of a period: by day or hour, program, model, project and conversation. */
import {
  USAGE_FIGURES, sentFigures, usageSlots,
  type SentFigures, type UsageConversation, type UsageDay, type UsageFigures, type UsageHistory, type UsageProject,
  type UsageRequest, type UsageRow, type UsageSourceCount, type UsageSpeed,
} from '@goodvibes/contracts/usage';
import type { UsageStore } from './store.ts';

export type UsageFigureRows = Pick<UsageHistory, 'rows' | 'counts' | 'projects' | 'conversations'>;

/** All time zones begin their hours and days at a quarter of an hour. */
const QUARTER_MS = 15 * 60_000;
const SHOWN_CONVERSATIONS = 50;

const COST = '(coalesce(cost_input, 0) + coalesce(cost_cache_read, 0) + coalesce(cost_cache_write, 0) + coalesce(cost_output, 0) + coalesce(cost_undivided, 0))';
const IS_UNPRICED = '(cost_input IS NULL AND cost_undivided IS NULL)';

const SUMS: Readonly<Record<(typeof USAGE_FIGURES)[number], string>> = {
  requests: 'count(*)',
  input: 'sum(input)',
  cacheRead: 'sum(cache_read)',
  cacheWrite: 'sum(cache_write)',
  output: 'sum(output)',
  thinking: 'sum(thinking)',
  costInput: 'total(cost_input)',
  costCacheRead: 'total(cost_cache_read)',
  costCacheWrite: 'total(cost_cache_write)',
  costOutput: 'total(cost_output)',
  costUndivided: 'total(cost_undivided)',
  costSubscription: `total(iif(is_subscription, ${COST}, 0))`,
  saved: 'total(saved)',
  savedUnknown: 'sum(iif(saved IS NULL, cache_read, 0))',
  speedExtra: 'total(speed_extra)',
  speedExtraUnknown: 'sum(speed_extra IS NULL)',
  unpriced: `sum(${IS_UNPRICED})`,
  unpricedTokens: `sum(iif(${IS_UNPRICED}, input + cache_read + cache_write + output, 0))`,
};

const FIRST_SUMS = USAGE_FIGURES.map((name) => `${SUMS[name]} AS "${name}"`).join(', ');
const SUMS_OF_SUMS = USAGE_FIGURES.map((name) => `sum("${name}") AS "${name}"`).join(', ');
const SUMMED_COST = '("costInput" + "costCacheRead" + "costCacheWrite" + "costOutput" + "costUndivided")';

interface OwnerRow {
  readonly program: number;
  readonly source: number;
}

/** The slot a time lies in. */
function slotOf(slots: readonly number[], at: number): number {
  let low = 0;
  let high = slots.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (slots[middle]! <= at) low = middle;
    else high = middle - 1;
  }
  return slots[low]!;
}

export function readHistory(
  store: UsageStore,
  request: UsageRequest,
  leftOut: { readonly models: readonly string[]; readonly programs: readonly string[] },
): UsageFigureRows {
  const { db } = store;
  const names = new Map<number, string>();
  const nameOf = (id: number): string => {
    const known = names.get(id) ?? store.nameOf(id);
    names.set(id, known);
    return known;
  };
  const owner = ({ program, source }: OwnerRow): { readonly program: string; readonly source?: string } => {
    const name = nameOf(source);
    return { program: nameOf(program), ...(name ? { source: name } : {}) };
  };
  const ids = (all: readonly string[]): string => all.map((name) => store.nameId(name)).join(', ');

  db.exec('DROP TABLE IF EXISTS temp.picked');
  db.query(`
    CREATE TEMP TABLE picked AS
    SELECT at / ${QUARTER_MS} AS quarter, program, source, model, speed, folder, conversation, source AS read_from, max(at) AS last_at, ${FIRST_SUMS}
    FROM usage_entries
    WHERE at >= ? AND at < ? AND model NOT IN (${ids(leftOut.models)}) AND program NOT IN (${ids(leftOut.programs)})
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  `).run(request.from, request.to);
  try {
    // What the user added to a conversation that the records have too belongs to that one.
    const noted = store.nameId('');
    db.exec(`
      UPDATE picked SET read_from = records.source
      FROM (SELECT program, conversation, min(source) AS source FROM picked WHERE source <> ${noted} GROUP BY 1, 2) AS records
      WHERE picked.source = ${noted} AND records.program = picked.program AND records.conversation = picked.conversation
    `);
    const slots = usageSlots(request);
    const rows = new Map<string, UsageRow>();
    const byQuarter = db.query<UsageFigures & OwnerRow & { quarter: number; model: number; speed: UsageSpeed }, []>(
      `SELECT quarter, program, source, model, speed, ${SUMS_OF_SUMS} FROM picked GROUP BY 1, 2, 3, 4, 5`,
    );
    for (const row of byQuarter.iterate()) {
      const at = slotOf(slots, row.quarter * QUARTER_MS);
      const key = [at, row.program, row.source, row.model, row.speed].join(' ');
      const known = rows.get(key);
      rows.set(key, known ? { ...known, ...summed(known, row) } : { at, ...owner(row), model: nameOf(row.model), speed: row.speed, ...sentFigures(row) });
    }

    const counts = db.query<OwnerRow & { conversations: number }, []>(
      'SELECT program, read_from AS source, count(DISTINCT conversation) AS conversations FROM picked GROUP BY 1, 2',
    ).all().map((row): UsageSourceCount => ({ ...owner(row), conversations: row.conversations }));

    const projects = db.query<UsageFigures & OwnerRow & { folder: number; conversations: number }, []>(
      `SELECT program, source, folder, count(DISTINCT iif(read_from = source, conversation, NULL)) AS conversations, ${SUMS_OF_SUMS} FROM picked GROUP BY 1, 2, 3`,
    ).all().map((row): UsageProject => {
      const folder = nameOf(row.folder);
      return { ...owner(row), ...(folder ? { folder } : {}), conversations: row.conversations, ...sentFigures(row) };
    });

    const conversations = db.query<UsageFigures & OwnerRow & { conversation: number; folder: number; last_at: number }, []>(`
      SELECT program, read_from AS source, conversation, folder, max(last_at) AS last_at, ${SUMS_OF_SUMS} FROM picked GROUP BY 1, 2, 3
      ORDER BY sum(${SUMMED_COST}) DESC, sum("input" + "cacheRead" + "cacheWrite" + "output") DESC LIMIT ${SHOWN_CONVERSATIONS}
    `).all().map((row): UsageConversation => {
      const folder = nameOf(row.folder);
      return { ...owner(row), id: nameOf(row.conversation), ...(folder ? { folder } : {}), lastAt: row.last_at, ...sentFigures(row) };
    });
    return { rows: [...rows.values()], counts, projects, conversations };
  } finally {
    db.exec('DROP TABLE temp.picked');
  }
}

/** The tokens of every day since the first record, by program. */
export function readDays(
  store: UsageStore,
  timeZone: string,
  leftOut: { readonly models: readonly string[]; readonly programs: readonly string[] },
): UsageDay[] {
  const ids = (all: readonly string[]): string => all.map((name) => store.nameId(name)).join(', ');
  const quarters = store.db.query<OwnerRow & { quarter: number; tokens: number; requests: number; fast: number }, []>(`
    SELECT at / ${QUARTER_MS} AS quarter, program, source, sum(input + cache_read + cache_write + output) AS tokens,
      count(*) AS requests, sum(speed <> 'standard') AS fast
    FROM usage_entries
    WHERE model NOT IN (${ids(leftOut.models)}) AND program NOT IN (${ids(leftOut.programs)})
    GROUP BY 1, 2, 3 ORDER BY 1
  `).all();
  const [first] = quarters;
  if (!first) return [];
  const slots = usageSlots({ from: first.quarter * QUARTER_MS, to: (quarters.at(-1)!.quarter + 1) * QUARTER_MS, timeZone, by: 'day' });
  const days = new Map<string, UsageDay>();
  for (const { quarter, program, source, tokens, requests, fast } of quarters) {
    const at = slotOf(slots, quarter * QUARTER_MS);
    const key = [at, program, source].join(' ');
    const known = days.get(key);
    const folder = known ? '' : store.nameOf(source);
    days.set(key, known
      ? { ...known, tokens: known.tokens + tokens, requests: known.requests + requests, fast: known.fast + fast }
      : { at, program: store.nameOf(program), ...(folder ? { source: folder } : {}), tokens, requests, fast });
  }
  return [...days.values()];
}

function summed(known: SentFigures, row: UsageFigures): SentFigures {
  return Object.fromEntries(USAGE_FIGURES.flatMap((name) => {
    const sum = (known[name] ?? 0) + row[name];
    return sum === 0 ? [] : [[name, sum]];
  }));
}

/** Everything one conversation used since it began, or nothing when there are no records of it. */
export function readConversationUsage(store: UsageStore, program: string, ids: readonly string[]): SentFigures | undefined {
  const conversations = ids.map((id) => store.nameId(id));
  const row = store.db.query<UsageFigures, [number]>(
    `SELECT ${FIRST_SUMS} FROM usage_entries WHERE conversation IN (${conversations.join(', ')}) AND program = ?`,
  ).get(store.nameId(program));
  return row && row.requests > 0 ? sentFigures(row) : undefined;
}
