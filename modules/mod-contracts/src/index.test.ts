import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ContractEngine } from './index.ts';

describe('mod-contracts', () => {
  test('manages work contracts, DAG tasks, and best-of-N winner selection atomically', () => {
    const db = new Database(':memory:');
    try {
      const eng = new ContractEngine(db);
      const c = eng.createContract({ projectId: 'p1', title: 'Ship Auth', goal: 'Add OAuth', criteria: ['Tests pass'] });
      const t1 = eng.addTask({ contractId: c.id, title: 'Implement PKCE' });
      const t2 = eng.addTask({ contractId: c.id, title: 'Add tests', dependsOn: [t1.id] });
      expect(eng.updateTask({ taskId: t1.id, status: 'completed', evidence: '20/20 pass' })).toBe(true);
      expect(t2.dependsOn).toEqual([t1.id]);

      const a1 = eng.addAttempt({ contractId: c.id, label: 'Claude', driverId: 'claude-code', summary: 'Clean PKCE', score: 0.92 });
      const a2 = eng.addAttempt({ contractId: c.id, label: 'Codex', driverId: 'codex', summary: 'Minimal diff', score: 0.96 });
      expect(eng.pickWinner(c.id, a2.id)).toBe(true);

      const detail = eng.getContractDetail(c.id)!;
      expect(detail.contract.status).toBe('completed');
      expect(detail.attempts.find((a) => a.id === a1.id)?.winner).toBe(false);
      expect(detail.attempts.find((a) => a.id === a2.id)?.winner).toBe(true);
    } finally {
      db.close();
    }
  });
});
