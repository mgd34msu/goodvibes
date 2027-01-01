import type { Database } from 'bun:sqlite';
import type { ListPage } from '@goodvibes/contracts';
import { rowToAttempt, rowToContract, type ContractAttemptRecord, type RawAttemptRow, type RawContractRow, type WorkContractRecord } from './types.ts';
import { noSuchContract } from './contract-messages.ts';

const ATTEMPTS_PER_PAGE = 50;
/** Answers and diffs can be long. A page ends after about this many characters, so that the first one is there at once. */
const CHARS_PER_PAGE = 1_000_000;

const charsOf = ({ summary, answer, unified_diff }: RawAttemptRow): number =>
  summary.length + (answer?.length ?? 0) + (unified_diff?.length ?? 0);

/** The attempts of a contract from the oldest on. The cursor is the last attempt of the page before. */
export function attemptsPage(db: Database, contractId: string, cursor: string): ListPage<ContractAttemptRecord> {
  if (cursor && !db.query('SELECT 1 FROM mod_contract_attempts WHERE id = ? AND contract_id = ?').get(cursor, contractId)) {
    throw db.query('SELECT 1 FROM mod_contracts WHERE id = ?').get(contractId) ? new Error(`Contract attempt not found: ${cursor}`) : noSuchContract();
  }
  const rows = db.query<RawAttemptRow, [string, string, string, number]>(`
    SELECT * FROM mod_contract_attempts
    WHERE contract_id = ? AND (? = '' OR (created_at, rowid) > (SELECT created_at, rowid FROM mod_contract_attempts WHERE id = ?))
    ORDER BY created_at ASC, rowid ASC LIMIT ?
  `).all(contractId, cursor, cursor, ATTEMPTS_PER_PAGE + 1);
  const page: RawAttemptRow[] = [];
  let chars = 0;
  for (const row of rows) {
    chars += charsOf(row);
    if (page.length === ATTEMPTS_PER_PAGE || (page.length > 0 && chars > CHARS_PER_PAGE)) break;
    page.push(row);
  }
  return { items: page.map(rowToAttempt), nextCursor: page.length < rows.length ? page.at(-1)?.id : undefined };
}

/** All attempts of a contract, from the oldest on. */
export function allAttempts(db: Database, contractId: string): ContractAttemptRecord[] {
  return db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE contract_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(contractId).map(rowToAttempt);
}

interface ContractsWanted {
  readonly limit: number;
  readonly projectId?: string | undefined;
  readonly cursor?: string | undefined;
}

/** The contracts from the one changed last on. The cursor is the place of the last contract of the page before. */
export function contractsPage(db: Database, { limit, projectId, cursor = '' }: ContractsWanted): ListPage<WorkContractRecord> {
  const [, changedAt, place] = /^(\d+):(\d+)$/.exec(cursor) ?? [];
  if (cursor && place === undefined) throw new Error(`Unknown cursor: ${cursor}`);
  const rows = db.query<RawContractRow & { readonly place: number }, [string | null, string | null, number, number, number]>(`
    SELECT rowid AS place, * FROM mod_contracts
    WHERE (? IS NULL OR project_id = ?) AND (updated_at, rowid) < (?, ?)
    ORDER BY updated_at DESC, rowid DESC LIMIT ?
  `).all(projectId ?? null, projectId ?? null, Number(changedAt ?? Number.MAX_SAFE_INTEGER), Number(place ?? Number.MAX_SAFE_INTEGER), limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { items: page.map(rowToContract), nextCursor: last && page.length < rows.length ? `${last.updated_at}:${last.place}` : undefined };
}
