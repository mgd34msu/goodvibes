import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  changedFinalAcceptancePolicy,
  ContractEngine,
  createAcceptancePolicySnapshot,
  createContractsModule,
  excerptCitedLines,
  packSelectionCandidates,
  partitionCommandEvidence,
  verifyWorkspaceArtifacts,
} from './index.ts';

describe('Milestone H: mod-contracts amendments, acceptance policies, evidence proofs, and Best-of-N', () => {
  test('amendContract tracks amendments, updates stakes policy, and flags needsRecheckForPolicy', () => {
    const db = new Database(':memory:');
    const engine = new ContractEngine(db);
    const c = engine.createContract({
      projectId: 'proj_1',
      title: 'Ship auth migration',
      goal: 'Migrate OAuth tokens cleanly',
      criteria: ['All unit tests pass'],
      stakes: 'high',
    });

    engine.recordCheck({
      contractId: c.id,
      scope: 'deliverable',
      targetId: c.id,
      result: 'pass',
      policy: createAcceptancePolicySnapshot('high'),
      decisionIds: [],
      receipt: { summary: 'Initial high-stakes check passed' },
    });
    expect(engine.needsRecheckForPolicy(c.id)).toBe(false);

    // Escalate stakes from high -> critical: final acceptance policy changed, so recheck is required
    const amendment = engine.amendContract({
      contractId: c.id,
      instruction: 'Touches production authentication keys',
      stakes: 'critical',
      add: ['Zero dropped sessions during cutover'],
    });
    expect(amendment.notes.length).toBeGreaterThanOrEqual(1);
    expect(engine.listAmendments(c.id).length).toBe(1);
    expect(
      changedFinalAcceptancePolicy(
        createAcceptancePolicySnapshot('high'),
        createAcceptancePolicySnapshot('critical'),
      ),
    ).toBe(true);
    expect(engine.needsRecheckForPolicy(c.id)).toBe(true);

    const detail = engine.getContractDetail(c.id)!;
    expect(detail.contract.stakes).toBe('critical');
    expect(detail.contract.criteria).toContain('Zero dropped sessions during cutover');

    // Dropping an earlier criterion and adding a new one must NEVER collide with existing crit IDs
    const c2 = engine.createContract({
      projectId: 'proj_1',
      title: 'ID monotonicity test',
      goal: 'Ensure crit IDs never collide',
      criteria: ['First', 'Second', 'Third'],
    });
    engine.amendContract({
      contractId: c2.id,
      instruction: 'Drop crit_1 and add fourth',
      dropIds: ['crit_1'],
      add: ['Fourth'],
    });
    const d2 = engine.getContractDetail(c2.id)!;
    const ids = d2.contract.structuredCriteria.map((sc) => sc.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(['crit_2', 'crit_3', 'crit_4']);

    // Verify contract_amend is NOT exposed as an autonomous agent tool (owner RPC only)
    const registeredTools: string[] = [];
    const mod = createContractsModule(db);
    mod.setup({
      registerRpc: () => {},
      publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      registerTool: (t) => { registeredTools.push(t.name); },
    });
    expect(registeredTools).not.toContain('contract_amend');
    expect(registeredTools).toContain('contract_list');
    db.close();
  });

  test('verifyWorkspaceArtifacts hashes regular files and rejects symlink escapes fail-closed', () => {
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-ws-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-contract-out-'));
    try {
      const goodFile = join(ws, 'report.txt');
      const secretFile = join(outside, 'secret.txt');
      writeFileSync(goodFile, 'line1\nline2\nline3\nline4\n');
      writeFileSync(secretFile, 'TOP_SECRET');
      symlinkSync(secretFile, join(ws, 'escape.txt'));

      const okProof = verifyWorkspaceArtifacts(ws, ['report.txt']);
      expect(okProof.verified).toBe(true);
      expect(okProof.artifacts.length).toBe(1);
      expect(okProof.artifacts[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);

      const escapeProof = verifyWorkspaceArtifacts(ws, ['escape.txt']);
      expect(escapeProof.verified).toBe(false);
      expect(escapeProof.failureCode).toBeDefined();

      const missingProof = verifyWorkspaceArtifacts(ws, ['missing.txt']);
      expect(missingProof.verified).toBe(false);

      const excerpt = excerptCitedLines('line1\nline2\nline3\nline4\n', { startLine: 2, endLine: 3, contextLines: 0 });
      expect(excerpt).toContain('line2');
      expect(excerpt).toContain('line3');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('verifyExecutionProof records deterministic pass/fail proof rows and updateAttemptBySession tracks turns', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-proof-'));
    try {
      writeFileSync(join(ws, 'artifact.md'), 'Verified output');
      const engine = new ContractEngine(db);
      const c = engine.createContract({
        projectId: 'proj_1',
        title: 'Proof check',
        goal: 'Produce verified artifact',
        criteria: ['artifact.md exists'],
      });
      const attempt = engine.addAttempt({
        contractId: c.id,
        label: 'Attempt 1',
        driverId: 'native',
        sessionId: 'sess_att_1',
        summary: 'Running...',
      });
      expect(engine.updateAttemptBySession('sess_att_1', {
        summary: 'Completed build',
        answer: 'Created artifact.md cleanly.',
        verificationStatus: 'passed',
      })).toBe(true);

      const proof = engine.verifyExecutionProof({
        contractId: c.id,
        attemptId: attempt.id,
        workspaceRoot: ws,
        touchedPaths: ['artifact.md'],
        decisionIds: ['dec_1'],
        hasDecisionId: (id) => id === 'dec_1',
      });
      expect(proof.record.proof.verified).toBe(true);
      expect(proof.record.proof.artifacts.length).toBe(1);

      const detail = engine.getContractDetail(c.id)!;
      expect(detail.attempts[0]!.answer).toContain('artifact.md');
      expect(detail.attempts[0]!.verificationStatus).toBe('passed');

      const part = partitionCommandEvidence([
        { kind: 'exec', label: 'bun run test', exitCode: 0, output: 'ok' },
        { kind: 'inspection', label: 'read', output: 'file contents' },
      ]);
      expect(part.commands.length).toBe(1);
      expect(part.inspections.length).toBe(1);

      const packed = packSelectionCandidates([
        { id: attempt.id, label: 'A1', driverId: 'native', summary: 'Summary 1', answer: 'Answer 1', verificationStatus: 'passed' },
        { id: 'att_2', label: 'A2', driverId: 'native', summary: 'Summary 2', answer: 'Answer 2', verificationStatus: 'failed' },
      ]);
      expect(packed.candidates.length).toBe(2);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });
});
