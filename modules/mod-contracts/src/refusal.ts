import type { Database } from 'bun:sqlite';
import { isFixRoundBudgetExhausted, isTerminalContractStatus, rowToContract, type RawContractRow } from './types.ts';

/** Why an attempt failed whose turn did not come to its end. Its chat shows that itself: no result was refused. */
export const ENDED_WITH_ERROR = 'It ended with an error.';
export const STOPPED_EARLY = 'It was stopped before it was done.';

/** The result of an attempt was refused, in the words of its own chat. */
export interface RefusedResult {
  /** For whoever reads the chat. */
  readonly note: string;
  /** For the agent, with the next message it gets. */
  readonly prompt: string;
}

/** What was refused of the attempt a session works on, if its last result was. */
export function refusedResult(db: Database, sessionId: string): RefusedResult | undefined {
  const row = db.query<RawContractRow & { readonly failure_reason: string; readonly criteria_check: string | null }, [string]>(`
    SELECT c.*, a.failure_reason, a.criteria_check
    FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id
    WHERE a.session_id = ? AND a.verification_status = 'failed' AND a.failure_reason IS NOT NULL
  `).get(sessionId);
  if (!row || row.failure_reason === ENDED_WITH_ERROR || row.failure_reason === STOPPED_EARLY) return undefined;
  const why = row.failure_reason.trimEnd();
  const reason = /[.!?]$/.test(why) ? why : `${why}.`;
  const { title, status, criteria, fixRounds, maxFixRounds } = rowToContract(row);
  const isByCriteria = row.criteria_check === 'unmet';
  const isOver = isTerminalContractStatus(status);
  const isCheckedAgain = !isOver && (isByCriteria || !isFixRoundBudgetExhausted(status, fixRounds, maxFixRounds));
  const next = isCheckedAgain
    ? 'What is done here next is checked again.'
    : isOver ? 'The contract is over, so nothing more is checked here.' : 'The contract has no fix round left, so nothing more is checked here.';
  return {
    note: `The result of this attempt was refused: ${reason}\n${next}`,
    prompt: [
      `Your last result for the contract "${title}" was refused: ${reason}`,
      ...(isByCriteria ? [`Its criteria:\n${criteria.map((text) => `- ${text}`).join('\n')}`] : []),
      next,
    ].join(isByCriteria ? '\n' : ' '),
  };
}
