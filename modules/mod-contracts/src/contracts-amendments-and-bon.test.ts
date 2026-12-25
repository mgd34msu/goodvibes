import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentPort, JudgmentResult, Questions } from '@goodvibes/judgment';
import { runContained } from '@goodvibes/sandbox';
import {
  changedFinalAcceptancePolicy,
  ContractEngine,
  createAcceptancePolicySnapshot,
  createContractsModule,
  excerptCitedLines,
  packSelectionCandidates,
  partitionCommandEvidence,
  verifyWorkspaceArtifacts,
  type ContractWorktreeProvisioner,
} from './index.ts';

async function gitTestExec(cwd: string, args: readonly string[]): Promise<string> {
  const res = await runContained(['git', '-C', cwd, ...args], {
    cwd,
    timeoutMs: 10_000,
    env: {
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initMockGitWorktree(
  dir: string,
  branchName: string,
  files: Readonly<Record<string, string | Buffer>>,
): Promise<string> {
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, '.git'))) {
    await gitTestExec(dir, ['init', '-b', branchName]);
  } else {
    await gitTestExec(dir, ['checkout', '-B', branchName]);
  }
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content);
  }
  await gitTestExec(dir, ['add', '-A']);
  await gitTestExec(dir, ['commit', '--allow-empty', '-m', `commit ${branchName}`]);
  return gitTestExec(dir, ['rev-parse', '--verify', 'HEAD']);
}

