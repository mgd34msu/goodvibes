import type { Database } from 'bun:sqlite';
import { isFixRoundBudgetExhausted, isTerminalContractStatus } from './types.ts';

/**
 * Keeps a contract in step with its attempts after one of them got a verdict or was stopped. A failed verdict uses up
 * a fix round. The contract itself has failed only once no round is left, no attempt is good and none is still at
 * work. Call it in the transaction that wrote the attempt.
 */
export function settleContract(
  db: Database,
  contractId: string,
  outcome: 'passed' | 'failed' | 'stopped',
): { readonly fixRounds: number; readonly maxFixRounds: number } {
  const row = db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null; open: number }, [string]>(`
    SELECT status, fix_rounds, max_fix_rounds,
           EXISTS (
             SELECT 1 FROM mod_contract_attempts a
             WHERE a.contract_id = c.id
               AND (a.verification_status = 'passed' OR (a.verification_status = 'pending' AND a.session_id IS NOT NULL))
           ) AS open
    FROM mod_contracts c WHERE id = ?
  `).get(contractId);
  const maxFixRounds = row?.max_fix_rounds ?? 3;
  let fixRounds = row?.fix_rounds ?? 0;
  if (!row || isTerminalContractStatus(row.status)) return { fixRounds, maxFixRounds };
  if (outcome === 'failed' && !isFixRoundBudgetExhausted(row.status, fixRounds, maxFixRounds)) fixRounds += 1;
  let status = row.status;
  if (isFixRoundBudgetExhausted(status, fixRounds, maxFixRounds)) {
    if (row.open === 0) status = 'failed';
    else if (status === 'failed') status = 'running';
  }
  if (fixRounds !== (row.fix_rounds ?? 0) || status !== row.status) {
    db.query('UPDATE mod_contracts SET fix_rounds = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(fixRounds, status, Date.now(), contractId);
  }
  return { fixRounds, maxFixRounds };
}
