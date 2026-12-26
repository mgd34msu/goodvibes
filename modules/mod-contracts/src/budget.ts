import type { Database } from 'bun:sqlite';
import { isFixRoundBudgetExhausted, isTerminalContractStatus, LAUNCHING_ATTEMPT } from './types.ts';

/**
 * Keeps a contract in step with its attempts after one of them began, got a verdict or was stopped. A failed verdict
 * uses up a fix round. A contract of which no attempt is good and none is at work has failed when no round is left,
 * and has stopped otherwise: it can be run again. Call it in the transaction that wrote the attempt.
 */
export function settleContract(
  db: Database,
  contractId: string,
  outcome?: 'passed' | 'failed',
): { readonly fixRounds: number; readonly maxFixRounds: number } {
  const row = db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null; attempts: number; open: number }, [string, string]>(`
    SELECT status, fix_rounds, max_fix_rounds,
           EXISTS (SELECT 1 FROM mod_contract_attempts a WHERE a.contract_id = c.id) AS attempts,
           EXISTS (
             SELECT 1 FROM mod_contract_attempts a
             WHERE a.contract_id = c.id
               AND (a.verification_status = 'passed'
                 OR (a.verification_status = 'pending' AND (a.session_id IS NOT NULL OR a.summary = ?)))
           ) AS open
    FROM mod_contracts c WHERE id = ?
  `).get(LAUNCHING_ATTEMPT, contractId);
  const maxFixRounds = row?.max_fix_rounds ?? 3;
  let fixRounds = row?.fix_rounds ?? 0;
  if (!row || isTerminalContractStatus(row.status)) return { fixRounds, maxFixRounds };
  if (outcome === 'failed' && !isFixRoundBudgetExhausted(row.status, fixRounds, maxFixRounds)) fixRounds += 1;
  let status = row.status;
  const isExhausted = isFixRoundBudgetExhausted(status, fixRounds, maxFixRounds);
  if (row.open === 1) {
    if (status === 'stopped' || (status === 'failed' && isExhausted)) status = 'running';
  } else if (isExhausted) {
    status = 'failed';
  } else if (row.attempts === 1 && (status === 'running' || status === 'verifying')) {
    status = 'stopped';
  }
  if (fixRounds !== (row.fix_rounds ?? 0) || status !== row.status) {
    db.query('UPDATE mod_contracts SET fix_rounds = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(fixRounds, status, Date.now(), contractId);
  }
  return { fixRounds, maxFixRounds };
}