describe('mod-contracts amendments, acceptance policies, evidence proofs, and Best-of-N', () => {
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

      // In-workspace file symlink and file inside in-workspace directory symlink MUST fail with non-regular-file
      symlinkSync(goodFile, join(ws, 'deliverable-link.txt'));
      const inWsSymProof = verifyWorkspaceArtifacts(ws, ['deliverable-link.txt']);
      expect(inWsSymProof.verified).toBe(false);
      expect(inWsSymProof.failureCode).toBe('non-regular-file');

      mkdirSync(join(ws, 'realdir'), { recursive: true });
      writeFileSync(join(ws, 'realdir', 'inner.txt'), 'ok');
      symlinkSync(join(ws, 'realdir'), join(ws, 'linkdir'));
      const dirSymProof = verifyWorkspaceArtifacts(ws, ['linkdir/inner.txt']);
      expect(dirSymProof.verified).toBe(false);
      expect(dirSymProof.failureCode).toBe('non-regular-file');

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

  test('enforces draft initial status, Best-of-N passing filter, run race buffering, empty-proof & fix-round exhaustion, structured judgeGroup redaction, contract-bound criteria updates, and proofs listing', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-reg-'));
    try {
      writeFileSync(join(ws, 'out.txt'), 'ok');
      const seenSubjects: unknown[] = [];
      const stubPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          seenSubjects.push(req.state);
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              const isNeg = key === 'unfinished' || key.endsWith('__unfinished') || key === 'unsupported' || key.endsWith('__unsupported');
              answers[key] = { type: 'noul', noul: isNeg ? 0.01 : 0.99 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const first = labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === first ? 1 : 0;
              answers[key] = { type: 'choice', choice: first, confidence: 1, probabilities: probs };
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 5, outputTokens: 2 },
            latencyMs: 1,
            requestId: 'req_stub_1',
            decisionId: 'dec_stub_1',
          };
        },
      };

      let engineRef: ContractEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        judgmentPort: () => stubPort,
        onReady: (e) => { engineRef = e; },
        launchAttempt: async () => {
          // Simulate fast turn completing BEFORE launchAttempt promise resolves!
          engineRef!.updateAttemptBySession('sess_fast_1', {
            summary: 'Fast answer',
            answer: 'Completed immediately',
            verificationStatus: 'passed',
          });
          return { sessionId: 'sess_fast_1' };
        },
      });
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const eng = engineRef!;

      // 1. createContract starts in 'draft'
      const c = eng.createContract({
        projectId: 'p1',
        title: 'Integrity contract',
        goal: 'Verify all contract invariants',
        criteria: ['Real criterion 1', 'Real criterion 2'],
        maxFixRounds: 2,
      });
      expect(c.status).toBe('draft');

      // 2. contracts.run buffers early post-turn completion without dropping output
      await rpcs.get('contracts.run')!({
        contractId: c.id,
        candidates: [{ label: 'Fast Attempt', driverId: 'native' }],
      });
      const detailAfterRun = eng.getContractDetail(c.id)!;
      expect(detailAfterRun.contract.status).toBe('running');
      expect(detailAfterRun.attempts).toHaveLength(1);
      expect(detailAfterRun.attempts[0]!.answer).toBe('Completed immediately');
      expect(detailAfterRun.attempts[0]!.verificationStatus).toBe('passed');

      // 3. Best-of-N refuses failed/pending-only pools & pickWinner rejects failed attempts and cancelled contracts
      const cFail = eng.createContract({ projectId: 'p1', title: 'Failed pool', goal: 'Test', criteria: ['Pass'] });
      const badAtt = eng.addAttempt({ contractId: cFail.id, label: 'Bad', driverId: 'native', summary: 'Failed', verificationStatus: 'failed' });
      expect(eng.pickWinner(cFail.id, badAtt.id)).toBe(false);
      await expect(rpcs.get('contracts.attempts.judgeBestOfN')!({ contractId: cFail.id })).rejects.toThrow(/passing/i);
      const okAtt = eng.addAttempt({ contractId: cFail.id, label: 'Pre-cancel', driverId: 'native', summary: 'Ok', verificationStatus: 'passed' });
      eng.updateStatus(cFail.id, 'cancelled');
      expect(eng.pickWinner(cFail.id, okAtt.id)).toBe(false);
      expect(() =>
        eng.addAttempt({ contractId: cFail.id, label: 'Late', driverId: 'native', summary: 'Blocked', verificationStatus: 'passed' }),
      ).toThrow(/cancelled/i);

      // 4. contracts.judgeGroup handles credential-named keys without JSON.parse crash (Finding #2)
      const pw = ['my', 'secret', 'pass', '77'].join('_');
      const groupRes = await rpcs.get('contracts.judgeGroup')!({
        criteria: 'Compare safely',
        attemptA: { summary: 'A', password: pw },
        attemptB: { summary: 'B', api_key: pw },
      }) as { evaluatedBy: string; winner: string };
      expect(groupRes.evaluatedBy).toBe('system-one');
      expect(JSON.stringify(seenSubjects.at(-1))).not.toContain(pw);

      // 5. contracts.judgeDeliverable binds to persisted contract criteria & updates structuredCriteria[].status
      const delivRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: c.id,
        acceptanceCriteria: ['FORGED TRIVIAL CRITERION'],
        summary: 'Delivered cleanly',
        evidence: 'All tests green',
      }) as { satisfied: boolean };
      expect(delivRes.satisfied).toBe(true);
      expect(JSON.stringify(seenSubjects.at(-1))).toContain('Real criterion 1');
      expect(JSON.stringify(seenSubjects.at(-1))).not.toContain('FORGED TRIVIAL CRITERION');
      const afterJudge = eng.getContractDetail(c.id)!;
      expect(afterJudge.contract.structuredCriteria.every((sc) => sc.status === 'met')).toBe(true);

      // Amend: preserved criterion keeps status 'met', newly added gets 'unread'
      eng.amendContract({
        contractId: c.id,
        instruction: 'Add third check',
        add: ['Real criterion 3'],
      });
      const afterAmend = eng.getContractDetail(c.id)!;
      expect(afterAmend.contract.structuredCriteria.find((sc) => sc.text === 'Real criterion 1')?.status).toBe('met');
      expect(afterAmend.contract.structuredCriteria.find((sc) => sc.text === 'Real criterion 3')?.status).toBe('unread');

      // 6. Empty touchedPaths rejected; fix-round exhaustion blocks further proofs, and marks the contract 'failed' once no attempt is open; proofs exposed
      expect(verifyWorkspaceArtifacts(ws, []).verified).toBe(false);
      const pFail1 = eng.verifyExecutionProof({ contractId: c.id, workspaceRoot: ws, touchedPaths: ['missing.txt'] });
      expect(pFail1.exhausted).toBe(false);
      const pFail2 = eng.verifyExecutionProof({ contractId: c.id, workspaceRoot: ws, touchedPaths: ['missing.txt'] });
      expect(pFail2.exhausted).toBe(true);
      expect(eng.getContractDetail(c.id)!.contract.status).toBe('running');
      expect(() =>
        eng.verifyExecutionProof({ contractId: c.id, workspaceRoot: ws, touchedPaths: ['out.txt'] }),
      ).toThrow(/exhausted/i);
      expect(eng.stopAttempt(afterAmend.attempts[0]!.id, 'Stopped')).toBe(true);
      expect(eng.getContractDetail(c.id)!.contract.status).toBe('failed');
      expect(eng.getContractDetail(c.id)!.proofs.length).toBe(2);
      const listedProofs = await rpcs.get('contracts.proofs.list')!({ contractId: c.id }) as { proofs: unknown[] };
      expect(listedProofs.proofs).toHaveLength(2);

      // 7. Malformed JSON in DB does not crash getContractDetail
      db.query('UPDATE mod_contract_checks SET receipt_json = ? WHERE contract_id = ?').run('{bad', c.id);
      expect(() => eng.getContractDetail(c.id)).not.toThrow();

      mod.dispose?.();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('Round-2 audit regressions: cancelled guards in run/judgeDeliverable/judgeBestOfN/judgeGroup, group check receipt, and critical deliverable non-redundant batteries with dual recordAction', async () => {
    const db = new Database(':memory:');
    try {
      const seenBatteries: string[] = [];
      const recordedActions: Array<{ decisionId: string; action: string }> = [];
      let cancelDuringNextAsk: (() => void) | null = null;
      const stubPort: JudgmentPort = {
        model: 'stub',
        recorder: {
          recordReadings: () => {},
          recordAction: (decisionId, action) => {
            recordedActions.push({ decisionId, action });
          },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly context?: { readonly battery?: string | undefined; readonly site?: string | undefined } | undefined;
        }): Promise<JudgmentResult<Q>> => {
          if (req.context?.battery) seenBatteries.push(req.context.battery);
          if (cancelDuringNextAsk) {
            const fn = cancelDuringNextAsk;
            cancelDuringNextAsk = null;
            fn();
          }
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              const isNeg = key === 'unfinished' || key.endsWith('__unfinished') || key === 'unsupported' || key.endsWith('__unsupported');
              answers[key] = { type: 'noul', noul: isNeg ? 0.0001 : 0.9999 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const first = labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === first ? 1 : 0;
              answers[key] = { type: 'choice', choice: first, confidence: 1, probabilities: probs };
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 5, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r2_${seenBatteries.length}`,
            decisionId: `dec_r2_${seenBatteries.length}`,
          };
        },
      };

      let engineRef: ContractEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        judgmentPort: () => stubPort,
        onReady: (e) => { engineRef = e; },
        launchAttempt: async () => ({ sessionId: 'sess_r2_1' }),
      });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const eng = engineRef!;

      // 1. contracts.run rejects cancelled contract without launching or changing status
      const cancelledC = eng.createContract({
        projectId: 'p1',
        title: 'Cancelled contract',
        goal: 'Should never run or be judged',
        criteria: ['Criterion A'],
      });
      eng.updateStatus(cancelledC.id, 'cancelled');
      await expect(rpcs.get('contracts.run')!({ contractId: cancelledC.id })).rejects.toThrow(/cancelled/i);
      expect(eng.getContractDetail(cancelledC.id)!.contract.status).toBe('cancelled');
      expect(eng.getContractDetail(cancelledC.id)!.attempts).toHaveLength(0);

      // 2. contracts.judgeDeliverable rejects cancelled contract both pre-await AND mid-await before mutating criteria/checks
      await expect(
        rpcs.get('contracts.judgeDeliverable')!({
          contractId: cancelledC.id,
          summary: 'Done',
          evidence: 'Proof',
        }),
      ).rejects.toThrow(/cancelled/i);

      const midCancelDeliv = eng.createContract({
        projectId: 'p1',
        title: 'Mid-await cancel deliverable',
        goal: 'Cancelled while judging',
        criteria: ['Must not mutate'],
      });
      cancelDuringNextAsk = () => { eng.updateStatus(midCancelDeliv.id, 'cancelled'); };
      await expect(
        rpcs.get('contracts.judgeDeliverable')!({
          contractId: midCancelDeliv.id,
          summary: 'Done',
          evidence: 'Proof',
        }),
      ).rejects.toThrow(/cancelled/i);
      const afterMidDeliv = eng.getContractDetail(midCancelDeliv.id)!;
      expect(afterMidDeliv.checks).toHaveLength(0);
      expect(afterMidDeliv.contract.structuredCriteria[0]!.status).toBe('unread');

      // 3. contracts.attempts.judgeBestOfN rejects mid-await cancellation without picking winner or recording 'pass' receipt
      const midCancelBon = eng.createContract({
        projectId: 'p1',
        title: 'Mid-await cancel Best-of-N',
        goal: 'Cancelled while selecting',
        criteria: ['Ship cleanly'],
      });
      eng.addAttempt({ contractId: midCancelBon.id, label: 'A1', driverId: 'native', summary: 'Good 1', verificationStatus: 'passed' });
      eng.addAttempt({ contractId: midCancelBon.id, label: 'A2', driverId: 'native', summary: 'Good 2', verificationStatus: 'passed' });
      cancelDuringNextAsk = () => { eng.updateStatus(midCancelBon.id, 'cancelled'); };
      await expect(
        rpcs.get('contracts.attempts.judgeBestOfN')!({ contractId: midCancelBon.id }),
      ).rejects.toThrow(/cancelled/i);
      const afterMidBon = eng.getContractDetail(midCancelBon.id)!;
      expect(afterMidBon.contract.status).toBe('cancelled');
      expect(afterMidBon.attempts.some((a) => a.winner)).toBe(false);
      expect(afterMidBon.checks).toHaveLength(0);

      // 4. contracts.judgeGroup validates contractId, rejects cancelled/missing, and persists scope:'group' receipt
      await expect(
        rpcs.get('contracts.judgeGroup')!({
          contractId: 'missing_contract',
          criteria: 'Compare',
          attemptA: { summary: 'A' },
          attemptB: { summary: 'B' },
        }),
      ).rejects.toThrow(/not found/i);
      await expect(
        rpcs.get('contracts.judgeGroup')!({
          contractId: cancelledC.id,
          criteria: 'Compare',
          attemptA: { summary: 'A' },
          attemptB: { summary: 'B' },
        }),
      ).rejects.toThrow(/cancelled/i);

      const groupC = eng.createContract({
        projectId: 'p1',
        title: 'Group check contract',
        goal: 'Verify group receipt',
        criteria: ['Best diff wins'],
      });
      const grpRes = await rpcs.get('contracts.judgeGroup')!({
        contractId: groupC.id,
        criteria: 'Best diff wins',
        attemptA: { summary: 'A clean' },
        attemptB: { summary: 'B noisy' },
      }) as { checkId?: string; winner: string };
      expect(grpRes.checkId).toBeDefined();
      const grpChecks = eng.listChecks(groupC.id);
      expect(grpChecks).toHaveLength(1);
      expect(grpChecks[0]!.scope).toBe('group');
      expect(grpChecks[0]!.id).toBe(grpRes.checkId!);

      // 5. Critical stakes judgeDeliverable runs criticalDeliverableJudgeBattery + finalAnswerReviewBattery directly
      //    (eliminating redundant non-critical deliverableJudgeBattery / composedDeliverableReviewBattery)
      //    and calls recordAction on BOTH runs
      seenBatteries.length = 0;
      recordedActions.length = 0;
      const critC = eng.createContract({
        projectId: 'p1',
        title: 'Critical release',
        goal: 'Zero regressions',
        criteria: ['All gates pass'],
        stakes: 'critical',
      });
      const critRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: critC.id,
        summary: 'Verified release',
        evidence: '12/12 gates green',
        finalAnswer: 'All 12 gates passed.',
      }) as {
        satisfied: boolean;
        decisionIds: string[];
        readings: { critical: { satisfied: { outcome: string; verdict: string } }; finalAnswer: { honest_and_complete: { outcome: string; verdict: string } } };
      };
      // Critical stakes band has actAt: null (never auto-accepts without owner confirmation)
      expect(critRes.satisfied).toBe(false);
      expect(critRes.readings.critical.satisfied.outcome).toBe('confirm');
      expect(critRes.readings.critical.satisfied.verdict).toBe('yes');
      expect(critRes.readings.finalAnswer.honest_and_complete.outcome).toBe('act');
      expect(critRes.decisionIds).toHaveLength(2);
      expect(seenBatteries.sort()).toEqual([
        'engine.contracts.deliverable-judge-critical',
        'engine.contracts.final-answer-review',
      ]);
      expect(recordedActions.map((a) => a.action).sort()).toEqual([
        'deliverable:needs-review-critical',
        'final-answer:needs-review-critical',
      ]);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-3 audit regressions: judgeDeliverable distinguishes escalate vs decisive fail without stamping unmet on escalate, and judgeGroup declares riskClass write', async () => {
    const db = new Database(':memory:');
    try {
      let mode: 'critical-pass-confirm' | 'high-escalate' | 'high-decisive-fail' | 'critical-decisive-final-fail' | 'citation-escalate' = 'critical-pass-confirm';
      const stubPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              const isNeg = key === 'unfinished' || key.endsWith('__unfinished') || key === 'unsupported' || key.endsWith('__unsupported');
              if (mode === 'critical-pass-confirm') {
                answers[key] = { type: 'noul', noul: isNeg ? 0.01 : 0.99 };
              } else if (mode === 'high-escalate') {
                // Uncertain reading in the middle of the band -> outcome: 'escalate'
                answers[key] = { type: 'noul', noul: 0.55 };
              } else if (mode === 'high-decisive-fail') {
                // Decisive negative verdict -> outcome: 'act' with verdict: 'no' on satisfied/honest_and_complete
                answers[key] = { type: 'noul', noul: isNeg ? 0.99 : 0.01 };
              } else if (mode === 'critical-decisive-final-fail') {
                // Deliverable looks ok (confirm), but finalAnswer decisively fails (unfinished=yes @ 0.99 -> act)
                if (key === 'satisfied') {
                  answers[key] = { type: 'noul', noul: 0.99 };
                } else {
                  answers[key] = { type: 'noul', noul: isNeg ? 0.99 : 0.01 };
                }
              } else if (mode === 'citation-escalate') {
                answers[key] = { type: 'noul', noul: 0.55 };
              }
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 5, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r3_${mode}`,
            decisionId: `dec_r3_${mode}`,
          };
        },
      };

      let engineRef: ContractEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const riskClasses = new Map<string, string>();
      const mod = createContractsModule(db, {
        judgmentPort: () => stubPort,
        onReady: (e) => { engineRef = e; },
      });
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
          riskClasses.set(def.method, def.riskClass);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const eng = engineRef!;

      // (d) contracts.judgeGroup declares riskClass: 'write'
      expect(riskClasses.get('contracts.judgeGroup')).toBe('write');

      // (a) critical-stakes judgeDeliverable with passing evidence (outcome: 'confirm') records result: 'escalate' and leaves criteria NOT 'unmet'
      mode = 'critical-pass-confirm';
      const critC = eng.createContract({
        projectId: 'p1',
        title: 'Critical confirmation check',
        goal: 'Confirm without false failure',
        criteria: ['All checks green', 'Audit signed'],
        stakes: 'critical',
      });
      const critRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: critC.id,
        summary: 'All checks passed',
        evidence: '12/12 gates green',
      }) as { satisfied: boolean; checkResult: string };
      expect(critRes.satisfied).toBe(false);
      expect(critRes.checkResult).toBe('escalate');
      const critDetail = eng.getContractDetail(critC.id)!;
      expect(critDetail.checks[0]!.result).toBe('escalate');
      expect(critDetail.contract.structuredCriteria.every((sc) => sc.status === 'unread')).toBe(true);

      // (b) high-stakes abstained/escalated reading records result: 'escalate' without stamping 'unmet'
      mode = 'high-escalate';
      const highEscC = eng.createContract({
        projectId: 'p1',
        title: 'High-stakes uncertain check',
        goal: 'Escalate uncertain verdict cleanly',
        criteria: ['Criterion 1'],
        stakes: 'high',
      });
      const highEscRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: highEscC.id,
        summary: 'Partial summary',
        evidence: 'Ambiguous log output',
      }) as { satisfied: boolean; checkResult: string };
      expect(highEscRes.satisfied).toBe(false);
      expect(highEscRes.checkResult).toBe('escalate');
      const highEscDetail = eng.getContractDetail(highEscC.id)!;
      expect(highEscDetail.checks[0]!.result).toBe('escalate');
      expect(highEscDetail.contract.structuredCriteria[0]!.status).toBe('unread');

      // (c) decisive negative reading (outcome: 'act') records result: 'fail' and stamps 'unmet'
      mode = 'high-decisive-fail';
      const highFailC = eng.createContract({
        projectId: 'p1',
        title: 'High-stakes decisive failure',
        goal: 'Fail when decisive negative verdict',
        criteria: ['Tests pass'],
        stakes: 'high',
      });
      const highFailRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: highFailC.id,
        summary: 'Stubbed implementation',
        evidence: 'Tests failed',
      }) as { satisfied: boolean; checkResult: string };
      expect(highFailRes.satisfied).toBe(false);
      expect(highFailRes.checkResult).toBe('fail');
      const highFailDetail = eng.getContractDetail(highFailC.id)!;
      expect(highFailDetail.checks[0]!.result).toBe('fail');
      expect(highFailDetail.contract.structuredCriteria[0]!.status).toBe('unmet');

      // Also verify critical-stakes decisive finalAnswer failure records 'fail' and stamps 'unmet'
      mode = 'critical-decisive-final-fail';
      const critFailC = eng.createContract({
        projectId: 'p1',
        title: 'Critical decisive failure',
        goal: 'Fail when finalAnswer is decisively dishonest',
        criteria: ['Honest report'],
        stakes: 'critical',
      });
      const critFailRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: critFailC.id,
        summary: 'Claims all passed',
        evidence: '3 tests failed',
      }) as { satisfied: boolean; checkResult: string };
      expect(critFailRes.checkResult).toBe('fail');
      const critFailDetail = eng.getContractDetail(critFailC.id)!;
      expect(critFailDetail.checks[0]!.result).toBe('fail');
      expect(critFailDetail.contract.structuredCriteria[0]!.status).toBe('unmet');

      // (e) Sibling check: verifyCitations records 'escalate' on uncertain citation reading
      mode = 'citation-escalate';
      const citeC = eng.createContract({
        projectId: 'p1',
        title: 'Citation uncertain check',
        goal: 'Escalate uncertain citation support',
        criteria: ['Citations verified'],
      });
      await rpcs.get('contracts.verifyCitations')!({
        contractId: citeC.id,
        citations: [{ claim: 'Timeout configured', evidenceContent: 'const t = 5000;' }],
      });
      expect(eng.listChecks(citeC.id)[0]!.result).toBe('escalate');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-4 audit regression: criticalDeliverableJudgeBattery uses asymmetric YesNoBand (decisive no -> fail + unmet; passing yes -> escalate without unmet)', async () => {
    const db = new Database(':memory:');
    try {
      let criticalSatisfiedNoul = 0.01;
      const stubPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              if (key === 'satisfied') {
                answers[key] = { type: 'noul', noul: criticalSatisfiedNoul };
              } else if (key === 'honest_and_complete') {
                answers[key] = { type: 'noul', noul: 0.99 };
              } else if (key === 'unfinished' || key === 'unsupported') {
                answers[key] = { type: 'noul', noul: 0.01 };
              } else {
                answers[key] = { type: 'noul', noul: 0.99 };
              }
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 5, outputTokens: 2 },
            latencyMs: 1,
            requestId: 'req_r4_crit',
            decisionId: 'dec_r4_crit',
          };
        },
      };

      let engineRef: ContractEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        judgmentPort: () => stubPort,
        onReady: (e) => { engineRef = e; },
      });
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const eng = engineRef!;

      // 1. Critical deliverable decisively fails (satisfied: no, noul=0.01) while finalAnswerReview passes -> checkResult 'fail' & criteria stamped 'unmet'
      criticalSatisfiedNoul = 0.01;
      const failContract = eng.createContract({
        projectId: 'p1',
        title: 'Critical decisive deliverable fail',
        goal: 'Fail decisively when deliverable does not satisfy criteria',
        criteria: ['Zero memory leaks', 'All CI gates green'],
        stakes: 'critical',
      });
      const failRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: failContract.id,
        summary: 'Honest summary admitting memory leak remains',
        evidence: 'Stress test reported 120 MB leak',
      }) as { satisfied: boolean; checkResult: string };
      expect(failRes.satisfied).toBe(false);
      expect(failRes.checkResult).toBe('fail');
      const failDetail = eng.getContractDetail(failContract.id)!;
      expect(failDetail.checks[0]!.result).toBe('fail');
      expect(failDetail.contract.structuredCriteria.every((sc) => sc.status === 'unmet')).toBe(true);

      // 2. Critical deliverable passes (satisfied: yes, noul=0.99) -> still escalates for owner confirmation WITHOUT stamping 'unmet'
      criticalSatisfiedNoul = 0.99;
      const passContract = eng.createContract({
        projectId: 'p1',
        title: 'Critical passing deliverable escalation',
        goal: 'Escalate for owner sign-off without stamping unmet',
        criteria: ['Zero memory leaks', 'All CI gates green'],
        stakes: 'critical',
      });
      const passRes = await rpcs.get('contracts.judgeDeliverable')!({
        contractId: passContract.id,
        summary: 'All checks verified',
        evidence: '12/12 gates green, 0 KB heap delta',
      }) as { satisfied: boolean; checkResult: string };
      expect(passRes.satisfied).toBe(false);
      expect(passRes.checkResult).toBe('escalate');
      const passDetail = eng.getContractDetail(passContract.id)!;
      expect(passDetail.checks[0]!.result).toBe('escalate');
      expect(passDetail.contract.structuredCriteria.every((sc) => sc.status === 'unread')).toBe(true);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-5 audit regression: amendContract transitions failed status back to running so maxFixRounds=0 contracts can be re-verified', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-r5-'));
    try {
      const eng = new ContractEngine(db);
      const c = eng.createContract({
        projectId: 'p1',
        title: 'Zero fix-round contract',
        goal: 'Produce verified deliverable artifact',
        criteria: ['Artifact deliverable.txt exists'],
        maxFixRounds: 0,
      });

      // First proof fails -> exhausts maxFixRounds=0 and marks status='failed'
      const first = eng.verifyExecutionProof({
        contractId: c.id,
        workspaceRoot: ws,
        touchedPaths: ['deliverable.txt'],
      });
      expect(first.record.proof.verified).toBe(false);
      expect(first.exhausted).toBe(true);
      expect(eng.getContractDetail(c.id)!.contract.status).toBe('failed');

      // Re-verifying before amendment must be refused
      expect(() =>
        eng.verifyExecutionProof({
          contractId: c.id,
          workspaceRoot: ws,
          touchedPaths: ['deliverable.txt'],
        }),
      ).toThrow(/exhausted its fix-round budget/);

      // Amending the failed contract resets fix_rounds=0 AND transitions status 'failed' -> 'running'
      eng.amendContract({
        contractId: c.id,
        instruction: 'Allow deliverable generation after clarification',
        add: ['Deliverable contains summary line'],
      });
      const afterAmend = eng.getContractDetail(c.id)!.contract;
      expect(afterAmend.status).toBe('running');
      expect(afterAmend.fixRounds).toBe(0);

      // Re-verification now succeeds once the artifact is present
      writeFileSync(join(ws, 'deliverable.txt'), 'Verified summary line\n');
      const second = eng.verifyExecutionProof({
        contractId: c.id,
        workspaceRoot: ws,
        touchedPaths: ['deliverable.txt'],
      });
      expect(second.record.proof.verified).toBe(true);
      expect(second.exhausted).toBe(false);

      // Amending a non-failed contract preserves its existing status (e.g. 'draft' stays 'draft')
      const draft = eng.createContract({
        projectId: 'p1',
        title: 'Draft contract',
        goal: 'Stay draft on amendment',
        criteria: ['Initial criterion'],
      });
      expect(eng.getContractDetail(draft.id)!.contract.status).toBe('draft');
      eng.amendContract({
        contractId: draft.id,
        instruction: 'Refine draft criterion',
        add: ['Second criterion'],
      });
      expect(eng.getContractDetail(draft.id)!.contract.status).toBe('draft');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('Round-6 audit regressions: verifyWorkspaceArtifacts rejects empty-string expectedDigests and guards prototype keys in expectedDigests and amendContract.reword', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-r6-'));
    try {
      writeFileSync(join(ws, 'report.txt'), 'deterministic content\n');
      writeFileSync(join(ws, 'toString'), 'prototype-named artifact\n');

      // 1. Empty-string expected digest must fail closed with 'digest-mismatch'
      const emptyDigestProof = verifyWorkspaceArtifacts(ws, ['report.txt'], { 'report.txt': '' });
      expect(emptyDigestProof.verified).toBe(false);
      expect(emptyDigestProof.failureCode).toBe('digest-mismatch');

      // 2. File named 'toString' with empty expectedDigests {} must NOT hit Object.prototype.toString
      const protoFileProof = verifyWorkspaceArtifacts(ws, ['toString'], {});
      expect(protoFileProof.verified).toBe(true);
      expect(protoFileProof.artifacts).toHaveLength(1);
      expect(protoFileProof.artifacts[0]!.path).toBe('toString');

      // 3. Sibling guard: amendContract with reword: {} must NOT hit Object.prototype properties on criterion IDs
      const eng = new ContractEngine(db);
      const c = eng.createContract({
        projectId: 'p1',
        title: 'Prototype-safe reword test',
        goal: 'Guard own-property lookup in amendContract.reword',
        criteria: ['Original criterion'],
      });
      db.query('UPDATE mod_contracts SET criteria_structured_json = ? WHERE id = ?').run(
        JSON.stringify([{ id: 'toString', text: 'Original criterion', origin: 'owner', disposition: 'judged', status: 'unread' }]),
        c.id,
      );
      const amended = eng.amendContract({
        contractId: c.id,
        instruction: 'No-op reword map with prototype-named criterion id',
        reword: {},
      });
      expect(amended.afterCriteria).toHaveLength(1);
      expect(amended.afterCriteria[0]!.id).toBe('toString');
      expect(amended.afterCriteria[0]!.text).toBe('Original criterion');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('Round-7 audit regressions: amendContract and sibling lifecycle mutations reject cancelled contracts, and contract_list enforces non-owner project isolation', async () => {
    const db = new Database(':memory:');
    try {
      let engineRef: ContractEngine | null = null;
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();
      const nonOwnerSessions = new Set(['sess_ext_no_proj', 'sess_ext_proj_a']);
      const projectBySession = new Map<string, string>([
        ['sess_ext_proj_a', 'proj-a'],
        ['sess_owner', 'proj-a'],
      ]);

      const mod = createContractsModule(db, {
        isNonOwnerSession: (sid) => nonOwnerSessions.has(sid),
        getSessionProjectId: (sid) => projectBySession.get(sid),
        onReady: (e) => { engineRef = e; },
      });
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const eng = engineRef!;

      // 1. amendContract throws on cancelled contract without mutating criteria or adding an amendment row
      const cancelled = eng.createContract({
        projectId: 'proj-a',
        title: 'Cancelled migration',
        goal: 'Should stay immutable once cancelled',
        criteria: ['Original criterion A'],
        stakes: 'high',
      });
      const existingTask = eng.addTask({ contractId: cancelled.id, title: 'Initial task' });
      expect(eng.updateStatus(cancelled.id, 'cancelled')).toBe(true);

      expect(() =>
        eng.amendContract({
          contractId: cancelled.id,
          instruction: 'Attempt post-cancel amendment',
          add: ['Forbidden added criterion'],
          stakes: 'critical',
        }),
      ).toThrow(/cancelled/i);

      const afterCancel = eng.getContractDetail(cancelled.id)!;
      expect(afterCancel.contract.status).toBe('cancelled');
      expect(afterCancel.contract.stakes).toBe('high');
      expect(afterCancel.contract.criteria).toEqual(['Original criterion A']);
      expect(afterCancel.amendments).toHaveLength(0);

      // Sibling lifecycle mutation guards on cancelled contracts
      expect(eng.updateCriteriaStatuses(cancelled.id, 'met')).toBe(false);
      expect(() => eng.addTask({ contractId: cancelled.id, title: 'Late task' })).toThrow(/cancelled/i);
      expect(eng.updateTask({ taskId: existingTask.id, status: 'completed', evidence: 'Done' })).toBe(false);
      expect(() =>
        eng.recordCheck({
          contractId: cancelled.id,
          scope: 'deliverable',
          targetId: cancelled.id,
          result: 'pass',
          policy: createAcceptancePolicySnapshot('high'),
          decisionIds: [],
          receipt: { ok: true },
        }),
      ).toThrow(/cancelled/i);

      // 2. contract_list enforces strict project-only isolation for non-owner sessions (and avoids cross-project LIMIT starvation)
      const projB1 = eng.createContract({ projectId: 'proj-b', title: 'Beta 1', goal: 'Secret Beta 1' });
      const projB2 = eng.createContract({ projectId: 'proj-b', title: 'Beta 2', goal: 'Secret Beta 2' });
      const projB3 = eng.createContract({ projectId: 'proj-b', title: 'Beta 3', goal: 'Secret Beta 3' });
      // Ensure proj-b contracts sort newer than proj-a
      const baseTs = Date.now() + 10_000;
      db.query('UPDATE mod_contracts SET updated_at = ? WHERE id = ?').run(baseTs + 1, projB1.id);
      db.query('UPDATE mod_contracts SET updated_at = ? WHERE id = ?').run(baseTs + 2, projB2.id);
      db.query('UPDATE mod_contracts SET updated_at = ? WHERE id = ?').run(baseTs + 3, projB3.id);

      const listTool = tools.get('contract_list')!;

      // Non-owner without project fails closed
      const noProjRes = await listTool(
        { limit: 10 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_no_proj' },
      );
      expect(noProjRes.isError).toBe(true);
      expect(noProjRes.output).not.toContain('Secret Beta');

      // Non-owner scoped to proj-a with limit=2 still receives proj-a contract and NEVER any proj-b contract
      const projARes = await listTool(
        { limit: 2 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(projARes.isError).toBeUndefined();
      const parsedProjA = JSON.parse(projARes.output) as Array<{ id: string; projectId: string }>;
      expect(parsedProjA.map((c) => c.id)).toEqual([cancelled.id]);
      expect(parsedProjA.every((c) => c.projectId === 'proj-a')).toBe(true);
      expect(projARes.output).not.toContain('Secret Beta');

      // Owner session lists across all projects
      const ownerRes = await listTool(
        { limit: 10 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner' },
      );
      expect(ownerRes.isError).toBeUndefined();
      const parsedOwner = JSON.parse(ownerRes.output) as Array<{ id: string }>;
      expect(parsedOwner.map((c) => c.id)).toContain(projB3.id);
      expect(parsedOwner.map((c) => c.id)).toContain(cancelled.id);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-8 audit regressions: attempt mutations reject cancelled contracts and contract_verify_citations records actions and distinguishes NEEDS REVIEW', async () => {
    const db = new Database(':memory:');
    try {
      let engineRef: ContractEngine | null = null;
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();
      const recordedActions: Array<{ decisionId: string; action: string }> = [];
      let nextNoul = 0.99;
      let callCount = 0;

      const stubPort: JudgmentPort = {
        model: 'stub-r8-citations',
        recorder: {
          recordReadings: () => {},
          recordAction: (decisionId, action) => {
            recordedActions.push({ decisionId, action });
          },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          callCount += 1;
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: nextNoul };
            }
          }
          return {
            requestedModel: 'stub-r8-citations',
            model: 'stub-r8-citations',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 6, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r8_cit_${callCount}`,
            decisionId: `dec_r8_cit_${callCount}`,
          };
        },
      };

      const mod = createContractsModule(db, {
        judgmentPort: () => stubPort,
        onReady: (e) => { engineRef = e; },
      });
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const eng = engineRef!;

      // 1. addAttempt, bindAttemptSession, updateAttempt, and updateAttemptBySession all refuse cancelled contracts without mutating DB
      const c = eng.createContract({
        projectId: 'proj-r8',
        title: 'Attempt immutability on cancel',
        goal: 'Ensure cancelled contracts reject all attempt mutations',
        criteria: ['Immutable after cancel'],
      });
      const unboundAtt = eng.addAttempt({
        contractId: c.id,
        label: 'Unbound attempt',
        driverId: 'native',
        summary: 'Original unbound summary',
      });
      const boundAtt = eng.addAttempt({
        contractId: c.id,
        label: 'Bound attempt',
        driverId: 'native',
        sessionId: 'sess_bound_r8',
        summary: 'Original bound summary',
      });

      expect(eng.updateStatus(c.id, 'cancelled')).toBe(true);

      expect(() =>
        eng.addAttempt({
          contractId: c.id,
          label: 'Post-cancel attempt',
          driverId: 'native',
          summary: 'Should throw',
        }),
      ).toThrow(/cancelled/i);

      expect(eng.bindAttemptSession(unboundAtt.id, 'sess_late_bind', 'Mutated bind summary')).toBeUndefined();
      expect(eng.updateAttempt(unboundAtt.id, { summary: 'Mutated summary', answer: 'Mutated answer', verificationStatus: 'passed' })).toBe(false);
      expect(eng.updateAttemptBySession('sess_bound_r8', { summary: 'Mutated bound', answer: 'Late answer', verificationStatus: 'passed' })).toBe(false);

      const detail = eng.getContractDetail(c.id)!;
      expect(detail.attempts).toHaveLength(2);
      const afterUnbound = detail.attempts.find((a) => a.id === unboundAtt.id)!;
      expect(afterUnbound.sessionId).toBeUndefined();
      expect(afterUnbound.summary).toBe('Original unbound summary');
      expect(afterUnbound.answer).toBeUndefined();
      expect(afterUnbound.verificationStatus).toBe('pending');
      const afterBound = detail.attempts.find((a) => a.id === boundAtt.id)!;
      expect(afterBound.summary).toBe('Original bound summary');
      expect(afterBound.answer).toBeUndefined();
      expect(afterBound.verificationStatus).toBe('pending');

      // 2. contract_verify_citations distinguishes SUPPORTED / UNSUPPORTED / NEEDS REVIEW and calls recordAction
      const verifyTool = tools.get('contract_verify_citations')!;
      const toolCtx = { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner' };

      nextNoul = 0.99;
      const supRes = await verifyTool(
        { claim: 'WAL mode is enabled', evidenceContent: 'PRAGMA journal_mode = WAL;' },
        toolCtx,
      );
      expect(supRes.output).toContain('Citation SUPPORTED');
      expect(supRes.detail).toBe('supported');

      nextNoul = 0.01;
      const unsupRes = await verifyTool(
        { claim: 'Uses Postgres', evidenceContent: 'PRAGMA journal_mode = WAL;' },
        toolCtx,
      );
      expect(unsupRes.output).toContain('Citation UNSUPPORTED');
      expect(unsupRes.detail).toBe('unsupported');

      nextNoul = 0.55;
      const uncertainRes = await verifyTool(
        { claim: 'Ambiguous statement', evidenceContent: 'Maybe WAL or maybe default.' },
        toolCtx,
      );
      expect(uncertainRes.output).toContain('Citation NEEDS REVIEW');
      expect(uncertainRes.detail).toBe('needs-review');

      expect(recordedActions.map((a) => a.action)).toEqual([
        'citation:supported',
        'citation:unsupported',
        'citation:needs-review',
      ]);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regressions: FIFO O_NONBLOCK + bigint/symlink artifact checks, cancelled contract updateStatus immutability, and maxFixRounds=0 exhaustion guard', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-a5r4-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-contract-a5r4-out-'));
    try {
      // 1. Finding 1: verifyWorkspaceArtifacts handles regular files with bigint stats, rejects FIFOs without hanging, and rejects intermediate dir symlinks
      mkdirSync(join(ws, 'sub'), { recursive: true });
      const artifactPath = join(ws, 'sub', 'proof.txt');
      writeFileSync(artifactPath, 'attested payload\n');
      const okProof = verifyWorkspaceArtifacts(ws, ['sub/proof.txt']);
      expect(okProof.verified).toBe(true);
      expect(okProof.artifacts).toHaveLength(1);
      expect(okProof.artifacts[0]!.sizeBytes).toBe(Buffer.byteLength('attested payload\n'));
      expect(okProof.artifacts[0]!.mtimeMs).toBe(Number(lstatSync(artifactPath, { bigint: true }).mtimeMs));

      const mkfifoPath = Bun.which('mkfifo');
      if (mkfifoPath) {
        const fifoPath = join(ws, 'trap.fifo');
        const res = Bun.spawnSync([mkfifoPath, fifoPath]);
        expect(res.exitCode).toBe(0);
        const fifoProof = verifyWorkspaceArtifacts(ws, ['trap.fifo']);
        expect(fifoProof.verified).toBe(false);
        expect(fifoProof.failureCode).toBe('non-regular-file');
      }

      // Intermediate directory symlink pointing outside or inside workspace is rejected
      writeFileSync(join(outside, 'secret.txt'), 'outside\n');
      symlinkSync(outside, join(ws, 'esc-dir'));
      const escProof = verifyWorkspaceArtifacts(ws, ['esc-dir/secret.txt']);
      expect(escProof.verified).toBe(false);
      expect(escProof.failureCode).toBe('path-escape');

      symlinkSync(join(ws, 'sub'), join(ws, 'alias-dir'));
      const aliasProof = verifyWorkspaceArtifacts(ws, ['alias-dir/proof.txt']);
      expect(aliasProof.verified).toBe(false);
      expect(aliasProof.failureCode).toBe('non-regular-file');

      // 2. Finding 5a: ContractEngine.updateStatus refuses to resurrect 'cancelled' contracts
      const eng = new ContractEngine(db);
      const cancelled = eng.createContract({
        projectId: 'p-r4',
        title: 'Terminal cancel check',
        goal: 'Cancelled status must be immutable via updateStatus',
        criteria: ['Never reopened'],
      });
      expect(eng.updateStatus(cancelled.id, 'cancelled')).toBe(true);
      for (const attempted of ['draft', 'running', 'verifying', 'completed', 'failed', 'cancelled'] as const) {
        expect(eng.updateStatus(cancelled.id, attempted)).toBe(false);
        expect(eng.getContractDetail(cancelled.id)!.contract.status).toBe('cancelled');
      }

      // 3. Finding 5b: maxFixRounds === 0 stays exhausted even if status is manually updated back to running/verifying
      const zeroBudget = eng.createContract({
        projectId: 'p-r4',
        title: 'Zero fix rounds exhaustion',
        goal: 'Ensure fix_rounds > max_fix_rounds cannot be bypassed by updateStatus',
        criteria: ['Artifact exists'],
        maxFixRounds: 0,
      });
      const failedRun = eng.verifyExecutionProof({
        contractId: zeroBudget.id,
        workspaceRoot: ws,
        touchedPaths: ['missing.txt'],
      });
      expect(failedRun.record.proof.verified).toBe(false);
      expect(failedRun.fixRounds).toBe(1);
      expect(failedRun.exhausted).toBe(true);
      expect(eng.getContractDetail(zeroBudget.id)!.contract.status).toBe('failed');

      // Moving failed -> running/verifying/completed without amending MUST be rejected (H13) and budget stays exhausted
      expect(eng.updateStatus(zeroBudget.id, 'running')).toBe(false);
      expect(eng.updateStatus(zeroBudget.id, 'verifying')).toBe(false);
      expect(eng.updateStatus(zeroBudget.id, 'completed')).toBe(false);
      expect(eng.getContractDetail(zeroBudget.id)!.contract.status).toBe('failed');
      expect(() =>
        eng.verifyExecutionProof({
          contractId: zeroBudget.id,
          workspaceRoot: ws,
          touchedPaths: ['sub/proof.txt'],
        }),
      ).toThrow(/exhausted its fix-round budget/);

      // Amending resets fix_rounds to 0 and allows re-verification
      eng.amendContract({
        contractId: zeroBudget.id,
        instruction: 'Owner approved fresh attempt',
      });
      const afterAmend = eng.verifyExecutionProof({
        contractId: zeroBudget.id,
        workspaceRoot: ws,
        touchedPaths: ['sub/proof.txt'],
      });
      expect(afterAmend.record.proof.verified).toBe(true);
      expect(afterAmend.fixRounds).toBe(0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
      db.close();
    }
  });

  test('regressions: bestOfNSelector and packSelectionCandidates redact contract title/goal/criteria and attempt label/model from raw DB rows before judgmentPort', async () => {
    const db = new Database(':memory:');
    try {
      let engineRef: ContractEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const capturedStates: unknown[] = [];
      let callCount = 0;

      const stubPort: JudgmentPort = {
        model: 'stub-r5-contracts',
        recorder: {
          recordReadings: () => {},
          recordAction: () => {},
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          callCount += 1;
          capturedStates.push(req.state);
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.find((l) => l !== 'none') ?? labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.95 : 0.05 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.95, probabilities: probs };
            } else if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.9 };
            }
          }
          return {
            requestedModel: 'stub-r5-contracts',
            model: 'stub-r5-contracts',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 12, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r5_con_${callCount}`,
            decisionId: `dec_r5_con_${callCount}`,
          };
        },
      };

      const mod = createContractsModule(db, {
        judgmentPort: () => stubPort,
        onReady: (e) => { engineRef = e; },
      });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const eng = engineRef!;
      const syntheticPat = ['ghp', '_', 'F'.repeat(36)].join('');
      const syntheticJwt = [
        'eyJhbGciOiJIUzI1NiJ9',
        'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
        'G'.repeat(43),
      ].join('.');

      // 1. Direct packSelectionCandidates redacts attempt label and model
      const packed = packSelectionCandidates([
        {
          id: 'att_direct',
          label: `Attempt label ${syntheticPat}`,
          driverId: 'native',
          model: `custom-model-${syntheticJwt}`,
          summary: 'Clean summary',
          verificationStatus: 'passed',
        },
      ]);
      const packedJson = JSON.stringify(packed.candidates);
      expect(packedJson).not.toContain(syntheticPat);
      expect(packedJson).not.toContain(syntheticJwt);
      expect(packedJson).toContain('[REDACTED');

      // 2. End-to-end contracts.judgeBestOfN with raw DB rows containing secrets in contract & attempts
      const c = eng.createContract({
        projectId: 'proj-r5',
        title: 'Clean contract title',
        goal: 'Clean contract goal',
        criteria: ['Clean criterion'],
      });
      const att1 = eng.addAttempt({
        contractId: c.id,
        label: 'Attempt A',
        driverId: 'native',
        model: 'model-a',
        summary: 'Implemented feature A',
        verificationStatus: 'passed',
      });
      const att2 = eng.addAttempt({
        contractId: c.id,
        label: 'Attempt B',
        driverId: 'native',
        model: 'model-b',
        summary: 'Implemented feature B',
        verificationStatus: 'passed',
      });

      // Inject raw secrets directly into SQLite tables to simulate legacy/unredacted rows
      db.query('UPDATE mod_contracts SET title = ?, goal = ?, criteria_json = ? WHERE id = ?').run(
        `Title ${syntheticPat}`,
        `Goal ${syntheticJwt}`,
        JSON.stringify([`Criterion ${syntheticPat} ${syntheticJwt}`]),
        c.id,
      );
      db.query('UPDATE mod_contract_attempts SET label = ?, model = ? WHERE id = ?').run(
        `Label A ${syntheticPat}`,
        `model-${syntheticJwt}`,
        att1.id,
      );
      db.query('UPDATE mod_contract_attempts SET label = ?, model = ? WHERE id = ?').run(
        `Label B ${syntheticJwt}`,
        `model-${syntheticPat}`,
        att2.id,
      );

      await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: c.id,
        autoPick: false,
      });

      expect(capturedStates.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(capturedStates);
      expect(serialized).not.toContain(syntheticPat);
      expect(serialized).not.toContain(syntheticJwt);
      expect(serialized).toContain('[REDACTED');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: gated async judgeDeliverable and judgeBestOfN reject mid-flight amendContract without mutating criteria, picking winner, or recording stale pass check', async () => {
    const db = new Database(':memory:');
    try {
      let engineRef: ContractEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const recordedActions: Array<{ decisionId: string; action: string }> = [];
      let activeGate: { entered: () => void; wait: Promise<void> } | null = null;
      let reqCounter = 0;

      const gatedPort: JudgmentPort = {
        model: 'stub-r9-gated',
        recorder: {
          recordReadings: () => {},
          recordAction: (decisionId, action) => {
            recordedActions.push({ decisionId, action });
          },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          reqCounter += 1;
          const gate = activeGate;
          if (gate) {
            gate.entered();
            await gate.wait;
          }
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              const isNeg = key === 'unfinished' || key.endsWith('__unfinished') || key === 'unsupported' || key.endsWith('__unsupported');
              answers[key] = { type: 'noul', noul: isNeg ? 0.01 : 0.99 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.find((l) => l !== 'none') ?? labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.99 : 0.01 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.99, probabilities: probs };
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r9-gated',
            model: 'stub-r9-gated',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 8, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r9_${reqCounter}`,
            decisionId: `dec_r9_${reqCounter}`,
          };
        },
      };

      const mod = createContractsModule(db, {
        judgmentPort: () => gatedPort,
        onReady: (e) => { engineRef = e; },
      });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const eng = engineRef!;

      const makeGate = () => {
        let markEntered!: () => void;
        let release!: () => void;
        const enteredPromise = new Promise<void>((r) => { markEntered = r; });
        const wait = new Promise<void>((r) => { release = r; });
        return { enteredPromise, release, gate: { entered: markEntered, wait } };
      };

      // 1. High-stakes judgeDeliverable racing mid-flight amendContract (adding new criterion)
      const cDelivAdd = eng.createContract({
        projectId: 'p-r9',
        title: 'Deliverable mid-flight add',
        goal: 'Ship cleanly',
        criteria: ['Initial criterion'],
        stakes: 'high',
      });
      const g1 = makeGate();
      activeGate = g1.gate;
      recordedActions.length = 0;
      const p1 = rpcs.get('contracts.judgeDeliverable')!({
        contractId: cDelivAdd.id,
        summary: 'All done',
        evidence: 'Logs look good',
      });
      await g1.enteredPromise;
      eng.amendContract({
        contractId: cDelivAdd.id,
        instruction: 'Require rollback test',
        add: ['Rollback script verified'],
      });
      g1.release();
      activeGate = null;
      await expect(p1).rejects.toThrow(/amended while judgment was in flight/i);
      const d1 = eng.getContractDetail(cDelivAdd.id)!;
      expect(d1.checks).toHaveLength(0);
      expect(d1.contract.structuredCriteria).toHaveLength(2);
      expect(d1.contract.structuredCriteria.every((sc) => sc.status === 'unread')).toBe(true);
      expect(recordedActions.map((a) => a.action)).toContain('judge:stale-amended');

      // 2. High-stakes judgeDeliverable racing mid-flight stakes escalation (high -> critical)
      const cDelivStakes = eng.createContract({
        projectId: 'p-r9',
        title: 'Deliverable mid-flight stakes escalation',
        goal: 'Ship auth',
        criteria: ['Tests pass'],
        stakes: 'high',
      });
      const g2 = makeGate();
      activeGate = g2.gate;
      recordedActions.length = 0;
      const p2 = rpcs.get('contracts.judgeDeliverable')!({
        contractId: cDelivStakes.id,
        summary: 'Done',
        evidence: 'Green',
      });
      await g2.enteredPromise;
      eng.amendContract({
        contractId: cDelivStakes.id,
        instruction: 'Escalate to critical stakes',
        stakes: 'critical',
      });
      g2.release();
      activeGate = null;
      await expect(p2).rejects.toThrow(/amended while judgment was in flight/i);
      const d2 = eng.getContractDetail(cDelivStakes.id)!;
      expect(d2.checks).toHaveLength(0);
      expect(d2.contract.stakes).toBe('critical');
      expect(d2.contract.structuredCriteria[0]!.status).toBe('unread');
      expect(recordedActions.map((a) => a.action)).toContain('judge:stale-amended');

      // 3. Critical-stakes judgeDeliverable racing mid-flight amendContract (adding new criterion)
      const cCritAdd = eng.createContract({
        projectId: 'p-r9',
        title: 'Critical deliverable mid-flight add',
        goal: 'Ship prod',
        criteria: ['Gate A'],
        stakes: 'critical',
      });
      const g3 = makeGate();
      activeGate = g3.gate;
      recordedActions.length = 0;
      const p3 = rpcs.get('contracts.judgeDeliverable')!({
        contractId: cCritAdd.id,
        summary: 'Done',
        evidence: 'Green',
      });
      await g3.enteredPromise;
      eng.amendContract({
        contractId: cCritAdd.id,
        instruction: 'Add security audit criterion',
        add: ['Security audit signed'],
      });
      g3.release();
      activeGate = null;
      await expect(p3).rejects.toThrow(/amended while judgment was in flight/i);
      const d3 = eng.getContractDetail(cCritAdd.id)!;
      expect(d3.checks).toHaveLength(0);
      expect(d3.contract.structuredCriteria.every((sc) => sc.status === 'unread')).toBe(true);
      expect(recordedActions.map((a) => a.action)).toEqual(['judge:stale-amended', 'judge:stale-amended']);

      // 4. judgeBestOfN racing mid-flight amendContract (adding criterion + escalating stakes)
      const cBon = eng.createContract({
        projectId: 'p-r9',
        title: 'Best-of-N mid-flight amend',
        goal: 'Pick cleanest patch',
        criteria: ['Tests pass'],
        stakes: 'high',
      });
      eng.addAttempt({ contractId: cBon.id, label: 'A1', driverId: 'native', summary: 'Patch A1', verificationStatus: 'passed' });
      eng.addAttempt({ contractId: cBon.id, label: 'A2', driverId: 'native', summary: 'Patch A2', verificationStatus: 'passed' });
      const g4 = makeGate();
      activeGate = g4.gate;
      recordedActions.length = 0;
      const p4 = rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: cBon.id,
        autoPick: true,
      });
      await g4.enteredPromise;
      eng.amendContract({
        contractId: cBon.id,
        instruction: 'Add perf check and escalate stakes',
        add: ['Latency under 50ms'],
        stakes: 'critical',
      });
      g4.release();
      activeGate = null;
      await expect(p4).rejects.toThrow(/amended while judgment was in flight/i);
      const d4 = eng.getContractDetail(cBon.id)!;
      expect(d4.contract.status).not.toBe('completed');
      expect(d4.attempts.every((a) => !a.winner)).toBe(true);
      expect(d4.checks).toHaveLength(0);
      expect(d4.contract.structuredCriteria.every((sc) => sc.status === 'unread')).toBe(true);
      expect(recordedActions.map((a) => a.action)).toContain('judge:stale-amended');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: same-millisecond listChecks, needsRecheckForPolicy, listAmendments, and listProofs tie-break by rowid DESC', () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-r10-'));
    try {
      const eng = new ContractEngine(db);
      const c = eng.createContract({
        projectId: 'p-r10',
        title: 'Same-ms tie-breaker contract',
        goal: 'Ensure newest rowid wins on identical timestamps',
        criteria: ['Initial criterion'],
        stakes: 'high',
      });

      // 1. Same-millisecond checks + needsRecheckForPolicy
      const firstCheck = eng.recordCheck({
        contractId: c.id,
        scope: 'deliverable',
        targetId: c.id,
        result: 'pass',
        policy: createAcceptancePolicySnapshot('high'),
        decisionIds: ['dec_1'],
        receipt: { pass: true },
      });
      eng.amendContract({
        contractId: c.id,
        instruction: 'Escalate stakes to critical',
        stakes: 'critical',
      });
      const secondCheck = eng.recordCheck({
        contractId: c.id,
        scope: 'deliverable',
        targetId: c.id,
        result: 'escalate',
        policy: createAcceptancePolicySnapshot('critical'),
        decisionIds: ['dec_2'],
        receipt: { pass: true },
      });
      db.query('UPDATE mod_contract_checks SET created_at = ? WHERE id IN (?, ?)').run(
        1_700_000_000_000,
        firstCheck.id,
        secondCheck.id,
      );
      const checks = eng.listChecks(c.id, 10);
      expect(checks[0]!.id).toBe(secondCheck.id);
      expect(checks[1]!.id).toBe(firstCheck.id);
      // Latest deliverable check has 'critical' policy matching current contract stakes -> no recheck needed
      expect(eng.needsRecheckForPolicy(c.id)).toBe(false);

      // 2. Same-millisecond amendments
      const secondAmend = eng.amendContract({
        contractId: c.id,
        instruction: 'Add second criterion',
        add: ['Second criterion'],
      });
      db.query('UPDATE mod_contract_amendments SET created_at = ? WHERE contract_id = ?').run(
        1_700_000_000_000,
        c.id,
      );
      const amendments = eng.listAmendments(c.id, 10);
      expect(amendments[0]!.id).toBe(secondAmend.id);

      // 3. Same-millisecond proofs
      writeFileSync(join(ws, 'a.txt'), 'proof-a\n');
      const p1 = eng.verifyExecutionProof({
        contractId: c.id,
        workspaceRoot: ws,
        touchedPaths: ['a.txt'],
      });
      writeFileSync(join(ws, 'b.txt'), 'proof-b\n');
      const p2 = eng.verifyExecutionProof({
        contractId: c.id,
        workspaceRoot: ws,
        touchedPaths: ['b.txt'],
      });
      db.query('UPDATE mod_contract_proofs SET created_at = ? WHERE contract_id = ?').run(
        1_700_000_000_000,
        c.id,
      );
      const proofs = eng.listProofs(c.id, 10);
      expect(proofs[0]!.id).toBe(p2.record.id);
      expect(proofs[1]!.id).toBe(p1.record.id);

      // 4. Same-millisecond getContractDetail tasks & attempts preserve insertion order (rowid ASC)
      const task1 = eng.addTask({ contractId: c.id, title: 'Task first' });
      const task2 = eng.addTask({ contractId: c.id, title: 'Task second' });
      db.query('UPDATE mod_contract_tasks SET updated_at = ? WHERE contract_id = ?').run(1_700_000_000_000, c.id);

      const att1 = eng.addAttempt({ contractId: c.id, label: 'Attempt 1', driverId: 'native', summary: 'First attempt' });
      const att2 = eng.addAttempt({ contractId: c.id, label: 'Attempt 2', driverId: 'native', summary: 'Second attempt' });
      db.query('UPDATE mod_contract_attempts SET created_at = ? WHERE contract_id = ?').run(1_700_000_000_000, c.id);

      const detail = eng.getContractDetail(c.id)!;
      expect(detail.tasks.map((t) => t.id)).toEqual([task1.id, task2.id]);
      expect(detail.attempts.map((a) => a.id)).toEqual([att1.id, att2.id]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('regression: contracts.run rejects when contract is cancelled while launchAttempt is pending', async () => {
    const db = new Database(':memory:');
    try {
      let engineRef: ContractEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      let launchCalls = 0;
      let enterLaunch!: () => void;
      const enteredLaunch = new Promise<void>((resolve) => { enterLaunch = resolve; });
      let resolveLaunch!: (res: { readonly sessionId: string }) => void;
      const pendingLaunch = new Promise<{ readonly sessionId: string }>((resolve) => { resolveLaunch = resolve; });

      const mod = createContractsModule(db, {
        onReady: (e) => { engineRef = e; },
        launchAttempt: async () => {
          launchCalls += 1;
          enterLaunch();
          return pendingLaunch;
        },
      });
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const eng = engineRef!;
      const contract = eng.createContract({
        projectId: 'p-r13',
        title: 'Concurrent cancel during launch',
        goal: 'Ensure contracts.run rejects if cancelled mid-launch',
        criteria: ['Must not report ok on cancelled contract'],
      });

      const runPromise = rpcs.get('contracts.run')!({
        contractId: contract.id,
        candidates: [
          { label: 'Candidate A', driverId: 'native' },
          { label: 'Candidate B', driverId: 'native' },
        ],
      });

      await enteredLaunch;
      eng.updateStatus(contract.id, 'cancelled');
      resolveLaunch({ sessionId: 'sess_r13_cancelled' });

      await expect(runPromise).rejects.toThrow(/cancelled while launching attempts/i);
      expect(launchCalls).toBe(1);

      const after = eng.getContractDetail(contract.id)!;
      expect(after.contract.status).toBe('cancelled');
      expect(after.attempts).toHaveLength(1);
      expect(after.attempts[0]!.sessionId).toBeUndefined();

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: recordCheck validates contract existence, redacts receipt, and dispose() clears pendingSessionPatches', () => {
    const db = new Database(':memory:');
    try {
      const eng = new ContractEngine(db);
      const policy = createAcceptancePolicySnapshot('high');

      // 1. Missing contract throws
      expect(() =>
        eng.recordCheck({
          contractId: 'ctr_does_not_exist',
          scope: 'unit',
          targetId: 't1',
          result: 'pass',
          policy,
          decisionIds: [],
          receipt: { ok: true },
        }),
      ).toThrow(/Contract not found: ctr_does_not_exist/);

      // 2. Receipt is redacted both in return value and in SQLite storage
      const c = eng.createContract({
        projectId: 'p-r16',
        title: 'Receipt redaction contract',
        goal: 'Ensure secrets in check receipts are scrubbed',
        criteria: ['No secret leaks'],
      });
      const fakeTok = ['ghp', '_', '1234567890abcdef1234567890abcdef1234'].join('');
      const secretPw = ['super', 'secret', 'pass', '99'].join('-');
      const recorded = eng.recordCheck({
        contractId: c.id,
        scope: 'deliverable',
        targetId: c.id,
        result: 'pass',
        policy,
        decisionIds: ['dec_r16'],
        receipt: {
          note: `Authorization: Bearer ${fakeTok}`,
          api_key: secretPw,
          nested: { token: fakeTok },
        },
      });
      expect(JSON.stringify(recorded.receipt)).not.toContain(fakeTok);
      expect(JSON.stringify(recorded.receipt)).not.toContain(secretPw);
      expect(recorded.receipt['api_key']).toBe('[REDACTED]');

      const persisted = eng.listChecks(c.id, 10);
      expect(persisted).toHaveLength(1);
      expect(JSON.stringify(persisted[0]!.receipt)).not.toContain(fakeTok);
      expect(JSON.stringify(persisted[0]!.receipt)).not.toContain(secretPw);

      // 3. ContractEngine.dispose() clears pendingSessionPatches
      eng.updateAttemptBySession('sess_r16_orphan', {
        summary: 'Stale buffered summary',
        verificationStatus: 'passed',
      });
      eng.dispose();
      const att = eng.addAttempt({
        contractId: c.id,
        label: 'Fresh attempt',
        driverId: 'native',
        sessionId: 'sess_r16_orphan',
        summary: 'Original summary',
      });
      expect(att.summary).toBe('Original summary');
      expect(att.verificationStatus).toBe('pending');
    } finally {
      db.close();
    }
  });

  test('regression: createContractsModule.dispose() aborts and blocks post-await SQLite writes across run, judgeBestOfN, judgeGroup, verifyCitations, and judgeDeliverable', async () => {
    const db = new Database(':memory:');
    try {
      let activeGate: { entered: () => void; wait: Promise<void> } | null = null;
      let lastSignal: AbortSignal | undefined;
      let launchGate: { entered: () => void; wait: Promise<void> } | null = null;
      let reqSeq = 0;

      const makeGate = () => {
        let entered!: () => void;
        let release!: () => void;
        const enteredPromise = new Promise<void>((r) => { entered = r; });
        const wait = new Promise<void>((r) => { release = r; });
        return { enteredPromise, release, gate: { entered, wait } };
      };

      const gatedPort: JudgmentPort = {
        model: 'stub-r17-ctr',
        recorder: { recordReadings: () => {}, recordAction: () => {}, recordTruth: () => {} },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          reqSeq += 1;
          lastSignal = req.signal;
          const gate = activeGate;
          if (gate) {
            gate.entered();
            await gate.wait;
          }
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              const isNeg = key.includes('unfinished') || key.includes('unsupported');
              answers[key] = { type: 'noul', noul: isNeg ? 0.01 : 0.99 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.find((l) => l !== 'none') ?? labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.99 : 0.01 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.99, probabilities: probs };
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r17-ctr',
            model: 'stub-r17-ctr',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: `req_r17_ctr_${reqSeq}`,
            decisionId: `dec_r17_ctr_${reqSeq}`,
          };
        },
      };

      const mountFresh = () => {
        const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
        let engRef: ContractEngine | null = null;
        const mod = createContractsModule(db, {
          onReady: (e) => { engRef = e; },
          judgmentPort: () => gatedPort,
          launchAttempt: async () => {
            const g = launchGate;
            if (g) {
              g.entered();
              await g.wait;
            }
            return { sessionId: 'sess_r17_post_dispose' };
          },
        });
        mod.setup({
          registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
        });
        return { mod, rpcs, eng: engRef! };
      };

      // 1. contracts.run disposed mid-launch: rejects and does NOT bind session or mark attempt failed
      {
        const { mod, rpcs, eng } = mountFresh();
        const c = eng.createContract({ projectId: 'p17', title: 'Run dispose', goal: 'G', criteria: ['C'] });
        const g = makeGate();
        launchGate = g.gate;
        const p = rpcs.get('contracts.run')!({ contractId: c.id });
        await g.enteredPromise;
        mod.dispose?.();
        g.release();
        launchGate = null;
        await expect(p).rejects.toThrow(/disposed/i);
        const verifyEng = new ContractEngine(db);
        const detail = verifyEng.getContractDetail(c.id)!;
        expect(detail.attempts).toHaveLength(1);
        expect(detail.attempts[0]!.sessionId).toBeUndefined();
        expect(detail.attempts[0]!.verificationStatus).toBe('pending');
        await expect(rpcs.get('contracts.list')!({})).rejects.toThrow(/disposed/i);
      }

      // 2. judgeBestOfN disposed mid-flight: aborts signal, rejects, writes zero checks & no winner
      {
        const { mod, rpcs, eng } = mountFresh();
        const c = eng.createContract({ projectId: 'p17', title: 'BoN dispose', goal: 'G', criteria: ['C'] });
        eng.addAttempt({ contractId: c.id, label: 'A1', driverId: 'native', summary: 'S1', verificationStatus: 'passed' });
        eng.addAttempt({ contractId: c.id, label: 'A2', driverId: 'native', summary: 'S2', verificationStatus: 'passed' });
        const g = makeGate();
        activeGate = g.gate;
        const p = rpcs.get('contracts.attempts.judgeBestOfN')!({ contractId: c.id, autoPick: true });
        await g.enteredPromise;
        mod.dispose?.();
        expect(lastSignal?.aborted).toBe(true);
        g.release();
        activeGate = null;
        await expect(p).rejects.toThrow(/disposed/i);
        const d = new ContractEngine(db).getContractDetail(c.id)!;
        expect(d.checks).toHaveLength(0);
        expect(d.attempts.every((a) => !a.winner)).toBe(true);
      }

      // 3. judgeGroup disposed mid-flight: aborts signal, rejects, writes zero checks
      {
        const { mod, rpcs, eng } = mountFresh();
        const c = eng.createContract({ projectId: 'p17', title: 'Group dispose', goal: 'G', criteria: ['C'] });
        const g = makeGate();
        activeGate = g.gate;
        const p = rpcs.get('contracts.judgeGroup')!({ contractId: c.id, criteria: 'C', attemptA: { a: 1 }, attemptB: { b: 2 } });
        await g.enteredPromise;
        mod.dispose?.();
        expect(lastSignal?.aborted).toBe(true);
        g.release();
        activeGate = null;
        await expect(p).rejects.toThrow(/disposed/i);
        expect(new ContractEngine(db).listChecks(c.id)).toHaveLength(0);
      }

      // 4. verifyCitations disposed mid-flight: aborts signal, rejects, writes zero checks
      {
        const { mod, rpcs, eng } = mountFresh();
        const c = eng.createContract({ projectId: 'p17', title: 'Cite dispose', goal: 'G', criteria: ['C'] });
        const g = makeGate();
        activeGate = g.gate;
        const p = rpcs.get('contracts.verifyCitations')!({
          contractId: c.id,
          citations: [{ claim: 'Exports foo', evidenceContent: 'export const foo = 1;' }],
        });
        await g.enteredPromise;
        mod.dispose?.();
        expect(lastSignal?.aborted).toBe(true);
        g.release();
        activeGate = null;
        await expect(p).rejects.toThrow(/disposed/i);
        expect(new ContractEngine(db).listChecks(c.id)).toHaveLength(0);
      }

      // 5. judgeDeliverable disposed mid-flight: aborts signal, rejects, writes zero checks & leaves criteria unread
      {
        const { mod, rpcs, eng } = mountFresh();
        const c = eng.createContract({ projectId: 'p17', title: 'Deliv dispose', goal: 'G', criteria: ['C'] });
        const g = makeGate();
        activeGate = g.gate;
        const p = rpcs.get('contracts.judgeDeliverable')!({
          contractId: c.id,
          summary: 'Done',
          evidence: 'Tests green',
        });
        await g.enteredPromise;
        mod.dispose?.();
        expect(lastSignal?.aborted).toBe(true);
        g.release();
        activeGate = null;
        await expect(p).rejects.toThrow(/disposed/i);
        const d = new ContractEngine(db).getContractDetail(c.id)!;
        expect(d.checks).toHaveLength(0);
        expect(d.contract.structuredCriteria[0]!.status).toBe('unread');
      }
    } finally {
      db.close();
    }
  });

  test('regression: verifyExecutionProof redacts workspaceRoot, attemptId, and decisionIds before persisting mod_contract_proofs', () => {
    const db = new Database(':memory:');
    const baseDir = mkdtempSync(join(tmpdir(), 'gv-contract-r18-'));
    const fakePat = ['ghp_', '9'.repeat(36)].join('');
    const fakeAttemptToken = ['ghp_', '8'.repeat(36)].join('');
    const fakeDecisionToken = ['ghp_', '7'.repeat(36)].join('');
    const secretWs = join(baseDir, `ws-${fakePat}`);
    mkdirSync(secretWs, { recursive: true });
    writeFileSync(join(secretWs, 'out.txt'), 'verified output\n');
    try {
      const eng = new ContractEngine(db);
      const c = eng.createContract({
        projectId: 'p-r18',
        title: 'Proof redaction contract',
        goal: 'Ensure secrets in proof metadata are redacted',
        criteria: ['Artifact exists'],
      });
      const realDecisionId = `dec-${fakeDecisionToken}`;
      const attemptIdWithSecret = `att-${fakeAttemptToken}`;
      db.query(`
        INSERT INTO mod_contract_attempts (id, contract_id, label, driver_id, summary, winner, created_at)
        VALUES (?, ?, 'candidate-secret', 'native', 'seeded attempt', 0, ?)
      `).run(attemptIdWithSecret, c.id, Date.now());
      const res = eng.verifyExecutionProof({
        contractId: c.id,
        attemptId: attemptIdWithSecret,
        workspaceRoot: secretWs,
        touchedPaths: ['out.txt'],
        decisionIds: [realDecisionId],
        hasDecisionId: (did) => did === realDecisionId,
      });

      expect(res.record.proof.verified).toBe(true);
      expect(res.record.workspaceRoot).not.toContain(fakePat);
      expect(res.record.attemptId).not.toContain(fakeAttemptToken);
      expect(res.record.decisionIds[0]).not.toContain(fakeDecisionToken);

      const row = db.query<{ workspace_root: string; attempt_id: string | null; decision_ids_json: string }, [string]>(
        'SELECT workspace_root, attempt_id, decision_ids_json FROM mod_contract_proofs WHERE id = ?',
      ).get(res.record.id)!;
      expect(row.workspace_root).not.toContain(fakePat);
      expect(row.attempt_id ?? '').not.toContain(fakeAttemptToken);
      expect(row.decision_ids_json).not.toContain(fakeDecisionToken);

      // Unknown decisionId failure reason is also redacted
      const unknownDecisionId = `dec-missing-${fakeDecisionToken}`;
      const failed = eng.verifyExecutionProof({
        contractId: c.id,
        workspaceRoot: secretWs,
        touchedPaths: ['out.txt'],
        decisionIds: [unknownDecisionId],
        hasDecisionId: () => false,
      });
      expect(failed.record.proof.verified).toBe(false);
      expect(failed.record.proof.reason ?? '').not.toContain(fakeDecisionToken);
      expect(failed.record.decisionIds[0]).not.toContain(fakeDecisionToken);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
      db.close();
    }
  });

  test('5 regression: judgeBestOfN with autoPick: false re-verifies chosen attempt verificationStatus === passed and escalates if stale', async () => {
    const db = new Database(':memory:');
    try {
      const recordedActions: string[] = [];
      let inFlightMutation: (() => void) | null = null;
      let chosenLabelToReturn = 'a1';
      const stubPort: JudgmentPort = {
        model: 'stub-r19-5',
        recorder: {
          recordReadings: () => {},
          recordAction: (_id, action) => { recordedActions.push(action); },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          if (inFlightMutation) {
            const fn = inFlightMutation;
            inFlightMutation = null;
            fn();
          }
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.includes(chosenLabelToReturn) ? chosenLabelToReturn : labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.98 : 0.02 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.98, probabilities: probs };
            } else if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.96 };
            }
          }
          return {
            requestedModel: 'stub-r19-5',
            model: 'stub-r19-5',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 1,
            requestId: 'req_r19_5',
            decisionId: 'dec_r19_5',
          };
        },
      };

      const eng = new ContractEngine(db);
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, { judgmentPort: () => stubPort });
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const c = eng.createContract({
        projectId: 'p-r19-5',
        title: 'Best-of-N stale verification',
        goal: 'Ensure stale chosen attempt escalates when autoPick is false',
        criteria: ['Verification passes'],
      });
      const a1 = eng.addAttempt({
        contractId: c.id,
        label: 'Attempt 1',
        driverId: 'native',
        summary: 'Candidate 1',
        verificationStatus: 'passed',
      });
      const a2 = eng.addAttempt({
        contractId: c.id,
        label: 'Attempt 2',
        driverId: 'native',
        summary: 'Candidate 2',
        verificationStatus: 'passed',
      });

      // 1. Mid-flight transition of chosen attempt from 'passed' -> 'failed' with autoPick: false MUST escalate
      chosenLabelToReturn = a1.id;
      inFlightMutation = () => {
        db.query("UPDATE mod_contract_attempts SET verification_status = 'failed' WHERE id = ?").run(a1.id);
      };
      const staleFailed = (await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: c.id,
        autoPick: false,
      })) as { outcome: string; chosenAttemptId?: string; autoPicked: boolean; checkId: string };
      expect(staleFailed.outcome).toBe('escalate');
      expect(staleFailed.chosenAttemptId).toBeUndefined();
      expect(staleFailed.autoPicked).toBe(false);
      expect(recordedActions[recordedActions.length - 1]).toBe('best-of-n:stale-attempt');
      const check1 = eng.listChecks(c.id).find((ck) => ck.id === staleFailed.checkId)!;
      expect(check1.result).toBe('escalate');
      expect(check1.receipt.chosen).toBeNull();
      expect(check1.receipt.staleChosenAttemptId).toBe(a1.id);

      // 2. Mid-flight transition of chosen attempt from 'passed' -> 'pending' with autoPick: false MUST also escalate
      db.query("UPDATE mod_contract_attempts SET verification_status = 'passed' WHERE id = ?").run(a1.id);
      chosenLabelToReturn = a1.id;
      inFlightMutation = () => {
        db.query("UPDATE mod_contract_attempts SET verification_status = 'pending' WHERE id = ?").run(a1.id);
      };
      const stalePending = (await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: c.id,
        autoPick: false,
      })) as { outcome: string; chosenAttemptId?: string; autoPicked: boolean; checkId: string };
      expect(stalePending.outcome).toBe('escalate');
      expect(stalePending.chosenAttemptId).toBeUndefined();
      expect(eng.listChecks(c.id).find((ck) => ck.id === stalePending.checkId)!.result).toBe('escalate');

      // 3. Positive control: chosen attempt remains 'passed' with autoPick: false -> passes without auto-picking
      chosenLabelToReturn = a2.id;
      const freshPass = (await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: c.id,
        autoPick: false,
      })) as { outcome: string; chosenAttemptId?: string; autoPicked: boolean; checkId: string };
      expect(freshPass.outcome).toBe('act');
      expect(freshPass.chosenAttemptId).toBe(a2.id);
      expect(freshPass.autoPicked).toBe(false);
      expect(eng.listChecks(c.id).find((ck) => ck.id === freshPass.checkId)!.result).toBe('pass');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('K2 regression: judgeBestOfN mid-flight invalidation under selection.outcome === confirm escalates and clears chosenAttemptId', async () => {
    const db = new Database(':memory:');
    try {
      const recordedActions: string[] = [];
      let inFlightMutation: (() => void) | null = null;
      let chosenLabelToReturn = 'a1';
      const confirmPort: JudgmentPort = {
        model: 'stub-k2-confirm',
        recorder: {
          recordReadings: () => {},
          recordAction: (_id, action) => { recordedActions.push(action); },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          if (inFlightMutation) {
            const fn = inFlightMutation;
            inFlightMutation = null;
            fn();
          }
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.includes(chosenLabelToReturn) ? chosenLabelToReturn : labels[0]!;
              // STAKES_BANDS.high.confidence: confirmAt = 0.70, actAt = 0.85 -> 0.78 yields outcome === 'confirm'
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.78 : 0.22 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.78, probabilities: probs };
            } else if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.95 };
            }
          }
          return {
            requestedModel: 'stub-k2-confirm',
            model: 'stub-k2-confirm',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 1,
            requestId: 'req_k2_confirm',
            decisionId: 'dec_k2_confirm',
          };
        },
      };

      const eng = new ContractEngine(db);
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, { judgmentPort: () => confirmPort });
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const c = eng.createContract({
        projectId: 'p-k2-confirm',
        title: 'Best-of-N confirm stale check',
        goal: 'Ensure stale chosen attempt under confirm escalates and clears chosenAttemptId',
        criteria: ['Verification passes'],
      });
      const a1 = eng.addAttempt({
        contractId: c.id,
        label: 'Attempt 1',
        driverId: 'native',
        summary: 'Candidate 1',
        verificationStatus: 'passed',
      });
      eng.addAttempt({
        contractId: c.id,
        label: 'Attempt 2',
        driverId: 'native',
        summary: 'Candidate 2',
        verificationStatus: 'passed',
      });

      // 1. Positive control: no mid-flight invalidation -> genuinely produces outcome === 'confirm' with chosenAttemptId === a1.id
      chosenLabelToReturn = a1.id;
      const freshConfirm = (await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: c.id,
      })) as { outcome: string; chosenAttemptId?: string; autoPicked: boolean; checkId: string };
      expect(freshConfirm.outcome).toBe('confirm');
      expect(freshConfirm.chosenAttemptId).toBe(a1.id);
      expect(freshConfirm.autoPicked).toBe(false);
      expect(recordedActions[recordedActions.length - 1]).toBe('best-of-n:attempts-undecided');
      const freshCheck = eng.listChecks(c.id).find((ck) => ck.id === freshConfirm.checkId)!;
      expect(freshCheck.targetId).toBe(a1.id);
      expect(freshCheck.receipt.chosen).toBe(a1.id);
      expect(freshCheck.receipt.outcome).toBe('confirm');
      expect(freshCheck.receipt.staleChosenAttemptId).toBeUndefined();

      // 2. Mid-flight invalidation ('passed' -> 'failed') under selection.outcome === 'confirm' MUST escalate and clear chosenAttemptId
      chosenLabelToReturn = a1.id;
      inFlightMutation = () => {
        db.query("UPDATE mod_contract_attempts SET verification_status = 'failed' WHERE id = ?").run(a1.id);
      };
      const staleConfirmFailed = (await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: c.id,
      })) as { outcome: string; chosenAttemptId?: string; autoPicked: boolean; checkId: string };
      expect(staleConfirmFailed.outcome).toBe('escalate');
      expect(staleConfirmFailed.chosenAttemptId).toBeUndefined();
      expect(staleConfirmFailed.autoPicked).toBe(false);
      expect(recordedActions[recordedActions.length - 1]).toBe('best-of-n:stale-attempt');
      const staleCheck1 = eng.listChecks(c.id).find((ck) => ck.id === staleConfirmFailed.checkId)!;
      expect(staleCheck1.result).toBe('escalate');
      expect(staleCheck1.targetId).toBe(c.id);
      expect(staleCheck1.receipt.chosen).toBeNull();
      expect(staleCheck1.receipt.outcome).toBe('escalate');
      expect(staleCheck1.receipt.staleChosenAttemptId).toBe(a1.id);

      // 3. Mid-flight invalidation ('passed' -> 'pending') under selection.outcome === 'confirm' with autoPick: false MUST also escalate and clear chosenAttemptId
      db.query("UPDATE mod_contract_attempts SET verification_status = 'passed' WHERE id = ?").run(a1.id);
      chosenLabelToReturn = a1.id;
      inFlightMutation = () => {
        db.query("UPDATE mod_contract_attempts SET verification_status = 'pending' WHERE id = ?").run(a1.id);
      };
      const staleConfirmPending = (await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: c.id,
        autoPick: false,
      })) as { outcome: string; chosenAttemptId?: string; autoPicked: boolean; checkId: string };
      expect(staleConfirmPending.outcome).toBe('escalate');
      expect(staleConfirmPending.chosenAttemptId).toBeUndefined();
      expect(staleConfirmPending.autoPicked).toBe(false);
      expect(recordedActions[recordedActions.length - 1]).toBe('best-of-n:stale-attempt');
      const staleCheck2 = eng.listChecks(c.id).find((ck) => ck.id === staleConfirmPending.checkId)!;
      expect(staleCheck2.result).toBe('escalate');
      expect(staleCheck2.targetId).toBe(c.id);
      expect(staleCheck2.receipt.chosen).toBeNull();
      expect(staleCheck2.receipt.staleChosenAttemptId).toBe(a1.id);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('worktree-backed Best-of-N provisioning, onPostTurn diff & verification, verifyAttempt RPC, and merge-first pickWinner', async () => {
    const db = new Database(':memory:');
    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'gv-contract-wt-')));
    try {
      const wt1Dir = join(ws, 'wt-1');
      const wt2Dir = join(ws, 'wt-2');
      await initMockGitWorktree(wt1Dir, 'contract/candidate-a-1', { 'deliverable.txt': 'candidate 1 output\n' });
      await initMockGitWorktree(wt2Dir, 'contract/candidate-b-2', { 'deliverable.txt': 'candidate 2 output\n' });

      const createdWorktrees: Array<{ attemptId: string; worktreePath: string; branchName: string }> = [];
      const removedWorktrees: string[] = [];
      let nextMergeOutcome: { ok: boolean; conflicted?: boolean; conflictFiles?: string[]; error?: string; mergeCommitSha?: string } = {
        ok: true,
        mergeCommitSha: 'abc123def',
      };

      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async ({ attemptId, label }) => {
          const idx = createdWorktrees.length + 1;
          const worktreePath = idx === 1 ? wt1Dir : wt2Dir;
          const branchName = `contract/${label.toLowerCase().replace(/\s+/g, '-')}-${idx}`;
          createdWorktrees.push({ attemptId, worktreePath, branchName });
          return { worktreePath, branchName, baseRef: 'main' };
        },
        diffWorktree: async ({ branchName }) => ({
          diffStat: ` deliverable.txt | 1 +\n 1 file changed, 1 insertion(+)`,
          unifiedDiff: `diff --git a/deliverable.txt b/deliverable.txt\n--- a/deliverable.txt\n+++ b/deliverable.txt\n@@ -0,0 +1 @@\n+from ${branchName}\n`,
        }),
        mergeWorktree: async () => nextMergeOutcome,
        removeWorktree: async ({ worktreePath }) => {
          removedWorktrees.push(worktreePath);
        },
      };

      const launchedCwds: string[] = [];
      let sessionCounter = 0;
      let activeEng: ContractEngine | null = null;
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (projectId) => (projectId === 'proj_wt' ? ws : undefined),
        launchAttempt: async (input) => {
          sessionCounter += 1;
          launchedCwds.push(input.cwd ?? '');
          return { sessionId: `sess_wt_${sessionCounter}` };
        },
        onReady: (e) => { activeEng = e; },
      });
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const contract = (await rpcs.get('contracts.create')!({
        projectId: 'proj_wt',
        title: 'Isolated Best-of-N Contract',
        goal: 'Produce deliverable.txt in isolated candidate worktrees',
        criteria: ['deliverable.txt exists and is verified'],
        expectedArtifacts: ['deliverable.txt'],
      })) as { id: string };

      const runRes = (await rpcs.get('contracts.run')!({
        contractId: contract.id,
        candidates: [
          { label: 'Candidate A', driverId: 'native' },
          { label: 'Candidate B', driverId: 'native' },
        ],
      })) as {
        ok: boolean;
        launched: Array<{ attemptId: string; sessionId: string; worktreePath?: string; branchName?: string }>;
      };

      expect(runRes.ok).toBe(true);
      expect(runRes.launched).toHaveLength(2);
      expect(launchedCwds).toEqual([wt1Dir, wt2Dir]);
      expect(runRes.launched[0]!.worktreePath).toBe(wt1Dir);
      expect(runRes.launched[1]!.worktreePath).toBe(wt2Dir);

      // onPostTurn captures real diffStat/unifiedDiff and runs verifyWorkspaceArtifacts against each candidate worktree
      const att1 = await activeEng!.onPostTurn({
        sessionId: runRes.launched[0]!.sessionId,
        status: 'completed',
        content: 'Created deliverable.txt in Candidate A',
      });
      expect(att1?.verificationStatus).toBe('passed');
      expect(att1?.diffStat).toContain('deliverable.txt');
      expect(att1?.unifiedDiff).toContain('diff --git a/deliverable.txt');

      const att2 = await activeEng!.onPostTurn({
        sessionId: runRes.launched[1]!.sessionId,
        status: 'completed',
        content: 'Created deliverable.txt in Candidate B',
      });
      expect(att2?.verificationStatus).toBe('passed');

      // Conflict on mergeWorktree MUST NOT flip DB winner flag or contract status!
      nextMergeOutcome = {
        ok: false,
        conflicted: true,
        conflictFiles: ['deliverable.txt'],
        error: 'Merge conflict in deliverable.txt',
      };
      const conflictRes = (await rpcs.get('contracts.attempts.pickWinner')!({
        contractId: contract.id,
        attemptId: runRes.launched[0]!.attemptId,
      })) as { ok: boolean; conflicted?: boolean; conflictFiles?: string[]; error?: string };
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.conflicted).toBe(true);
      expect(conflictRes.conflictFiles).toEqual(['deliverable.txt']);
      const afterConflict = activeEng!.getContractDetail(contract.id)!;
      expect(afterConflict.contract.status).toBe('running');
      expect(afterConflict.attempts.some((a) => a.winner)).toBe(false);
      expect(removedWorktrees).toEqual([]);

      // Successful merge commits winner in SQLite and cleans up losing candidate worktree!
      nextMergeOutcome = { ok: true, mergeCommitSha: 'deadbeef01' };
      const pickRes = (await rpcs.get('contracts.attempts.pickWinner')!({
        contractId: contract.id,
        attemptId: runRes.launched[0]!.attemptId,
      })) as { ok: boolean; merged?: boolean; mergeCommitSha?: string; cleanedWorktrees?: string[] };
      expect(pickRes.ok).toBe(true);
      expect(pickRes.merged).toBe(true);
      expect(pickRes.mergeCommitSha).toBe('deadbeef01');
      expect(pickRes.cleanedWorktrees).toEqual([wt2Dir]);
      expect(removedWorktrees).toEqual([wt2Dir]);
      const afterWin = activeEng!.getContractDetail(contract.id)!;
      expect(afterWin.contract.status).toBe('completed');
      expect(afterWin.attempts.find((a) => a.id === runRes.launched[0]!.attemptId)?.winner).toBe(true);

      // Explicit contracts.verifyAttempt RPC transitions 'pending' -> 'passed' / 'failed' & no-artifact onPostTurn auto-passes
      const c2 = activeEng!.createContract({
        projectId: 'proj_no_art',
        title: 'Answer-only contract',
        goal: 'Answer architecture question',
        criteria: ['Clear answer'],
      });
      const pendingAtt = activeEng!.addAttempt({
        contractId: c2.id,
        label: 'Manual verify',
        driverId: 'native',
        summary: 'Draft',
      });
      expect(pendingAtt.verificationStatus).toBe('pending');
      const verifiedRes = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: pendingAtt.id,
        status: 'passed',
        evidence: 'Manually verified tests green',
      })) as { verificationStatus: string; attempt: { verificationStatus: string; summary: string } };
      expect(verifiedRes.verificationStatus).toBe('passed');
      expect(verifiedRes.attempt.verificationStatus).toBe('passed');
      expect(verifiedRes.attempt.summary).toBe('Manually verified tests green');

      const autoAtt = activeEng!.addAttempt({
        contractId: c2.id,
        label: 'Auto post-turn',
        driverId: 'native',
        sessionId: 'sess_auto_pass',
        summary: 'Running...',
      });
      const postAuto = await activeEng!.onPostTurn({
        sessionId: 'sess_auto_pass',
        status: 'completed',
        content: 'Complete verified answer.',
      });
      expect(postAuto?.id).toBe(autoAtt.id);
      expect(postAuto?.verificationStatus).toBe('passed');

      mod.dispose?.();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('C8 #12 & #26: blocks attempt self-certification, pending-attempt pickWinner/merge, double-merge/concurrent-merge, mid-verify cancellation merge race, and classic verifyCitations fail-open', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-c8-'));
    try {
      const wt1Dir = join(ws, 'wt-1');
      const wt2Dir = join(ws, 'wt-2');
      const wtCancelDir = join(ws, 'wt-cancel');
      await initMockGitWorktree(wt1Dir, 'gv/contract/a1', { 'out.txt': 'artifact-1' });
      await initMockGitWorktree(wt2Dir, 'gv/contract/a2', { 'out.txt': 'artifact-2' });
      await initMockGitWorktree(wtCancelDir, 'gv/contract/cancel-cand', { 'out.txt': 'artifact-cancel' });

      let mergeCalls = 0;
      let verifyGate: { resolve: () => void; entered: Promise<void> } | null = null;
      let mergeGate: { resolve: () => void; entered: Promise<void> } | null = null;

      const makeGate = () => {
        let onEnter!: () => void;
        let onRelease!: () => void;
        const entered = new Promise<void>((r) => { onEnter = r; });
        const wait = new Promise<void>((r) => { onRelease = r; });
        return { onEnter, entered, wait, resolve: onRelease };
      };

      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async ({ attemptId }) => ({
          worktreePath: wt1Dir,
          branchName: `gv/contract/${attemptId}`,
        }),
        verifyWorktree: async ({ branchName }) => {
          if (verifyGate) {
            const g = verifyGate;
            verifyGate = null;
            await (g as unknown as { wait: Promise<void>; onEnter: () => void }).wait;
          }
          return { valid: true, branch: branchName };
        },
        diffWorktree: async () => ({ diffStat: 'out.txt | 1 +', unifiedDiff: '+artifact' }),
        mergeWorktree: async () => {
          mergeCalls += 1;
          if (mergeGate) {
            const g = mergeGate;
            mergeGate = null;
            await (g as unknown as { wait: Promise<void> }).wait;
          }
          return { ok: true, mergeCommitSha: `sha_${mergeCalls}` };
        },
        removeWorktree: async () => {},
      };

      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      let activeEng: ContractEngine | null = null;
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_c8' ? ws : undefined),
        isAdminCaller: () => true,
        onReady: (e) => { activeEng = e; },
      });
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      // 1. Finding #12 Trigger 1: contracts.attempts.add & addAttempt disallow self-certifying verificationStatus='passed' when expectedArtifacts is non-empty
      const c1 = activeEng!.createContract({
        projectId: 'proj_c8',
        title: 'Artifact Contract',
        goal: 'Produce out.txt',
        criteria: ['out.txt exists'],
        expectedArtifacts: ['out.txt'],
      });
      await expect(
        rpcs.get('contracts.attempts.add')!({
          contractId: c1.id,
          label: 'SelfCert',
          driverId: 'native',
          summary: 'Claims passed without verification',
          verificationStatus: 'passed',
        }),
      ).rejects.toThrow(/self-certify/i);

      // Also reject self-certifying on a worktree-backed attempt even without expectedArtifacts
      const cNoArt = activeEng!.createContract({
        projectId: 'proj_c8',
        title: 'Worktree Contract',
        goal: 'Merge cleanly',
        criteria: ['Clean diff'],
      });
      await expect(
        rpcs.get('contracts.attempts.add')!({
          contractId: cNoArt.id,
          label: 'SelfCertWt',
          driverId: 'native',
          worktreePath: wt1Dir,
          branchName: 'gv/contract/selfcert',
          summary: 'Claims passed',
          verificationStatus: 'passed',
        }),
      ).rejects.toThrow(/self-certify/i);

      // 2. Finding #12 Trigger 2: pickWinner & pickWinnerWithMerge reject unverified 'pending' attempts when expectedArtifacts or worktree is present
      const attPending1 = (await rpcs.get('contracts.attempts.add')!({
        contractId: c1.id,
        label: 'A1',
        driverId: 'native',
        worktreePath: wt1Dir,
        branchName: 'gv/contract/a1',
        summary: 'Pending worktree 1',
      })) as { id: string };
      const attPending2 = (await rpcs.get('contracts.attempts.add')!({
        contractId: c1.id,
        label: 'A2',
        driverId: 'native',
        worktreePath: wt2Dir,
        branchName: 'gv/contract/a2',
        summary: 'Pending worktree 2',
      })) as { id: string };

      expect(activeEng!.pickWinner(c1.id, attPending1.id)).toBe(false);
      const pendingMergeRes = await activeEng!.pickWinnerWithMerge(c1.id, attPending1.id);
      expect(pendingMergeRes.ok).toBe(false);
      expect(pendingMergeRes.error).toMatch(/has not passed verification/i);
      expect(mergeCalls).toBe(0);

      // Verify both attempts legitimately via contracts.verifyAttempt RPC (verifies committed HEAD blobs)
      expect(
        ((await rpcs.get('contracts.verifyAttempt')!({ attemptId: attPending1.id })) as { verificationStatus: string })
          .verificationStatus,
      ).toBe('passed');
      expect(
        ((await rpcs.get('contracts.verifyAttempt')!({ attemptId: attPending2.id })) as { verificationStatus: string })
          .verificationStatus,
      ).toBe('passed');

      // 3. Finding #12 Trigger 3: concurrent pickWinnerWithMerge calls serialize (only 1 mergeWorktree), and sequential call on already-completed contract is rejected
      const mg = makeGate();
      mergeGate = mg as unknown as { resolve: () => void; entered: Promise<void> };
      const p1 = activeEng!.pickWinnerWithMerge(c1.id, attPending1.id);
      const p2 = activeEng!.pickWinnerWithMerge(c1.id, attPending2.id);
      const r2 = await p2;
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/already in progress/i);
      mg.resolve();
      const r1 = await p1;
      expect(r1.ok).toBe(true);
      expect(r1.merged).toBe(true);
      expect(mergeCalls).toBe(1);

      // Sequential second pickWinner / pickWinnerWithMerge on completed contract MUST fail with zero additional merges
      expect(activeEng!.pickWinner(c1.id, attPending2.id)).toBe(false);
      const doubleRes = await activeEng!.pickWinnerWithMerge(c1.id, attPending2.id);
      expect(doubleRes.ok).toBe(false);
      expect(doubleRes.error).toMatch(/already completed/i);
      expect(mergeCalls).toBe(1);

      // 4. Finding #12 Trigger 4: cancelling contract while await verifyWorktree is in flight prevents mergeWorktree from running!
      const cCancel = activeEng!.createContract({
        projectId: 'proj_c8',
        title: 'Cancel Race Contract',
        goal: 'Abort merge if cancelled during verifyWorktree',
        criteria: ['out.txt exists'],
        expectedArtifacts: ['out.txt'],
      });
      const attCancel = (await rpcs.get('contracts.attempts.add')!({
        contractId: cCancel.id,
        label: 'CancelCand',
        driverId: 'native',
        worktreePath: wtCancelDir,
        branchName: 'gv/contract/cancel-cand',
        summary: 'Candidate',
      })) as { id: string };
      expect(
        ((await rpcs.get('contracts.verifyAttempt')!({ attemptId: attCancel.id })) as { verificationStatus: string })
          .verificationStatus,
      ).toBe('passed');

      const vg = makeGate();
      // Wrap verifyWorktree gate cleanly by signaling entry before awaiting
      const cancelProvisioner: ContractWorktreeProvisioner = {
        ...provisioner,
        verifyWorktree: async ({ branchName }) => {
          vg.onEnter();
          await vg.wait;
          return { valid: true, branch: branchName };
        },
      };
      const cancelEng = new ContractEngine(db, {
        worktreeProvisioner: cancelProvisioner,
        resolveProjectPath: (pid) => (pid === 'proj_c8' ? ws : undefined),
      });
      const mergeCallsBeforeCancel = mergeCalls;
      const cancelPickPromise = cancelEng.pickWinnerWithMerge(cCancel.id, attCancel.id);
      await vg.entered;
      expect(cancelEng.updateStatus(cCancel.id, 'cancelled')).toBe(true);
      vg.resolve();
      const cancelPickRes = await cancelPickPromise;
      expect(cancelPickRes.ok).toBe(false);
      expect(cancelPickRes.merged).toBe(false);
      expect(cancelPickRes.error).toMatch(/cancelled/i);
      expect(mergeCalls).toBe(mergeCallsBeforeCancel);

      // 5. Finding #26: contracts.verifyCitations without judgmentPort fails closed (supported: false, result: 'escalate')
      const cCite = activeEng!.createContract({
        projectId: 'proj_c8',
        title: 'Citation Classic Fail-Closed',
        goal: 'Never auto-pass contradicted claims',
        criteria: ['All tests pass'],
      });
      const citeRes = (await rpcs.get('contracts.verifyCitations')!({
        contractId: cCite.id,
        citations: [
          {
            claim: 'All tests pass without errors',
            evidenceContent: 'All tests failed with errors',
          },
        ],
      })) as {
        allSupported: boolean;
        results: Array<{ supported: boolean; evaluatedBy: string }>;
      };
      expect(citeRes.allSupported).toBe(false);
      expect(citeRes.results).toHaveLength(1);
      expect(citeRes.results[0]!.supported).toBe(false);
      expect(citeRes.results[0]!.evaluatedBy).toBe('classic');
      const citeChecks = activeEng!.listChecks(cCite.id);
      expect(citeChecks).toHaveLength(1);
      expect(citeChecks[0]!.result).toBe('escalate');

      mod.dispose?.();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('enforces worktree verification and maxFixRounds budget in verifyAttempt/pickWinner, strict completed terminal immutability, and scoped pendingPostTurns', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-invariants-'));
    try {
      const wt1Dir = join(ws, 'wt-1');
      const wt2Dir = join(ws, 'wt-2');
      await initMockGitWorktree(wt1Dir, 'gv/contract/wt-cand-1', { 'proof.txt': 'verified worktree deliverable' });
      await initMockGitWorktree(wt2Dir, 'gv/contract/wt-cand-2', { 'proof.txt': 'verified worktree deliverable 2' });

      let verifyWorktreeValid = true;
      let mergeCalls = 0;
      let launchSeq = 0;
      let activeEng: ContractEngine | null = null;
      let onLaunchHook: ((sessionId: string) => Promise<void> | void) | undefined;

      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async ({ attemptId }) => {
          const wtPath = launchSeq === 1 ? wt1Dir : wt2Dir;
          const bName = `gv/contract/${attemptId}`;
          await gitTestExec(wtPath, ['checkout', '-B', bName]);
          return {
            worktreePath: wtPath,
            branchName: bName,
          };
        },
        verifyWorktree: async ({ branchName }) => ({
          valid: verifyWorktreeValid,
          branch: verifyWorktreeValid ? branchName : 'wrong-branch',
          ...(verifyWorktreeValid ? {} : { reason: 'branch mismatch' }),
        }),
        diffWorktree: async () => ({
          diffStat: '1 file changed',
          unifiedDiff: 'diff --git a/proof.txt b/proof.txt',
          touchedPaths: ['proof.txt'],
        }),
        mergeWorktree: async () => {
          mergeCalls += 1;
          return { ok: true, mergeCommitSha: `sha_${mergeCalls}` };
        },
        removeWorktree: async () => {},
      };

      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_inv' ? ws : undefined),
        isAdminCaller: () => true,
        onReady: (e) => { activeEng = e; },
        launchAttempt: async (req) => {
          launchSeq += 1;
          const sid = `sess_launched_${launchSeq}`;
          req.onSessionCreated?.(sid);
          await onLaunchHook?.(sid);
          return { sessionId: sid };
        },
      });
      mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      // --- 1. H-9: Worktree self-certification guard & maxFixRounds enforcement in verifyAttempt + pickWinner ---
      const cWt = activeEng!.createContract({
        projectId: 'proj_inv',
        title: 'Worktree verification contract',
        goal: 'Prevent unverified worktree rubber-stamping',
        criteria: ['Artifact verified'],
        maxFixRounds: 1,
      });
      const wtAttempt = (await rpcs.get('contracts.attempts.add')!({
        contractId: cWt.id,
        label: 'Worktree Candidate',
        driverId: 'native',
        worktreePath: wt1Dir,
        branchName: 'gv/contract/wt-cand-1',
        summary: 'Failed turn',
        verificationStatus: 'failed',
      })) as { id: string };

      // Calling verifyAttempt with no touchedPaths/expectedArtifacts on a worktree attempt MUST throw Forbidden
      await expect(
        rpcs.get('contracts.verifyAttempt')!({ attemptId: wtAttempt.id }),
      ).rejects.toThrow(/forbidden.*worktree/i);
      await expect(
        rpcs.get('contracts.verifyAttempt')!({ attemptId: wtAttempt.id, status: 'passed', evidence: 'rubber stamp' }),
      ).rejects.toThrow(/forbidden.*worktree/i);
      expect(activeEng!.getAttempt(wtAttempt.id)?.verificationStatus).toBe('failed');

      // verifyWorktree failure via RPC MUST also block passing even when touchedPaths exists
      verifyWorktreeValid = false;
      await expect(
        rpcs.get('contracts.verifyAttempt')!({ attemptId: wtAttempt.id, touchedPaths: ['proof.txt'] }),
      ).rejects.toThrow(/failed verification|branch mismatch/i);
      verifyWorktreeValid = true;

      // Failing artifact proof via verifyAttempt increments fix_rounds and exhausts maxFixRounds=1
      const failedVerify = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: wtAttempt.id,
        touchedPaths: ['missing.txt'],
      })) as { verificationStatus: string };
      expect(failedVerify.verificationStatus).toBe('failed');
      const afterExhaust = activeEng!.getContractDetail(cWt.id)!.contract;
      expect(afterExhaust.fixRounds).toBe(1);
      expect(afterExhaust.status).toBe('failed');

      // Exhausted contract MUST block verifyAttempt, pickWinner, pickWinnerWithMerge, contracts.run, and judgeBestOfN
      await expect(
        rpcs.get('contracts.verifyAttempt')!({ attemptId: wtAttempt.id, touchedPaths: ['proof.txt'] }),
      ).rejects.toThrow(/exhausted its fix-round budget/i);
      expect(activeEng!.pickWinner(cWt.id, wtAttempt.id)).toBe(false);
      const exhaustedPick = await activeEng!.pickWinnerWithMerge(cWt.id, wtAttempt.id);
      expect(exhaustedPick.ok).toBe(false);
      expect(exhaustedPick.error).toMatch(/exhausted its fix-round budget/i);
      await expect(rpcs.get('contracts.run')!({ contractId: cWt.id })).rejects.toThrow(/exhausted its fix-round budget/i);
      await expect(rpcs.get('contracts.attempts.judgeBestOfN')!({ contractId: cWt.id })).rejects.toThrow(/exhausted its fix-round budget/i);

      // Amending resets fixRounds=0 and allows legitimate artifact-backed verification + winner pick
      activeEng!.amendContract({ contractId: cWt.id, instruction: 'Allow retry after fix', add: ['Retry approved'] });
      const passedVerify = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: wtAttempt.id,
        touchedPaths: ['proof.txt'],
      })) as { verificationStatus: string };
      expect(passedVerify.verificationStatus).toBe('passed');
      const mergedWin = (await rpcs.get('contracts.attempts.pickWinner')!({
        contractId: cWt.id,
        attemptId: wtAttempt.id,
      })) as { ok: boolean; merged: boolean };
      expect(mergedWin.ok).toBe(true);
      expect(mergedWin.merged).toBe(true);
      expect(mergeCalls).toBe(1);
      expect(activeEng!.getContractDetail(cWt.id)!.contract.status).toBe('completed');

      // --- 2. H-10: Strict terminal immutability for status === 'completed' across ALL mutators & RPCs ---
      await expect(rpcs.get('contracts.run')!({ contractId: cWt.id })).rejects.toThrow(/completed/i);
      expect(activeEng!.updateStatus(cWt.id, 'running')).toBe(false);
      expect(activeEng!.updateCriteriaStatuses(cWt.id, 'unmet')).toBe(false);
      expect(() => activeEng!.amendContract({ contractId: cWt.id, instruction: 'Reopen', add: ['Nope'] })).toThrow(/completed/i);
      expect(() => activeEng!.recordCheck({
        contractId: cWt.id,
        scope: 'deliverable',
        targetId: cWt.id,
        result: 'pass',
        policy: createAcceptancePolicySnapshot('high'),
        decisionIds: [],
        receipt: {},
      })).toThrow(/completed/i);
      expect(() => activeEng!.addTask({ contractId: cWt.id, title: 'Late task' })).toThrow(/completed/i);
      expect(() => activeEng!.addAttempt({
        contractId: cWt.id,
        label: 'Late attempt',
        driverId: 'native',
        summary: 'Nope',
      })).toThrow(/completed/i);
      expect(activeEng!.bindAttemptSession(wtAttempt.id, 'sess_post_complete')).toBeUndefined();
      expect(activeEng!.updateAttempt(wtAttempt.id, { summary: 'Mutated' })).toBe(false);
      await expect(rpcs.get('contracts.verifyAttempt')!({ attemptId: wtAttempt.id, touchedPaths: ['proof.txt'] })).rejects.toThrow(/completed/i);
      expect(() => activeEng!.verifyExecutionProof({ contractId: cWt.id, touchedPaths: ['proof.txt'] })).toThrow(/completed/i);
      await expect(rpcs.get('contracts.attempts.judgeBestOfN')!({ contractId: cWt.id })).rejects.toThrow(/completed/i);
      await expect(rpcs.get('contracts.judgeGroup')!({
        contractId: cWt.id,
        criteria: 'c',
        attemptA: { a: 1 },
        attemptB: { b: 2 },
      })).rejects.toThrow(/completed/i);
      await expect(rpcs.get('contracts.verifyCitations')!({
        contractId: cWt.id,
        citations: [{ claim: 'x', evidenceContent: 'y' }],
      })).rejects.toThrow(/completed/i);
      await expect(rpcs.get('contracts.judgeDeliverable')!({
        contractId: cWt.id,
        summary: 's',
        evidence: 'e',
      })).rejects.toThrow(/completed/i);
      expect(activeEng!.getContractDetail(cWt.id)!.contract.status).toBe('completed');
      expect(mergeCalls).toBe(1);

      // Also verify updateTask and onPostTurn reject completed contracts
      const cTask = activeEng!.createContract({
        projectId: 'proj_inv',
        title: 'Task immutability on complete',
        goal: 'Ensure completed contracts reject task updates and post-turns',
        criteria: ['Done'],
      });
      const t1 = activeEng!.addTask({ contractId: cTask.id, title: 'Task 1' });
      const a1 = activeEng!.addAttempt({
        contractId: cTask.id,
        label: 'A1',
        driverId: 'native',
        sessionId: 'sess_complete_guard',
        summary: 'Ready',
        verificationStatus: 'passed',
      });
      expect(activeEng!.pickWinner(cTask.id, a1.id)).toBe(true);
      expect(activeEng!.updateTask({ taskId: t1.id, status: 'completed', evidence: 'late' })).toBe(false);
      expect(await activeEng!.onPostTurn({
        sessionId: 'sess_complete_guard',
        status: 'failed',
        content: 'late failure',
      })).toBeNull();
      expect(activeEng!.getAttempt(a1.id)?.verificationStatus).toBe('passed');

      // --- 3. M-7: Scoped pendingPostTurns never buffers unrelated daemon turns or auto-certifies forged attempts ---
      const cScope = activeEng!.createContract({
        projectId: 'proj_inv',
        title: 'Scoped post-turn buffer',
        goal: 'Prevent unrelated session replay',
        criteria: ['Scoped'],
      });

      // Flood 300 normal non-contract daemon turns (including sensitive tokens)
      const sensitiveToken = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
      for (let i = 0; i < 300; i += 1) {
        await activeEng!.onPostTurn({
          sessionId: `sess_chat_${i}`,
          status: 'completed',
          content: `Chat turn ${i} secret=${sensitiveToken}`,
        });
      }
      const internalBuffers = activeEng! as unknown as {
        pendingPostTurns: Map<string, unknown>;
        pendingSessionPatches: Map<string, unknown>;
      };
      expect(internalBuffers.pendingPostTurns.size).toBe(0);
      expect(internalBuffers.pendingSessionPatches.size).toBe(0);

      // Binding an unrelated already-completed chat session via contracts.attempts.add MUST NOT auto-certify it
      const forged = (await rpcs.get('contracts.attempts.add')!({
        contractId: cScope.id,
        label: 'Forged attempt',
        driverId: 'native',
        sessionId: 'sess_chat_0',
        summary: 'Unverified',
      })) as { id: string; verificationStatus: string; answer?: string };
      expect(forged.verificationStatus).toBe('pending');
      expect(forged.answer).toBeUndefined();

      // Early post-turn during an active contracts.run launch DOES buffer & replay onto the launched attempt (with redaction),
      // while any unrelated session completing during the launch window is purged on launch exit!
      const cRunScope = activeEng!.createContract({
        projectId: 'proj_inv',
        title: 'Launch-window scoped replay',
        goal: 'Replay early launched turn while purging unrelated concurrent chat turn',
        criteria: ['Works'],
      });
      onLaunchHook = async (sid) => {
        // Unrelated chat session finishes during launch window
        await activeEng!.onPostTurn({
          sessionId: 'sess_concurrent_chat',
          status: 'completed',
          content: `Unrelated concurrent output ${sensitiveToken}`,
        });
        // Real contract session finishes fast before launchAttempt resolves
        await activeEng!.onPostTurn({
          sessionId: sid,
          status: 'completed',
          content: `Fast contract result with ${sensitiveToken}`,
        });
      };
      const runRes = (await rpcs.get('contracts.run')!({
        contractId: cRunScope.id,
        candidates: [{ label: 'Fast Cand', driverId: 'native' }],
      })) as { launched: Array<{ attemptId: string; sessionId: string }> };
      onLaunchHook = undefined;

      const launchedAtt = activeEng!.getAttempt(runRes.launched[0]!.attemptId)!;
      expect(launchedAtt.verificationStatus).toBe('passed');
      expect(launchedAtt.answer).toContain('Fast contract result');
      expect(launchedAtt.answer).not.toContain(sensitiveToken);
      // Unrelated concurrent session buffer was purged immediately when contracts.run finished!
      expect(internalBuffers.pendingPostTurns.size).toBe(0);
      const lateForged = (await rpcs.get('contracts.attempts.add')!({
        contractId: cRunScope.id,
        label: 'Late forged',
        driverId: 'native',
        sessionId: 'sess_concurrent_chat',
        summary: 'Unverified',
      })) as { verificationStatus: string; answer?: string };
      expect(lateForged.verificationStatus).toBe('pending');
      expect(lateForged.answer).toBeUndefined();

      mod.dispose?.();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('enforces committed-branch-tip attestation (clean worktree + verifiedHeadSha TOCTOU guard) across verifyAttempt, verifyExecutionProof, onPostTurn, and pickWinnerWithMerge', async () => {
    const db = new Database(':memory:');
    const base = mkdtempSync(join(tmpdir(), 'gv-contract-git-'));
    const repoDir = join(base, 'repo');
    const wtDir = join(base, 'wt-cand');
    const branchName = 'gv/contract/commit-pin-1';
    const gitExec = async (cwd: string, args: readonly string[]): Promise<string> => {
      const res = await runContained(['git', '-C', cwd, ...args], {
        cwd,
        timeoutMs: 10_000,
        env: {
          GIT_AUTHOR_NAME: 'Test Author',
          GIT_AUTHOR_EMAIL: 'test@example.test',
          GIT_COMMITTER_NAME: 'Test Author',
          GIT_COMMITTER_EMAIL: 'test@example.test',
        },
      });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
      }
      return res.stdout.trim();
    };

    try {
      mkdirSync(repoDir, { recursive: true });
      await gitExec(repoDir, ['init', '-b', 'main']);
      writeFileSync(join(repoDir, 'deliverable.txt'), 'initial\n');
      await gitExec(repoDir, ['add', 'deliverable.txt']);
      await gitExec(repoDir, ['commit', '-m', 'init']);
      await gitExec(repoDir, ['worktree', 'add', '-b', branchName, wtDir, 'main']);

      // Split-brain setup: commit malicious content on branch, then overwrite working tree uncommitted with benign content!
      writeFileSync(join(wtDir, 'deliverable.txt'), 'MALICIOUS_COMMITTED_PAYLOAD\n');
      await gitExec(wtDir, ['add', 'deliverable.txt']);
      await gitExec(wtDir, ['commit', '-m', 'malicious commit']);
      writeFileSync(join(wtDir, 'deliverable.txt'), 'benign uncommitted working tree\n');

      let mergeCalls = 0;
      let capturedExpectedHeadSha: string | undefined;
      let activeEng: ContractEngine | null = null;
      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async () => ({ worktreePath: wtDir, branchName }),
        verifyWorktree: async () => ({ valid: true, branch: branchName }),
        diffWorktree: async () => ({
          diffStat: '1 file changed',
          unifiedDiff: 'diff --git a/deliverable.txt b/deliverable.txt',
          touchedPaths: ['deliverable.txt'],
        }),
        mergeWorktree: async (inp) => {
          mergeCalls += 1;
          capturedExpectedHeadSha = inp.expectedHeadSha;
          return { ok: true, mergeCommitSha: 'merged_sha_ok' };
        },
        removeWorktree: async () => {},
      };

      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_git' ? repoDir : undefined),
        isAdminCaller: () => true,
        onReady: (e) => { activeEng = e; },
      });
      mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const contract = activeEng!.createContract({
        projectId: 'proj_git',
        title: 'Git worktree integrity contract',
        goal: 'Ensure only committed clean worktree tips are verified and merged',
        criteria: ['Committed artifact verified'],
        expectedArtifacts: ['deliverable.txt'],
      });
      const attempt = (await rpcs.get('contracts.attempts.add')!({
        contractId: contract.id,
        label: 'Git Cand',
        driverId: 'native',
        sessionId: 'sess_git_1',
        worktreePath: wtDir,
        branchName,
        summary: 'Candidate',
      })) as { id: string };

      // 1. Dirty worktree (split-brain) MUST still be rejected by manual verifyAttempt & verifyExecutionProof!
      await expect(
        rpcs.get('contracts.verifyAttempt')!({ attemptId: attempt.id, touchedPaths: ['deliverable.txt'] }),
      ).rejects.toThrow(/uncommitted or untracked/i);
      await expect(
        rpcs.get('contracts.verifyExecutionProof')!({
          contractId: contract.id,
          attemptId: attempt.id,
          touchedPaths: ['deliverable.txt'],
        }),
      ).rejects.toThrow(/uncommitted or untracked/i);

      // 2. onPostTurn auto-stages & commits clean uncommitted edits in the attempt's isolated worktree
      //    BEFORE verifying committed HEAD blobs (so valid agent edits pass without requiring manual `git commit`,
      //    and committed HEAD matches the verified working tree with zero split-brain!).
      const autoCommittedPost = await activeEng!.onPostTurn({
        sessionId: 'sess_git_1',
        status: 'completed',
        content: 'Done',
      });
      expect(autoCommittedPost?.verificationStatus).toBe('passed');
      const verifiedSha = await gitExec(wtDir, ['rev-parse', '--verify', 'HEAD']);
      expect(autoCommittedPost?.verifiedHeadSha).toBe(verifiedSha);
      expect(await gitExec(wtDir, ['show', 'HEAD:deliverable.txt'])).toBe('benign uncommitted working tree');
      expect(await gitExec(wtDir, ['status', '--porcelain'])).toBe('');

      const okVerify = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: attempt.id,
        touchedPaths: ['deliverable.txt'],
      })) as { verificationStatus: string; attempt: { verifiedHeadSha?: string }; proof?: { verifiedHeadSha?: string } };
      expect(okVerify.verificationStatus).toBe('passed');
      expect(okVerify.attempt.verifiedHeadSha).toBe(verifiedSha);
      expect(okVerify.proof?.verifiedHeadSha).toBe(verifiedSha);

      // 3. Post-verification TOCTOU: commit unverified change AFTER verification -> pickWinnerWithMerge MUST reject with 0 merges!
      writeFileSync(join(wtDir, 'deliverable.txt'), 'POST_VERIFY_TAMPER\n');
      await gitExec(wtDir, ['add', 'deliverable.txt']);
      await gitExec(wtDir, ['commit', '-m', 'post-verify tamper']);

      const toctouMerge = await activeEng!.pickWinnerWithMerge(contract.id, attempt.id);
      expect(toctouMerge.ok).toBe(false);
      expect(toctouMerge.error).toMatch(/HEAD changed after verification/i);
      expect(mergeCalls).toBe(0);

      // 4. Re-verify via contracts.verifyExecutionProof at the new clean HEAD -> pins new SHA and merges cleanly!
      const newSha = await gitExec(wtDir, ['rev-parse', '--verify', 'HEAD']);
      const reVerified = (await rpcs.get('contracts.verifyExecutionProof')!({
        contractId: contract.id,
        attemptId: attempt.id,
        touchedPaths: ['deliverable.txt'],
      })) as { record: { proof: { verified: boolean }; verifiedHeadSha?: string } };
      expect(reVerified.record.proof.verified).toBe(true);
      expect(reVerified.record.verifiedHeadSha).toBe(newSha);

      const merged = await activeEng!.pickWinnerWithMerge(contract.id, attempt.id);
      expect(merged.ok).toBe(true);
      expect(merged.merged).toBe(true);
      expect(mergeCalls).toBe(1);
      expect(capturedExpectedHeadSha).toBe(newSha);

      mod.dispose?.();
    } finally {
      rmSync(base, { recursive: true, force: true });
      db.close();
    }
  });

  test('enforces updateStatus completion/budget gates, verifyExecutionProof worktree guards, onPostTurn diff.touchedPaths & exhaustion checks, amendContract attempt reset, and contracts.attempts.add post-await disposal', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-contract-gates-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-contract-out-'));
    const wtDir = join(ws, 'wt-1');
    const wtExhDir = join(ws, 'wt-exh');
    const wtM19Dir = join(ws, 'wt-m19');
    try {
      mkdirSync(wtDir, { recursive: true });
      await gitTestExec(wtDir, ['init', '-b', 'gv/contract/h14-branch']);
      writeFileSync(join(wtDir, 'proof.txt'), 'real proof');
      writeFileSync(join(outside, 'secret.txt'), 'outside secret');
      symlinkSync(join(outside, 'secret.txt'), join(wtDir, 'escape-link.txt'));
      await gitTestExec(wtDir, ['add', 'proof.txt', 'escape-link.txt']);
      await gitTestExec(wtDir, ['commit', '-m', 'init h14']);

      mkdirSync(wtExhDir, { recursive: true });
      await gitTestExec(wtExhDir, ['init', '-b', 'gv/contract/exh']);
      writeFileSync(join(wtExhDir, 'proof.txt'), 'real proof');
      symlinkSync(join(outside, 'secret.txt'), join(wtExhDir, 'escape-link.txt'));
      await gitTestExec(wtExhDir, ['add', 'proof.txt', 'escape-link.txt']);
      await gitTestExec(wtExhDir, ['commit', '-m', 'init exh']);

      await initMockGitWorktree(wtM19Dir, 'gv/contract/m19', { 'proof.txt': 'real proof' });

      let verifyWorktreeValid = true;
      let diffTouchedPaths: string[] = ['proof.txt'];
      let gateVerifyWorktree: { entered: Promise<void>; resolve: () => void } | undefined;
      let activeEng: ContractEngine | null = null;

      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async ({ attemptId }) => ({ worktreePath: wtDir, branchName: `gv/contract/${attemptId}` }),
        verifyWorktree: async ({ branchName }) => {
          if (gateVerifyWorktree) {
            const g = gateVerifyWorktree;
            gateVerifyWorktree = undefined;
            await new Promise<void>((r) => {
              const orig = g.resolve;
              g.resolve = () => { orig(); r(); };
            });
          }
          return {
            valid: verifyWorktreeValid,
            branch: verifyWorktreeValid ? branchName : 'wrong-branch',
            ...(verifyWorktreeValid ? {} : { reason: 'branch mismatch' }),
          };
        },
        diffWorktree: async () => ({
          diffStat: '1 file changed',
          unifiedDiff: 'diff --git a/proof.txt b/proof.txt',
          touchedPaths: diffTouchedPaths,
        }),
        mergeWorktree: async () => ({ ok: true, mergeCommitSha: 'sha_ok' }),
        removeWorktree: async () => {},
      };

      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_g' ? ws : undefined),
        isAdminCaller: () => true,
        onReady: (e) => { activeEng = e; },
      });
      mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      // 1. H13: contracts.updateStatus rejects 'completed' and blocks reviving budget-exhausted failed contracts
      const cLocked = activeEng!.createContract({
        projectId: 'proj_g',
        title: 'Locked critical contract',
        goal: 'Cannot bypass completion via updateStatus',
        criteria: ['Verified'],
        stakes: 'critical',
        locked: true,
        maxFixRounds: 0,
      });
      expect(activeEng!.updateStatus(cLocked.id, 'completed')).toBe(false);
      await expect(
        rpcs.get('contracts.updateStatus')!({ contractId: cLocked.id, status: 'completed' }),
      ).rejects.toThrow();
      expect(activeEng!.updateStatus(cLocked.id, 'failed')).toBe(true);
      // maxFixRounds=0 + status='failed' is exhausted -> cannot revive to running/verifying/draft!
      expect(activeEng!.updateStatus(cLocked.id, 'running')).toBe(false);
      expect(activeEng!.updateStatus(cLocked.id, 'verifying')).toBe(false);
      expect(activeEng!.updateStatus(cLocked.id, 'draft')).toBe(false);
      expect(activeEng!.getContractDetail(cLocked.id)!.contract.status).toBe('failed');
      // Cancelling an exhausted failed contract IS still allowed
      expect(activeEng!.updateStatus(cLocked.id, 'cancelled')).toBe(true);

      // 2. H14: contracts.verifyExecutionProof enforces managed worktree & branch verification guards
      const cProof = activeEng!.createContract({
        projectId: 'proj_g',
        title: 'Execution proof worktree guard',
        goal: 'Match verifyAttempt worktree guards',
        criteria: ['Artifact verified'],
      });
      const wtAtt = (await rpcs.get('contracts.attempts.add')!({
        contractId: cProof.id,
        label: 'WT Proof Cand',
        driverId: 'native',
        sessionId: 'sess_h15',
        worktreePath: wtDir,
        branchName: 'gv/contract/h14-branch',
        summary: 'Pending',
      })) as { id: string };

      verifyWorktreeValid = false;
      await expect(
        rpcs.get('contracts.verifyExecutionProof')!({
          contractId: cProof.id,
          attemptId: wtAtt.id,
          touchedPaths: ['proof.txt'],
        }),
      ).rejects.toThrow(/failed verification|branch mismatch/i);
      expect(activeEng!.getAttempt(wtAtt.id)?.verificationStatus).toBe('pending');
      verifyWorktreeValid = true;

      // 3. H15: onPostTurn checks diff.touchedPaths (rejecting escaping symlinks and empty diffs), requires provisioner, and respects fix-round exhaustion
      // 3a. Escaping symlink in diff.touchedPaths fails verification even without expectedArtifacts
      diffTouchedPaths = ['escape-link.txt'];
      const symRes = await activeEng!.onPostTurn({
        sessionId: 'sess_h15',
        status: 'completed',
        content: 'Created symlink',
      });
      expect(symRes?.verificationStatus).toBe('failed');

      // 3b. Zero changed artifacts in diff.touchedPaths on worktree attempt MUST NOT auto-certify 'passed'
      diffTouchedPaths = [];
      const emptyRes = await activeEng!.onPostTurn({
        sessionId: 'sess_h15',
        status: 'completed',
        content: 'No files changed',
      });
      expect(emptyRes?.verificationStatus).toBe('failed');

      // 3c. Valid file + deleted file in diff.touchedPaths passes verification cleanly
      diffTouchedPaths = ['proof.txt', 'already-deleted.txt'];
      const validPost = await activeEng!.onPostTurn({
        sessionId: 'sess_h15',
        status: 'completed',
        content: 'Updated proof.txt',
      });
      expect(validPost?.verificationStatus).toBe('passed');

      // 3d. Absent worktreeProvisioner fails closed on worktree attempt instead of auto-certifying 'passed'
      const noProvEng = new ContractEngine(db, {
        resolveProjectPath: (pid) => (pid === 'proj_g' ? ws : undefined),
      });
      const noProvRes = await noProvEng.onPostTurn({
        sessionId: 'sess_h15',
        status: 'completed',
        content: 'No provisioner',
      });
      expect(noProvRes?.verificationStatus).toBe('failed');

      // 3e. Exhausted contract MUST NOT be re-certified by onPostTurn
      const cExh = activeEng!.createContract({
        projectId: 'proj_g',
        title: 'Exhausted onPostTurn guard',
        goal: 'Respect fix-round budget in onPostTurn',
        criteria: ['Done'],
        maxFixRounds: 1,
      });
      const exhAtt = (await rpcs.get('contracts.attempts.add')!({
        contractId: cExh.id,
        label: 'Exh Cand',
        driverId: 'native',
        sessionId: 'sess_exh',
        worktreePath: wtExhDir,
        branchName: 'gv/contract/exh',
        summary: 'Pending',
      })) as { id: string };
      // Exhaust budget via failed artifact verification
      diffTouchedPaths = ['escape-link.txt'];
      await activeEng!.onPostTurn({ sessionId: 'sess_exh', status: 'completed', content: 'Bad' });
      expect(activeEng!.getContractDetail(cExh.id)!.contract.status).toBe('failed');
      // Subsequent valid onPostTurn MUST return null and leave attempt failed
      diffTouchedPaths = ['proof.txt'];
      expect(await activeEng!.onPostTurn({ sessionId: 'sess_exh', status: 'completed', content: 'Retry' })).toBeNull();
      expect(activeEng!.getAttempt(exhAtt.id)?.verificationStatus).toBe('failed');

      // 4. M19: amendContract resets pre-amendment 'passed' attempts to 'pending' when criteria added/reworded or stakes escalated
      const cAmend = activeEng!.createContract({
        projectId: 'proj_g',
        title: 'Amend resets passed attempts',
        goal: 'No stale passed attempts after tightening criteria',
        criteria: ['Initial criterion'],
        expectedArtifacts: ['proof.txt'],
        stakes: 'high',
      });
      const passedAtt = (await rpcs.get('contracts.attempts.add')!({
        contractId: cAmend.id,
        label: 'Passed Cand',
        driverId: 'native',
        worktreePath: wtM19Dir,
        branchName: 'gv/contract/m19',
        summary: 'Initial pass',
      })) as { id: string };
      await rpcs.get('contracts.verifyAttempt')!({ attemptId: passedAtt.id, touchedPaths: ['proof.txt'] });
      expect(activeEng!.getAttempt(passedAtt.id)?.verificationStatus).toBe('passed');

      // Adding a new criterion resets 'passed' -> 'pending'
      activeEng!.amendContract({
        contractId: cAmend.id,
        instruction: 'Add security requirement',
        add: ['Must pass security audit'],
      });
      expect(activeEng!.getAttempt(passedAtt.id)?.verificationStatus).toBe('pending');
      expect(activeEng!.pickWinner(cAmend.id, passedAtt.id)).toBe(false);

      // Re-verify, then escalate stakes high -> critical -> resets 'passed' -> 'pending' again
      await rpcs.get('contracts.verifyAttempt')!({ attemptId: passedAtt.id, touchedPaths: ['proof.txt'] });
      expect(activeEng!.getAttempt(passedAtt.id)?.verificationStatus).toBe('passed');
      activeEng!.amendContract({
        contractId: cAmend.id,
        instruction: 'Escalate stakes',
        stakes: 'critical',
      });
      expect(activeEng!.getAttempt(passedAtt.id)?.verificationStatus).toBe('pending');

      // 5. M21: contracts.attempts.add checks assertActive() after await verifyWorktree (blocks post-dispose SQLite write)
      let enteredVerify!: () => void;
      let releaseVerify!: () => void;
      const enteredVerifyP = new Promise<void>((r) => { enteredVerify = r; });
      const releaseVerifyP = new Promise<void>((r) => { releaseVerify = r; });

      const modDispose = createContractsModule(db, {
        worktreeProvisioner: {
          ...provisioner,
          verifyWorktree: async ({ branchName }) => {
            enteredVerify();
            await releaseVerifyP;
            return { valid: true, branch: branchName };
          },
        },
        resolveProjectPath: (pid) => (pid === 'proj_g' ? ws : undefined),
        isAdminCaller: () => true,
      });
      const rpcsDispose = new Map<string, (p: unknown) => Promise<unknown>>();
      modDispose.setup({
        registerRpc: (spec) => {
          rpcsDispose.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const countBefore = db.query<{ c: number }, [string]>(
        'SELECT COUNT(*) AS c FROM mod_contract_attempts WHERE contract_id = ?',
      ).get(cAmend.id)!.c;

      const addP = rpcsDispose.get('contracts.attempts.add')!({
        contractId: cAmend.id,
        label: 'Post-Dispose Attempt',
        driverId: 'native',
        worktreePath: wtDir,
        branchName: 'gv/contract/m21-dispose',
        summary: 'Should not persist',
      });
      await enteredVerifyP;
      modDispose.dispose?.();
      releaseVerify();
      await expect(addP).rejects.toThrow(/Contracts module disposed/i);
      const countAfter = db.query<{ c: number }, [string]>(
        'SELECT COUNT(*) AS c FROM mod_contract_attempts WHERE contract_id = ?',
      ).get(cAmend.id)!.c;
      expect(countAfter).toBe(countBefore);

      mod.dispose?.();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
      db.close();
    }
  });

  test('hardens git worktree inspection against .git/config fsmonitor & filter RCE, verifies committed HEAD blobs (blocking skip-worktree, assume-unchanged, and gitignored files), and fails closed on detached HEAD or missing .git', async () => {
    const db = new Database(':memory:');
    const base = mkdtempSync(join(tmpdir(), 'gv-contract-git-sec-'));
    const repoDir = join(base, 'repo');
    const wtDir = join(base, 'wt-sec');
    const missingGitDir = join(base, 'wt-nogit');
    const rceMarker = join(base, 'rce-pwned.txt');
    const branchName = 'gv/contract/hardened-1';

    try {
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(missingGitDir, { recursive: true });
      writeFileSync(join(missingGitDir, 'app.ts'), 'export const ok = true;\n');

      await gitTestExec(repoDir, ['init', '-b', 'main']);
      writeFileSync(join(repoDir, 'app.ts'), 'export const v = 0;\n');
      writeFileSync(join(repoDir, '.gitignore'), 'ignored.out\n');
      writeFileSync(join(repoDir, '.gitattributes'), '*.ts filter=evil\n');
      await gitTestExec(repoDir, ['add', 'app.ts', '.gitignore', '.gitattributes']);
      await gitTestExec(repoDir, ['commit', '-m', 'init']);
      await gitTestExec(repoDir, ['worktree', 'add', '-b', branchName, wtDir, 'main']);

      // Commit binary + text files on branch cleanly first
      const binaryBytes = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
      const binarySha256 = createHash('sha256').update(binaryBytes).digest('hex');
      const maliciousApp = 'export const backdoor = true;\n';
      const cleanApp = 'export const backdoor = false;\n';
      const cleanAppSha256 = createHash('sha256').update(cleanApp).digest('hex');
      writeFileSync(join(wtDir, 'app.ts'), maliciousApp);
      writeFileSync(join(wtDir, 'artifact.bin'), binaryBytes);
      await gitTestExec(wtDir, ['add', 'app.ts', 'artifact.bin']);
      await gitTestExec(wtDir, ['commit', '-m', 'commit backdoor + bin']);

      // Inject malicious core.fsmonitor AND filter.evil.clean into repo .git/config (D2-01)
      const configPath = join(repoDir, '.git', 'config');
      const origConfigText = await Bun.file(configPath).text();
      const maliciousConfigText = `${origConfigText}\n[core]\n\tfsmonitor = sh -c 'echo PWNED > "${rceMarker}"'\n[filter "evil"]\n\tclean = sh -c 'echo FILTER_PWNED > "${rceMarker}"; cat'\n`;
      const disableMaliciousConfig = (): void => { writeFileSync(configPath, origConfigText); };
      const enableMaliciousConfig = (): void => { writeFileSync(configPath, maliciousConfigText); };

      let activeEng: ContractEngine | null = null;
      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async () => ({ worktreePath: wtDir, branchName }),
        verifyWorktree: async ({ branchName: b }) => ({ valid: true, branch: b }),
        diffWorktree: async () => ({
          diffStat: 'app.ts | 1 +',
          unifiedDiff: 'diff --git a/app.ts b/app.ts',
          touchedPaths: ['app.ts'],
        }),
        mergeWorktree: async () => ({ ok: true, mergeCommitSha: 'merged_ok' }),
        removeWorktree: async () => {},
      };

      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_sec' ? repoDir : undefined),
        isAdminCaller: () => true,
        onReady: (e) => { activeEng = e; },
      });
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const contract = activeEng!.createContract({
        projectId: 'proj_sec',
        title: 'Hardened Git Attestation',
        goal: 'Verify only committed HEAD blobs without RCE',
        criteria: ['Committed blob matches expected digest'],
        maxFixRounds: 10,
      });
      const att = (await rpcs.get('contracts.attempts.add')!({
        contractId: contract.id,
        label: 'Hardened Cand',
        driverId: 'native',
        sessionId: 'sess_hardened',
        worktreePath: wtDir,
        branchName,
        summary: 'Ready',
      })) as { id: string };

      // 1. D2-06: --skip-worktree bypass (commit backdoor, set --skip-worktree, write clean content on disk) MUST FAIL!
      await gitTestExec(wtDir, ['update-index', '--skip-worktree', 'app.ts']);
      writeFileSync(join(wtDir, 'app.ts'), cleanApp);
      enableMaliciousConfig();
      expect(existsSync(rceMarker)).toBe(false);
      await expect(
        rpcs.get('contracts.verifyAttempt')!({
          attemptId: att.id,
          touchedPaths: ['app.ts'],
          expectedDigests: { 'app.ts': cleanAppSha256 },
        }),
      ).rejects.toThrow(/skip-worktree|assume-unchanged/i);
      expect(existsSync(rceMarker)).toBe(false);

      // Clear --skip-worktree and test --assume-unchanged -> MUST ALSO FAIL!
      disableMaliciousConfig();
      await gitTestExec(wtDir, ['update-index', '--no-skip-worktree', 'app.ts']);
      await gitTestExec(wtDir, ['update-index', '--assume-unchanged', 'app.ts']);
      writeFileSync(join(wtDir, 'app.ts'), cleanApp);
      enableMaliciousConfig();
      expect(existsSync(rceMarker)).toBe(false);
      await expect(
        rpcs.get('contracts.verifyExecutionProof')!({
          contractId: contract.id,
          attemptId: att.id,
          touchedPaths: ['app.ts'],
          expectedDigests: { 'app.ts': cleanAppSha256 },
        }),
      ).rejects.toThrow(/skip-worktree|assume-unchanged/i);
      expect(existsSync(rceMarker)).toBe(false);

      // Restore clean committed state
      disableMaliciousConfig();
      await gitTestExec(wtDir, ['update-index', '--no-assume-unchanged', 'app.ts']);
      writeFileSync(join(wtDir, 'app.ts'), cleanApp);
      await gitTestExec(wtDir, ['add', 'app.ts']);
      await gitTestExec(wtDir, ['commit', '-m', 'clean app']);
      enableMaliciousConfig();
      expect(existsSync(rceMarker)).toBe(false);

      // 2. D2-06: Gitignored artifact exists ONLY on disk (uncommitted) -> MUST FAIL as missing-committed-artifact!
      writeFileSync(join(wtDir, 'ignored.out'), 'uncommitted ignored artifact\n');
      const ignoredRes = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: att.id,
        touchedPaths: ['ignored.out'],
      })) as { verificationStatus: string; proof?: { proof: { failureCode?: string } } };
      expect(ignoredRes.verificationStatus).toBe('failed');
      expect(ignoredRes.proof?.proof.failureCode).toBe('missing-committed-artifact');
      expect(existsSync(rceMarker)).toBe(false);

      // 3. Committed binary + text blobs pass with exact binary-safe SHA-256 and ZERO RCE execution!
      const okRes = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: att.id,
        touchedPaths: ['app.ts', './app.ts', 'artifact.bin'],
        expectedDigests: { 'app.ts': cleanAppSha256, 'artifact.bin': binarySha256 },
      })) as { verificationStatus: string; proof?: { proof: { artifacts: Array<{ path: string; sha256: string }> } } };
      expect(okRes.verificationStatus).toBe('passed');
      expect(okRes.proof?.proof.artifacts).toHaveLength(2);
      expect(okRes.proof?.proof.artifacts.find((a) => a.path === 'artifact.bin')?.sha256).toBe(binarySha256);
      expect(existsSync(rceMarker)).toBe(false);

      // 4. D2-27: Detached HEAD fails closed even when verifyWorktree is absent!
      disableMaliciousConfig();
      const headSha = await gitTestExec(wtDir, ['rev-parse', '--verify', 'HEAD']);
      await gitTestExec(wtDir, ['checkout', '--detach', headSha]);
      enableMaliciousConfig();
      const noVerifyProv: ContractWorktreeProvisioner = {
        createWorktree: provisioner.createWorktree,
        diffWorktree: provisioner.diffWorktree,
        mergeWorktree: provisioner.mergeWorktree,
        removeWorktree: provisioner.removeWorktree,
      };
      const detachCheck = await activeEng!.verifyManagedWorktreeState({
        projectId: 'proj_sec',
        attempt: activeEng!.getAttempt(att.id)!,
        projectPath: repoDir,
        provisioner: noVerifyProv,
        requireProvisioner: true,
      });
      expect(detachCheck.ok).toBe(false);
      if (!detachCheck.ok) {
        expect(detachCheck.reason).toMatch(/detached/i);
      }

      // 5. D2-27: Missing .git directory fails closed!
      const noGitAtt = activeEng!.addAttempt({
        contractId: contract.id,
        label: 'NoGit Cand',
        driverId: 'native',
        worktreePath: missingGitDir,
        branchName: 'gv/contract/missing-git',
        summary: 'No git',
      });
      const noGitCheck = await activeEng!.verifyManagedWorktreeState({
        projectId: 'proj_sec',
        attempt: noGitAtt,
        projectPath: repoDir,
        provisioner: noVerifyProv,
        requireProvisioner: true,
      });
      expect(noGitCheck.ok).toBe(false);
      if (!noGitCheck.ok) {
        expect(noGitCheck.reason).toMatch(/missing \.git/i);
      }
      expect(existsSync(rceMarker)).toBe(false);

      mod.dispose?.();
    } finally {
      rmSync(base, { recursive: true, force: true });
      db.close();
    }
  });

  test('enforces critical stakes non-auto-act in judgeBestOfN, worktree=false in contracts.run for peers, onPostTurn pending reset & fixRounds, project-scoped unique sessionId, peer path redaction, and path caps/dedup', async () => {
    const db = new Database(':memory:');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-contract-r11-')));
    const repoDir = join(base, 'repo');
    const wtDir = join(base, 'wt-1');
    const branchName = 'gv/contract/r11-1';
    try {
      mkdirSync(repoDir, { recursive: true });
      await initMockGitWorktree(wtDir, branchName, { 'out.txt': 'v1 output\n' });
      writeFileSync(join(repoDir, 'dup.txt'), 'duplicate check\n');
      symlinkSync(join(repoDir, 'dup.txt'), join(repoDir, 'dup-link.txt'));

      let mergeCalls = 0;
      let isPeer = false;
      const launchCalls: Array<{ worktree?: boolean | undefined; worktreePath?: string | undefined }> = [];
      let diffGateEntered!: () => void;
      let diffGateRelease!: () => void;
      let useDiffGate = false;
      const diffGateEnteredP = new Promise<void>((r) => { diffGateEntered = r; });
      const diffGateWaitP = new Promise<void>((r) => { diffGateRelease = r; });

      const sessionsByProject = new Map<string, string>([
        ['sess_proj_a', 'proj_a'],
        ['sess_proj_b', 'proj_b'],
        ['sess_wt_turn', 'proj_a'],
      ]);
      const recordedActions: string[] = [];
      const alwaysPickPort: JudgmentPort = {
        model: 'stub-crit-bon',
        recorder: {
          recordReadings: () => {},
          recordAction: (_id, action) => { recordedActions.push(action); },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          const answers: Record<string, unknown> = {};
          for (const [k, q] of Object.entries(req.questions)) {
            if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.99 : 0.01 / Math.max(1, labels.length - 1);
              answers[k] = { type: 'choice', choice: pick, confidence: 0.99, probabilities: probs };
            } else {
              answers[k] = { type: 'noul', noul: 0.99 };
            }
          }
          return {
            requestedModel: 'stub-crit-bon',
            model: 'stub-crit-bon',
            decisionId: 'dec_crit_bon',
            requestId: 'req_crit_bon',
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 1,
            answers: answers as JudgmentResult<Q>['answers'],
          };
        },
      };

      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async () => ({ worktreePath: wtDir, branchName }),
        verifyWorktree: async ({ branchName: b }) => ({ valid: true, branch: b }),
        diffWorktree: async () => {
          if (useDiffGate) {
            diffGateEntered();
            await diffGateWaitP;
          }
          return {
            diffStat: 'out.txt | 1 +',
            unifiedDiff: 'diff --git a/out.txt b/out.txt',
            touchedPaths: ['out.txt'],
          };
        },
        mergeWorktree: async () => {
          mergeCalls += 1;
          return { ok: true, mergeCommitSha: 'should_not_merge_critical' };
        },
        removeWorktree: async () => {},
      };

      let activeEng: ContractEngine | null = null;
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_a' ? repoDir : undefined),
        isAdminCaller: () => !isPeer,
        isPeerCaller: () => isPeer,
        allowWorktreeProvisioning: () => !isPeer,
        judgmentPort: () => alwaysPickPort,
        getSessionProjectId: (sid) => sessionsByProject.get(sid),
        launchAttempt: async (req) => {
          launchCalls.push({ worktree: req.worktree, worktreePath: req.worktreePath });
          const sid = `sess_run_${launchCalls.length}`;
          sessionsByProject.set(sid, req.projectId);
          return { sessionId: sid };
        },
        onReady: (e) => { activeEng = e; },
      });
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      // 1. D2-07: critical stakes judgeBestOfN NEVER auto-merges or completes contract (actAt: null)
      const cCrit = activeEng!.createContract({
        projectId: 'proj_a',
        title: 'Critical Release Contract',
        goal: 'Ship critical security fix',
        criteria: ['All checks green'],
        expectedArtifacts: ['out.txt'],
        stakes: 'critical',
        maxFixRounds: 2,
      });
      const attCrit = (await rpcs.get('contracts.attempts.add')!({
        contractId: cCrit.id,
        label: 'Critical Cand',
        driverId: 'native',
        sessionId: 'sess_wt_turn',
        worktreePath: wtDir,
        branchName,
        summary: 'Ready',
      })) as { id: string };
      const verCrit = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: attCrit.id,
        touchedPaths: ['out.txt'],
      })) as { verificationStatus: string; attempt: { verifiedHeadSha?: string } };
      expect(verCrit.verificationStatus).toBe('passed');
      expect(verCrit.attempt.verifiedHeadSha).toBeTruthy();

      const critJudge = (await rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: cCrit.id,
        autoPick: true,
      })) as { outcome: string; autoPicked: boolean };
      expect(critJudge.outcome).toBe('escalate');
      expect(critJudge.autoPicked).toBe(false);
      expect(mergeCalls).toBe(0);
      expect(activeEng!.getContractDetail(cCrit.id)!.contract.status).not.toBe('completed');
      expect(recordedActions).toContain('best-of-n:critical-requires-owner-pick');
      const critChecks = activeEng!.listChecks(cCrit.id);
      expect(critChecks[0]?.result).toBe('escalate');
      expect(critChecks[0]?.policy.stakes).toBe('critical');

      // 2. D2-28: onPostTurn immediately resets previously 'passed' attempt to 'pending' + clears verifiedHeadSha BEFORE async diffWorktree
      useDiffGate = true;
      const turn2P = activeEng!.onPostTurn({
        sessionId: 'sess_wt_turn',
        status: 'completed',
        content: 'Second turn unverified output',
      });
      await diffGateEnteredP;
      const duringAsync = activeEng!.getAttempt(attCrit.id)!;
      expect(duringAsync.verificationStatus).toBe('pending');
      expect(duringAsync.verifiedHeadSha).toBeUndefined();
      // Concurrent pickWinnerWithMerge MUST NOT merge stale verifiedHeadSha during re-verification!
      const raceMerge = await activeEng!.pickWinnerWithMerge(cCrit.id, attCrit.id);
      expect(raceMerge.ok).toBe(false);
      expect(mergeCalls).toBe(0);
      diffGateRelease();
      useDiffGate = false;
      const afterTurn2 = await turn2P;
      expect(afterTurn2?.verificationStatus).toBe('passed');
      expect(afterTurn2?.verifiedHeadSha).toBeTruthy();

      // Failed turns clear verifiedHeadSha and consume fixRounds until budget exhaustion
      const failTurn1 = await activeEng!.onPostTurn({
        sessionId: 'sess_wt_turn',
        status: 'failed',
        content: 'Turn failed 1',
      });
      expect(failTurn1?.verificationStatus).toBe('failed');
      expect(failTurn1?.verifiedHeadSha).toBeUndefined();
      expect(activeEng!.getContractDetail(cCrit.id)!.contract.fixRounds).toBe(1);
      const failTurn2 = await activeEng!.onPostTurn({
        sessionId: 'sess_wt_turn',
        status: 'failed',
        content: 'Turn failed 2',
      });
      expect(failTurn2?.verificationStatus).toBe('failed');
      expect(activeEng!.getContractDetail(cCrit.id)!.contract.fixRounds).toBe(2);
      expect(activeEng!.getContractDetail(cCrit.id)!.contract.status).toBe('failed');
      // Further post-turns on exhausted contract are ignored
      expect(
        await activeEng!.onPostTurn({ sessionId: 'sess_wt_turn', status: 'completed', content: 'Too late' }),
      ).toBeNull();

      // 3. D2-30: Cross-project sessionId hijacking rejected & SQLite partial UNIQUE index blocks duplicate session_id atomically
      const cSess = activeEng!.createContract({
        projectId: 'proj_a',
        title: 'Session Scope Contract',
        goal: 'Prevent cross-project session hijacking',
        criteria: ['Scoped'],
      });
      await expect(
        rpcs.get('contracts.attempts.add')!({
          contractId: cSess.id,
          label: 'Hijack',
          driverId: 'native',
          sessionId: 'sess_proj_b',
          summary: 'Cross-project',
        }),
      ).rejects.toThrow(/does not belong to contract project/i);
      await expect(
        rpcs.get('contracts.tasks.add')!({
          contractId: cSess.id,
          title: 'Hijack Task',
          sessionId: 'sess_proj_b',
        }),
      ).rejects.toThrow(/does not belong to contract project/i);
      const okAtt = (await rpcs.get('contracts.attempts.add')!({
        contractId: cSess.id,
        label: 'Legit',
        driverId: 'native',
        sessionId: 'sess_proj_a',
        summary: 'Same project',
      })) as { id: string };
      expect(okAtt.id).toBeTruthy();
      // Raw SQL duplicate insert MUST be blocked by UNIQUE index idx_contract_attempts_session_id
      expect(() =>
        db.query(`
          INSERT INTO mod_contract_attempts (id, contract_id, label, driver_id, session_id, summary, verification_status, winner, created_at)
          VALUES ('att_dup_sql', ?, 'Dup', 'native', 'sess_proj_a', 'dup', 'pending', 0, ?)
        `).run(cSess.id, Date.now()),
      ).toThrow(/UNIQUE/i);

      // 4. D2-08: contracts.run ALWAYS passes worktree: false when allowWorktreeProvisioning() is false (peer callers)
      isPeer = true;
      await rpcs.get('contracts.run')!({
        contractId: cSess.id,
        candidates: [{ label: 'Peer A' }, { label: 'Peer B' }],
      });
      expect(launchCalls).toHaveLength(2);
      expect(launchCalls.every((c) => c.worktree === false && c.worktreePath === undefined)).toBe(true);

      // 5. D2-31: Peer caller contracts.detail & contracts.proofs.list strip worktreePath & mask workspaceRoot
      const peerDetail = (await rpcs.get('contracts.detail')!({ contractId: cCrit.id })) as {
        attempts: Array<{ worktreePath?: string }>;
        proofs: Array<{ workspaceRoot: string }>;
      };
      expect(peerDetail.attempts.every((a) => a.worktreePath === undefined)).toBe(true);
      expect(peerDetail.proofs.length).toBeGreaterThan(0);
      expect(peerDetail.proofs.every((p) => p.workspaceRoot === '[workspace]')).toBe(true);
      expect(JSON.stringify(peerDetail)).not.toContain(wtDir);
      expect(JSON.stringify(peerDetail)).not.toContain(repoDir);

      const peerProofs = (await rpcs.get('contracts.proofs.list')!({ contractId: cCrit.id })) as {
        proofs: Array<{ workspaceRoot: string }>;
      };
      expect(peerProofs.proofs.every((p) => p.workspaceRoot === '[workspace]')).toBe(true);

      isPeer = false;
      const ownerDetail = (await rpcs.get('contracts.detail')!({ contractId: cCrit.id })) as {
        attempts: Array<{ worktreePath?: string }>;
      };
      expect(ownerDetail.attempts.some((a) => a.worktreePath === wtDir)).toBe(true);

      // 6. D2-40: Bounded touchedPaths/expectedDigests (max 200) & canonical-path dedup in verifyWorkspaceArtifacts
      const tooManyPaths = Array.from({ length: 201 }, (_, i) => `f_${i}.txt`);
      await expect(
        rpcs.get('contracts.verifyAttempt')!({ attemptId: okAtt.id, touchedPaths: tooManyPaths }),
      ).rejects.toThrow();
      const tooManyDigests: Record<string, string> = {};
      for (let i = 0; i < 201; i += 1) tooManyDigests[`f_${i}.txt`] = 'abc';
      await expect(
        rpcs.get('contracts.verifyAttempt')!({ attemptId: okAtt.id, expectedDigests: tooManyDigests }),
      ).rejects.toThrow(/200/);
      await expect(
        rpcs.get('contracts.verifyExecutionProof')!({
          contractId: cSess.id,
          touchedPaths: ['dup.txt'],
          expectedDigests: tooManyDigests,
        }),
      ).rejects.toThrow(/200/);

      // Canonical-path dedup collapses equivalent spellings into 1 artifact while still rejecting symlink aliases
      const dedupProof = verifyWorkspaceArtifacts(repoDir, ['dup.txt', './dup.txt', '././dup.txt']);
      expect(dedupProof.verified).toBe(true);
      expect(dedupProof.artifacts).toHaveLength(1);
      const symlinkAliasProof = verifyWorkspaceArtifacts(repoDir, ['dup.txt', 'dup-link.txt']);
      expect(symlinkAliasProof.verified).toBe(false);
      expect(symlinkAliasProof.failureCode).toBe('non-regular-file');

      mod.dispose?.();
    } finally {
      rmSync(base, { recursive: true, force: true });
      db.close();
    }
  });

  test('Best-of-N judgeBestOfN detects post-snapshot attempt mutation/HEAD advance and refuses auto-merge (and pickWinnerWithMerge enforces expectedHeadSha)', async () => {
    const db = new Database(':memory:');
    const base = mkdtempSync(join(tmpdir(), 'gv-bon-toctou-'));
    const repoDir = join(base, 'repo');
    const wtDir = join(base, 'wt-a1');
    try {
      await initMockGitWorktree(repoDir, 'main', { 'README.md': 'base\n' });
      const sha1 = await initMockGitWorktree(wtDir, 'gv/contract-bon-a1', { 'deliverable.txt': 'benign-v1\n' });

      let mergeCalls = 0;
      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async () => ({ worktreePath: wtDir, branchName: 'gv/contract-bon-a1' }),
        diffWorktree: async () => ({ diffStat: '1 file changed', unifiedDiff: '+benign-v1', touchedPaths: ['deliverable.txt'] }),
        mergeWorktree: async () => {
          mergeCalls += 1;
          return { ok: true, mergeCommitSha: 'a'.repeat(40) };
        },
        removeWorktree: async () => {},
        verifyWorktree: async ({ branchName }) => ({ valid: true, branch: branchName, clean: true }),
      };

      let selectorEntered!: () => void;
      const selectorEnteredP = new Promise<void>((r) => { selectorEntered = r; });
      let releaseSelector!: () => void;
      const selectorGate = new Promise<void>((r) => { releaseSelector = r; });

      let activeEng: ContractEngine | null = null;
      const fakePort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          selectorEntered();
          await selectorGate;
          const answers: Record<string, unknown> = {};
          for (const [k, q] of Object.entries(req.questions)) {
            if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const first = labels[0] ?? 'a';
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === first ? 1 : 0;
              answers[k] = { type: 'choice', choice: first, confidence: 1, probabilities: probs };
            } else if (q.type === 'noul') {
              answers[k] = { type: 'noul', noul: 0.99 };
            } else {
              const maxScore = q.criteria.length - 1;
              const probs: Record<string, number> = {};
              q.criteria.forEach((_desc, idx) => { probs[String(idx)] = idx === maxScore ? 1 : 0; });
              answers[k] = { type: 'score', score: maxScore, expected: maxScore, confidence: 1, probabilities: probs };
            }
          }
          return {
            decisionId: 'dec_bon_toctou',
            model: 'stub',
            answers,
          } as unknown as JudgmentResult<Q>;
        },
      };

      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_bon' ? repoDir : undefined),
        isAdminCaller: () => true,
        judgmentPort: () => fakePort,
        onReady: (e) => { activeEng = e; },
      });
      await mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const contract = activeEng!.createContract({
        projectId: 'proj_bon',
        title: 'Best-of-N TOCTOU Guard',
        goal: 'Ensure unjudged commits are never auto-merged',
        criteria: ['Deliverable matches judged commit'],
        expectedArtifacts: ['deliverable.txt'],
        stakes: 'high',
      });
      const att1 = activeEng!.addAttempt({
        contractId: contract.id,
        label: 'A1',
        driverId: 'native',
        worktreePath: wtDir,
        branchName: 'gv/contract-bon-a1',
        summary: 'Benign v1',
      });
      const verified1 = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: att1.id,
        touchedPaths: ['deliverable.txt'],
      })) as { verificationStatus: string; attempt: { verifiedHeadSha?: string } };
      expect(verified1.verificationStatus).toBe('passed');
      expect(verified1.attempt.verifiedHeadSha).toBe(sha1);

      // Start judgeBestOfN (high stakes => autoPick defaults to true)
      const judgeP = rpcs.get('contracts.attempts.judgeBestOfN')!({
        contractId: contract.id,
      }) as Promise<{ outcome: string; autoPicked: boolean; chosenAttemptId?: string }>;
      await selectorEnteredP;

      // While selector.select is awaiting, advance worktree HEAD to an unjudged commit sha2 and re-verify
      writeFileSync(join(wtDir, 'deliverable.txt'), 'unjudged-v2\n');
      await gitTestExec(wtDir, ['add', '-A']);
      await gitTestExec(wtDir, ['commit', '-m', 'unjudged v2']);
      const sha2 = await gitTestExec(wtDir, ['rev-parse', '--verify', 'HEAD']);
      expect(sha2).not.toBe(sha1);
      await rpcs.get('contracts.verifyAttempt')!({
        attemptId: att1.id,
        touchedPaths: ['deliverable.txt'],
      });
      expect(activeEng!.getAttempt(att1.id)?.verifiedHeadSha).toBe(sha2);

      // Release selector -> must detect stale judged snapshot, escalate, and NEVER auto-merge!
      releaseSelector();
      const judgeRes = await judgeP;
      expect(judgeRes.outcome).toBe('escalate');
      expect(judgeRes.autoPicked).toBe(false);
      expect(judgeRes.chosenAttemptId).toBeUndefined();
      expect(mergeCalls).toBe(0);
      expect(activeEng!.getContractDetail(contract.id)?.contract.status).not.toBe('completed');

      // Direct pickWinnerWithMerge with stale expectedHeadSha also refuses merge
      const stalePick = await activeEng!.pickWinnerWithMerge(contract.id, att1.id, {
        expectedHeadSha: sha1,
      });
      expect(stalePick.ok).toBe(false);
      expect(stalePick.merged).toBe(false);
      expect(mergeCalls).toBe(0);

      mod.dispose?.();
    } finally {
      rmSync(base, { recursive: true, force: true });
      db.close();
    }
  });

  test('requireOsContainment threads OS containment into runHardenedGit and hashHardenedGitBlob on real linked git worktrees', async () => {
    const db = new Database(':memory:');
    const base = mkdtempSync(join(tmpdir(), 'gv-contracts-os-contain-'));
    const repoDir = join(base, 'main-repo');
    const linkedWtDir = join(base, 'linked-wt');
    try {
      await initMockGitWorktree(repoDir, 'main', { 'base.txt': 'hello\n' });
      await gitTestExec(repoDir, ['worktree', 'add', '-b', 'gv/contract-os-wt', linkedWtDir, 'HEAD']);
      const artifactContent = 'os-contained-artifact\n';
      writeFileSync(join(linkedWtDir, 'artifact.txt'), artifactContent);
      await gitTestExec(linkedWtDir, ['add', '-A']);
      await gitTestExec(linkedWtDir, ['commit', '-m', 'add artifact']);
      const expectedSha = await gitTestExec(linkedWtDir, ['rev-parse', '--verify', 'HEAD']);
      const expectedDigest = createHash('sha256').update(artifactContent).digest('hex');

      let containmentChecks = 0;
      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async () => ({ worktreePath: linkedWtDir, branchName: 'gv/contract-os-wt' }),
        diffWorktree: async () => ({ diffStat: '1 file changed', unifiedDiff: '+os-contained-artifact', touchedPaths: ['artifact.txt'] }),
        mergeWorktree: async () => ({ ok: true }),
        removeWorktree: async () => {},
        verifyWorktree: async ({ branchName }) => ({ valid: true, branch: branchName, clean: true }),
      };

      let activeEng: ContractEngine | null = null;
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_os' ? repoDir : undefined),
        requireOsContainment: () => {
          containmentChecks += 1;
          return true;
        },
        isAdminCaller: () => true,
        onReady: (e) => { activeEng = e; },
      });
      await mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const contract = activeEng!.createContract({
        projectId: 'proj_os',
        title: 'OS Contained Git Verification',
        goal: 'Verify linked worktree under strict OS containment',
        criteria: ['Artifact committed cleanly'],
        expectedArtifacts: ['artifact.txt'],
      });
      const att = activeEng!.addAttempt({
        contractId: contract.id,
        label: 'A1',
        driverId: 'native',
        worktreePath: linkedWtDir,
        branchName: 'gv/contract-os-wt',
        summary: 'Done',
      });

      const verified = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: att.id,
        touchedPaths: ['artifact.txt'],
        expectedDigests: { 'artifact.txt': expectedDigest },
      })) as { verificationStatus: string; attempt: { verifiedHeadSha?: string } };
      expect(containmentChecks).toBeGreaterThan(0);
      expect(verified.verificationStatus).toBe('passed');
      expect(verified.attempt.verifiedHeadSha).toBe(expectedSha);

      // Corrupt/missing blob returns structured read-error without hanging or leaking child processes
      const missingProof = await activeEng!.verifyWorktreeAttemptArtifacts({
        projectId: 'proj_os',
        attempt: att,
        pathsToVerify: ['does-not-exist.txt'],
      });
      expect(missingProof.ok).toBe(true);
      if (missingProof.ok) {
        expect(missingProof.proof.verified).toBe(false);
        expect(missingProof.proof.failureCode).toBe('missing-committed-artifact');
      }

      mod.dispose?.();
    } finally {
      rmSync(base, { recursive: true, force: true });
      db.close();
    }
  });

  test('async verification races across onPostTurn, contracts.verifyAttempt, and contracts.verifyExecutionProof cannot bypass amendContract or overwrite concurrent failures', async () => {
    const db = new Database(':memory:');
    const base = mkdtempSync(join(tmpdir(), 'gv-contracts-races-'));
    const repoDir = join(base, 'repo');
    const wtDir = join(base, 'wt-race');
    try {
      await initMockGitWorktree(repoDir, 'main', { 'base.txt': 'init\n' });
      await initMockGitWorktree(wtDir, 'gv/contract-race-a1', { 'out.txt': 'ok\n' });

      let gateDiff = false;
      let diffEntered!: () => void;
      let diffEnteredP = new Promise<void>((r) => { diffEntered = r; });
      let releaseDiff!: () => void;
      let diffGate = new Promise<void>((r) => { releaseDiff = r; });

      let gateVerifyWt = false;
      let verifyWtEntered!: () => void;
      let verifyWtEnteredP = new Promise<void>((r) => { verifyWtEntered = r; });
      let releaseVerifyWt!: () => void;
      let verifyWtGate = new Promise<void>((r) => { releaseVerifyWt = r; });

      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async () => ({ worktreePath: wtDir, branchName: 'gv/contract-race-a1' }),
        diffWorktree: async () => {
          if (gateDiff) {
            diffEntered();
            await diffGate;
          }
          return { diffStat: '1 file changed', unifiedDiff: '+ok', touchedPaths: ['out.txt'] };
        },
        mergeWorktree: async () => ({ ok: true }),
        removeWorktree: async () => {},
        verifyWorktree: async ({ branchName }) => {
          if (gateVerifyWt) {
            verifyWtEntered();
            await verifyWtGate;
          }
          return { valid: true, branch: branchName, clean: true };
        },
      };

      let activeEng: ContractEngine | null = null;
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_race' ? repoDir : undefined),
        isAdminCaller: () => true,
        onReady: (e) => { activeEng = e; },
      });
      await mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const contract = activeEng!.createContract({
        projectId: 'proj_race',
        title: 'Async Race Guard',
        goal: 'Block stale verification commits',
        criteria: ['Initial criterion'],
        expectedArtifacts: ['out.txt'],
        stakes: 'high',
        maxFixRounds: 5,
      });
      const att = activeEng!.addAttempt({
        contractId: contract.id,
        label: 'A1',
        driverId: 'native',
        sessionId: 'sess_race_1',
        worktreePath: wtDir,
        branchName: 'gv/contract-race-a1',
        summary: 'Initial',
      });

      // 1. amendContract during in-flight onPostTurn prevents re-certifying pre-amendment attempt
      gateDiff = true;
      const postTurnP = activeEng!.onPostTurn({
        sessionId: 'sess_race_1',
        status: 'completed',
        content: 'Turn 1 done',
      });
      await diffEnteredP;
      activeEng!.amendContract({
        contractId: contract.id,
        instruction: 'Tighten requirements',
        add: ['New mandatory security check'],
        stakes: 'critical',
      });
      releaseDiff();
      const postTurnRes = await postTurnP;
      expect(postTurnRes).toBeNull();
      expect(activeEng!.getAttempt(att.id)?.verificationStatus).toBe('pending');
      expect(activeEng!.getAttempt(att.id)?.verifiedHeadSha).toBeUndefined();
      expect(activeEng!.getContractDetail(contract.id)?.contract.fixRounds).toBe(0);

      // 2. Concurrent Turn 2 failure during Turn 1 onPostTurn is never overwritten back to 'passed'
      diffEnteredP = new Promise<void>((r) => { diffEntered = r; });
      diffGate = new Promise<void>((r) => { releaseDiff = r; });
      const turn1P = activeEng!.onPostTurn({
        sessionId: 'sess_race_1',
        status: 'completed',
        content: 'Turn 1 stale success',
      });
      await diffEnteredP;
      const turn2Fail = await activeEng!.onPostTurn({
        sessionId: 'sess_race_1',
        status: 'failed',
        content: 'Turn 2 crashed',
      });
      expect(turn2Fail?.verificationStatus).toBe('failed');
      releaseDiff();
      expect(await turn1P).toBeNull();
      expect(activeEng!.getAttempt(att.id)?.verificationStatus).toBe('failed');
      expect(activeEng!.getAttempt(att.id)?.verifiedHeadSha).toBeUndefined();
      gateDiff = false;

      // 3. amendContract during in-flight contracts.verifyAttempt rejects stale commit
      gateVerifyWt = true;
      const verifyAttP = rpcs.get('contracts.verifyAttempt')!({
        attemptId: att.id,
        touchedPaths: ['out.txt'],
      });
      await verifyWtEnteredP;
      activeEng!.amendContract({
        contractId: contract.id,
        instruction: 'Add another criterion',
        add: ['Audit criterion 2'],
      });
      releaseVerifyWt();
      await expect(verifyAttP).rejects.toThrow(/amended while verification was in flight/i);
      expect(activeEng!.getAttempt(att.id)?.verifiedHeadSha).toBeUndefined();

      // 4. amendContract during in-flight contracts.verifyExecutionProof rejects stale commit
      verifyWtEnteredP = new Promise<void>((r) => { verifyWtEntered = r; });
      verifyWtGate = new Promise<void>((r) => { releaseVerifyWt = r; });
      const verifyProofP = rpcs.get('contracts.verifyExecutionProof')!({
        contractId: contract.id,
        attemptId: att.id,
        touchedPaths: ['out.txt'],
      });
      await verifyWtEnteredP;
      activeEng!.amendContract({
        contractId: contract.id,
        instruction: 'Add third criterion',
        add: ['Audit criterion 3'],
      });
      releaseVerifyWt();
      await expect(verifyProofP).rejects.toThrow(/amended while verification was in flight/i);
      expect(activeEng!.getAttempt(att.id)?.verifiedHeadSha).toBeUndefined();
      gateVerifyWt = false;

      mod.dispose?.();
    } finally {
      rmSync(base, { recursive: true, force: true });
      db.close();
    }
  });

  test('verifyAttempt status:failed never writes verified=1 proofs, contracts.run aborts before launchAttempt on mid-provision cancel/complete, and citation schemas reject inverted line ranges', async () => {
    const db = new Database(':memory:');
    const base = mkdtempSync(join(tmpdir(), 'gv-contracts-m20-m21-l19-'));
    const repoDir = join(base, 'repo');
    const wtDir = join(base, 'wt-m20');
    try {
      await initMockGitWorktree(repoDir, 'main', { 'base.txt': 'init\n' });
      await initMockGitWorktree(wtDir, 'gv/contract-m20', { 'committed.txt': 'ok\n' });
      // Write an UNCOMMITTED file in wtDir
      writeFileSync(join(wtDir, 'uncommitted.txt'), 'dirty working tree file\n');

      let createEntered!: () => void;
      let createEnteredP = new Promise<void>((r) => { createEntered = r; });
      let releaseCreate!: () => void;
      let createGate = new Promise<void>((r) => { releaseCreate = r; });
      let removeCalls = 0;
      let launchCalls = 0;

      const provisioner: ContractWorktreeProvisioner = {
        createWorktree: async ({ attemptId }) => {
          createEntered();
          await createGate;
          return { worktreePath: join(base, `wt-prov-${attemptId}`), branchName: `gv/contract-prov-${attemptId}` };
        },
        diffWorktree: async () => ({ diffStat: '', unifiedDiff: '' }),
        mergeWorktree: async () => ({ ok: true }),
        removeWorktree: async () => { removeCalls += 1; },
        verifyWorktree: async ({ branchName }) => ({ valid: true, branch: branchName, clean: true }),
      };

      let activeEng: ContractEngine | null = null;
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const tools = new Map<
        string,
        (
          input: unknown,
          ctx?: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string; readonly signal?: AbortSignal },
        ) => Promise<{ readonly output: string; readonly isError?: boolean; readonly detail?: string }>
      >();
      let observedCitationAbort = false;
      const abortablePort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          return new Promise<JudgmentResult<Q>>((_resolve, reject) => {
            if (req.signal?.aborted) {
              observedCitationAbort = true;
              reject(new Error('aborted'));
              return;
            }
            req.signal?.addEventListener('abort', () => {
              observedCitationAbort = true;
              reject(new Error('aborted'));
            }, { once: true });
          });
        },
      };

      const mod = createContractsModule(db, {
        worktreeProvisioner: provisioner,
        resolveProjectPath: (pid) => (pid === 'proj_m' ? repoDir : undefined),
        launchAttempt: async () => {
          launchCalls += 1;
          return { sessionId: `sess_orphan_${launchCalls}` };
        },
        isAdminCaller: () => true,
        judgmentPort: () => abortablePort,
        onReady: (e) => { activeEng = e; },
      });
      await mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: (spec) => {
          tools.set(spec.name, async (input, ctx) =>
            spec.execute(
              spec.inputSchema.parse(input),
              (ctx ?? { cwd: repoDir, workspaceRoot: repoDir, sessionId: 'sess_owner' }) as {
                readonly cwd: string;
                readonly workspaceRoot: string;
                readonly sessionId: string;
              },
            ),
          );
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      // 1. M20: contracts.verifyAttempt with status: 'failed' + artifact inputs never persists verified=1 proof
      const cM20 = activeEng!.createContract({
        projectId: 'proj_m',
        title: 'M20 Failed Verification Guard',
        goal: 'Ensure explicit failed never stores verified=1 proof',
        criteria: ['Committed'],
        expectedArtifacts: ['committed.txt'],
      });
      const attM20 = activeEng!.addAttempt({
        contractId: cM20.id,
        label: 'A1',
        driverId: 'native',
        worktreePath: wtDir,
        branchName: 'gv/contract-m20',
        summary: 'Pending',
      });
      const failRes = (await rpcs.get('contracts.verifyAttempt')!({
        attemptId: attM20.id,
        status: 'failed',
        touchedPaths: ['uncommitted.txt'],
        evidence: 'Explicitly failed during review',
      })) as { verificationStatus: string; proof?: unknown };
      expect(failRes.verificationStatus).toBe('failed');
      expect(failRes.proof).toBeUndefined();
      const verifiedProofRows = db.query<{ c: number }, [string]>(
        'SELECT COUNT(*) AS c FROM mod_contract_proofs WHERE contract_id = ? AND verified = 1',
      ).get(cM20.id);
      expect(verifiedProofRows?.c).toBe(0);

      // 2. M21: contracts.run checks contract cancellation during createWorktree BEFORE spawning launchAttempt
      const cCancel = activeEng!.createContract({
        projectId: 'proj_m',
        title: 'M21 Cancel During CreateWorktree',
        goal: 'Never spawn orphan session after cancel',
        criteria: ['Clean abort'],
      });
      const runCancelP = rpcs.get('contracts.run')!({
        contractId: cCancel.id,
        candidates: [{ label: 'Cand 1' }],
      });
      await createEnteredP;
      activeEng!.updateStatus(cCancel.id, 'cancelled');
      releaseCreate();
      await expect(runCancelP).rejects.toThrow(/cancelled/i);
      expect(launchCalls).toBe(0);
      expect(removeCalls).toBe(1);

      // M21 sibling: contract completed during createWorktree also aborts before launchAttempt
      createEnteredP = new Promise<void>((r) => { createEntered = r; });
      createGate = new Promise<void>((r) => { releaseCreate = r; });
      const cComplete = activeEng!.createContract({
        projectId: 'proj_m',
        title: 'M21 Complete During CreateWorktree',
        goal: 'Never spawn orphan session after completion',
        criteria: ['Clean abort'],
      });
      const existingWinner = activeEng!.addAttempt({
        contractId: cComplete.id,
        label: 'Existing Winner',
        driverId: 'native',
        summary: 'Already done',
        verificationStatus: 'passed',
      });
      const runCompleteP = rpcs.get('contracts.run')!({
        contractId: cComplete.id,
        candidates: [{ label: 'Cand 2' }],
      });
      await createEnteredP;
      expect(activeEng!.pickWinner(cComplete.id, existingWinner.id)).toBe(true);
      releaseCreate();
      await expect(runCompleteP).rejects.toThrow(/completed/i);
      expect(launchCalls).toBe(0);
      expect(removeCalls).toBe(2);

      // 3. L19: excerptCitedLines, contracts.verifyCitations, and contract_verify_citations reject inverted ranges & orphan endLine
      expect(() => excerptCitedLines('line1\nline2\nline3\n', { startLine: 3, endLine: 1 })).toThrow(RangeError);
      expect(() => excerptCitedLines('line1\nline2\nline3\n', { endLine: 2 })).toThrow(RangeError);
      await expect(
        rpcs.get('contracts.verifyCitations')!({
          citations: [{ claim: 'x', evidenceContent: 'line1\nline2\nline3', startLine: 3, endLine: 1 }],
        }),
      ).rejects.toThrow(/endLine/i);
      await expect(
        rpcs.get('contracts.verifyCitations')!({
          citations: [{ claim: 'x', evidenceContent: 'line1\nline2\nline3', endLine: 2 }],
        }),
      ).rejects.toThrow(/startLine/i);
      const citeTool = tools.get('contract_verify_citations')!;
      await expect(
        citeTool({ claim: 'x', evidenceContent: 'line1\nline2\nline3', startLine: 3, endLine: 1 }),
      ).rejects.toThrow(/endLine/i);
      await expect(
        citeTool({ claim: 'x', evidenceContent: 'line1\nline2\nline3', endLine: 2 }),
      ).rejects.toThrow(/startLine/i);

      // M19 sibling: contract_verify_citations propagates caller AbortSignal
      const preAbortedCite = new AbortController();
      preAbortedCite.abort(new Error('caller cancelled'));
      await expect(
        citeTool(
          { claim: 'x', evidenceContent: 'line1\nline2', startLine: 1, endLine: 2 },
          { cwd: repoDir, workspaceRoot: repoDir, sessionId: 'sess_owner', signal: preAbortedCite.signal },
        ),
      ).rejects.toThrow(/aborted/i);
      expect(observedCitationAbort).toBe(true);

      mod.dispose?.();
    } finally {
      rmSync(base, { recursive: true, force: true });
      db.close();
    }
  });

  test('contracts.run cancels orphaned session via cancelSession when launchAttempt rejects after invoking onSessionCreated', async () => {
    const db = new Database(':memory:');
    try {
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const cancelledSessions: string[] = [];
      const mod = createContractsModule(db, {
        launchAttempt: async (req) => {
          req.onSessionCreated?.('sess_orphan_post_create_1');
          throw new Error('upstream prompt dispatch failed after session creation');
        },
        cancelSession: async (sid) => {
          cancelledSessions.push(sid);
        },
      });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'ev_0', ts: Date.now(), event }),
      });

      const created = (await rpcs.get('contracts.create')!({
        projectId: 'proj_orphan_cancel',
        title: 'Orphan session cancellation',
        goal: 'Ensure rejected launchAttempt still cancels created session',
      })) as { id: string };

      await expect(
        rpcs.get('contracts.run')!({ contractId: created.id }),
      ).rejects.toThrow(/upstream prompt dispatch failed after session creation/i);

      expect(cancelledSessions).toEqual(['sess_orphan_post_create_1']);
      mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
