import type { Database } from 'bun:sqlite';
import { isFixRoundBudgetExhausted, isTerminalContractStatus } from './types.ts';

/** Why an attempt failed whose turn did not come to its end. Its chat shows that itself: no result was refused. */
export const ENDED_WITH_ERROR = 'It ended with an error.';
export const STOPPED_EARLY = 'It was stopped before it was done.';

/** The result of an attempt was refused, in the words of its own chat. */
export interface RefusedResult {
  readonly sessionId: string;
  /** For whoever reads the chat. */
  readonly note: string;
  /** For the agent, with the next message it gets. */
  readonly prompt: string;
}

interface RefusedRow {
  readonly failure_reason: string;
  readonly title: string;
  readonly status: string;
  readonly fix_rounds: number | null;
  readonly max_fix_rounds: number | null;
}

/** What was refused of the attempt a session works on, if its last result was. */
export function refusedResult(db: Database, sessionId: string): RefusedResult | undefined {
  const row = db.query<RefusedRow, [string]>(`
    SELECT a.failure_reason, c.title, c.status, c.fix_rounds, c.max_fix_rounds
    FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id
    WHERE a.session_id = ? AND a.verification_status = 'failed' AND a.failure_reason IS NOT NULL
  `).get(sessionId);
  if (!row || row.failure_reason === ENDED_WITH_ERROR || row.failure_reason === STOPPED_EARLY) return undefined;
  const why = row.failure_reason.trimEnd();
  const reason = /[.!?]$/.test(why) ? why : `${why}.`;
  const isOver = isTerminalContractStatus(row.status);
  const isCheckedAgain = !isOver && !isFixRoundBudgetExhausted(row.status, row.fix_rounds, row.max_fix_rounds);
  const next = isCheckedAgain
    ? 'What is done here next is checked again.'
    : isOver ? 'The contract is over, so nothing more is checked here.' : 'The contract has no fix round left, so nothing more is checked here.';
  return {
    sessionId,
    note: `The result of this attempt was refused: ${reason}\n${next}`,
    prompt: `Your last result for the contract "${row.title}" was refused: ${reason} ${next}`,
  };
}
