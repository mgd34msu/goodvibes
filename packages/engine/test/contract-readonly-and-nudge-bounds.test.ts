import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { choiceAnswer, noulAnswer } from '@goodvibes/judgment/testing';
import { contractConfigDefaults } from '../platform/src/platform/config/schema-domain-contract.js';
import {
  CONTRACT_CONFIG_DEFAULTS,
  CURRENT_CONTRACT_SCHEMA_VERSION,
  buildUnitBrief,
  describeStall,
  detectStall,
  phaseCapacity,
  standingOf,
  type Contract,
  type ContractGroup,
  type ContractUnit,
  type NativeContractSource,
  type UnitCheck,
} from '../platform/src/platform/contract/index.js';
import { findZombieCause } from '../platform/src/platform/contract/resume.js';
import { deserializeContract, serializeContract } from '../platform/src/platform/contract/store-serialization.js';
import {
  assertDurableCheckpoint,
  DurableContractAdmissionError,
  durablePayloadRevision,
  freezeDurableRequest,
  parseDurableAdmission,
} from '../platform/src/platform/contract/durable-admission.js';
import { groupTakesSharedTree } from '../platform/src/platform/contract/workstreams.js';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { registerWorkGatewayMethods, type WorkItemView } from '../platform/src/platform/control-plane/routes/work.js';
import { productWorktreePath } from '../platform/src/platform/git/product-worktree-marker.js';
import { emptyWorkItemUsage } from '../platform/src/platform/orchestration/types.js';
import type { ShellPathService } from '../platform/src/platform/runtime/shell-paths.js';
import { startDelegatedAgentWork } from '../platform/src/platform/tools/agent/manager-delegated-work.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/record.js';
import { connectedHostOperatorTokenPath } from '../terminal-shell/src/agent-turn/connected-host-auth.js';
import { createDaemonWorkDelegation } from '../terminal-shell/src/agent-turn/daemon-work-delegation.js';
import { makeHarness, makeRepo, oneUnitPlan, startContract, type Harness } from './contract/runner-support.js';
import { plannerOutput, shapeOf, type DraftPlan } from './contract/plan-support.js';

const harnesses: Harness[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function reviewPlan(): DraftPlan {
  return {
    goal: 'Review the repository without modifying files',
    criteria: [
      { id: 'c1', text: 'Inspect README and dirty notes', quote: 'Review the repository' },
    ],
    groups: [
      {
        id: 'g1', title: 'Review', goal: 'Inspect repo files', kind: 'work', dependsOn: [], criteria: [],
        units: [
          {
            id: 'u1', title: 'Review README', goal: 'Review README.md', role: 'research', brief: 'Inspect README.md.',
            dependsOn: [], files: ['README.md', '.gitignore'], attempts: undefined,
            criteria: [{ id: 'u1.c1', text: 'README findings reported', serves: ['c1'] }],
          },
          {
            id: 'u2', title: 'Review notes', goal: 'Review dirty-notes.txt', role: 'research', brief: 'Inspect dirty-notes.txt.',
            dependsOn: [], files: ['dirty-notes.txt'], attempts: undefined,
            criteria: [{ id: 'u2.c1', text: 'dirty-notes findings reported', serves: ['c1'] }],
          },
        ],
      },
      {
        id: 'g2', title: 'Synthesis', goal: 'Combine review findings', kind: 'integration', dependsOn: ['g1'], criteria: [],
        units: [
          {
            id: 'u3', title: 'Synthesize review', goal: 'Deliver consolidated review', role: 'integration', brief: 'Combine findings.',
            dependsOn: [], files: [], attempts: undefined,
            criteria: [{ id: 'u3.c1', text: 'Consolidated review delivered', serves: ['c1'] }],
          },
        ],
      },
    ],
  };
}

function makeCheck(
  id: string,
  result: 'nudge' | 'stall',
  overrides: Partial<UnitCheck> = {},
): UnitCheck {
  return {
    id,
    at: 1,
    trigger: 'completion',
    goal: { probabilityUnmet: 0.6, verdict: 'unmet', outcome: 'confirm' },
    quality: {},
    result,
    problems: ['unmet'],
    qualityProblems: [],
    decisionIds: [],
    ...overrides,
  };
}

describe('read-only contract execution and workstream parallelism', () => {
  test('auto read-only contract runs directly in shared live checkout with parallel capacity and no worktree, while explicit worktree stays isolated', async () => {
    const repo = makeRepo();
    tempDirs.push(repo);
    writeFileSync(join(repo, 'README.md'), '# demo\nUNCOMMITTED_DIRTY_EDIT\n');
    writeFileSync(join(repo, 'dirty-notes.txt'), 'UNTRACKED_DIRTY_NOTE\n');

    const observedAuto: { cwd: string; readme: string; hasUntracked: boolean }[] = [];
    const autoHarness = makeHarness({
      root: repo,
      plan: reviewPlan(),
      contract: { isolation: 'auto', maxParallelUnits: 8 },
      port: ({ name, question }) => {
        if (name === 'forbids_writing' || name === 'project_review') return noulAnswer(0.97);
        if (name === 'role') return choiceAnswer(question, 'research', 0.95);
        return undefined;
      },
      scripts: {
        u1: (record) => {
          const cwd = record.workingDirectory ?? repo;
          observedAuto.push({
            cwd,
            readme: readFileSync(join(cwd, 'README.md'), 'utf8'),
            hasUntracked: existsSync(join(cwd, 'dirty-notes.txt')),
          });
          return [{ text: 'Reviewed README.md with UNCOMMITTED_DIRTY_EDIT.' }];
        },
        u2: (record) => {
          const cwd = record.workingDirectory ?? repo;
          observedAuto.push({
            cwd,
            readme: readFileSync(join(cwd, 'README.md'), 'utf8'),
            hasUntracked: existsSync(join(cwd, 'dirty-notes.txt')),
          });
          return [{ text: 'Reviewed dirty-notes.txt with UNTRACKED_DIRTY_NOTE.' }];
        },
        u3: () => [{ text: 'Consolidated review of README.md and dirty-notes.txt.' }],
      },
    });
    harnesses.push(autoHarness);

    const startedAuto = await startContract(autoHarness, {
      ask: 'Review the repository without changing any files.',
      isolation: 'auto',
    });
    await startedAuto.settled;
    const endedAuto = autoHarness.runner.get(startedAuto.contract.id)!;
    expect(endedAuto.status).toBe('passed');
    expect(endedAuto.isolation).toBe('shared');
    expect(endedAuto.worktreePath).toBeUndefined();
    expect(endedAuto.branch).toBeUndefined();
    expect(endedAuto.baseBranch).toBeUndefined();
    expect(endedAuto.inputSnapshot).toBeUndefined();
    expect(existsSync(join(repo, '.goodvibes', 'worktrees'))).toBe(false);
    expect(observedAuto).toHaveLength(2);
    for (const entry of observedAuto) {
      expect(entry.cwd).toBe(repo);
      expect(entry.readme).toContain('UNCOMMITTED_DIRTY_EDIT');
      expect(entry.hasUntracked).toBe(true);
    }

    // Read-only shared contracts keep parallel phaseCapacity and skip the shared-tree writer lock.
    const readOnlyShape = shapeOf(['forbids_writing', 'project_review']);
    const writableShape = shapeOf([]);
    const dummyGroup = { id: 'g1', kind: 'work' } as ContractGroup;
    const readOnlyContract = { isolation: 'shared', sessionMode: undefined, shape: readOnlyShape } as Contract;
    const writableSharedContract = { isolation: 'shared', sessionMode: undefined, shape: writableShape } as Contract;
    expect(phaseCapacity(readOnlyContract, { maxParallelUnits: 8 })).toBe(8);
    expect(groupTakesSharedTree(readOnlyContract, dummyGroup)).toBe(false);
    expect(phaseCapacity(writableSharedContract, { maxParallelUnits: 8 })).toBe(1);
    expect(groupTakesSharedTree(writableSharedContract, dummyGroup)).toBe(true);

    // Explicit isolation: 'worktree' stays isolated even when forbids_writing is yes at act,
    // and its unit brief explains the synthetic dirty-snapshot HEAD.
    let explicitBrief = '';
    const explicitHarness = makeHarness({
      root: repo,
      plan: reviewPlan(),
      contract: { isolation: 'auto', maxParallelUnits: 8 },
      port: ({ name, question }) => {
        if (name === 'forbids_writing' || name === 'project_review') return noulAnswer(0.97);
        if (name === 'role') return choiceAnswer(question, 'research', 0.95);
        return undefined;
      },
      scripts: {
        u1: (record) => {
          explicitBrief = record.task;
          return [{ text: 'Reviewed README in worktree.' }];
        },
        u2: () => [{ text: 'Reviewed dirty-notes in worktree.' }],
        u3: () => [{ text: 'Consolidated worktree review.' }],
      },
    });
    harnesses.push(explicitHarness);

    const startedExplicit = await startContract(explicitHarness, {
      ask: 'Review the repository without changing any files.',
      isolation: 'worktree',
    });
    await startedExplicit.settled;
    const endedExplicit = explicitHarness.runner.get(startedExplicit.contract.id)!;
    expect(endedExplicit.status).toBe('passed');
    expect(endedExplicit.isolation).toBe('worktree');
    expect(endedExplicit.inputSnapshot?.dirty).toBe(true);
    const ownerHead = endedExplicit.inputSnapshot!.ownerHead;
    expect(explicitBrief).toContain(`git diff ${ownerHead}..HEAD`);
    const syntheticBrief = buildUnitBrief(
      endedExplicit,
      endedExplicit.groups[0]!,
      endedExplicit.units[0]!,
    );
    expect(syntheticBrief).toContain(`git diff ${ownerHead}..HEAD`);
  });

  test('assertDurableCheckpoint permits read-only shared downgrade for auto/unspecified isolation but refuses it for explicit worktree', () => {
    const projectRoot = '/tmp/durable-readonly-check';
    const contractId = 'ctr-12345678';
    const baseKey = { workId: 'work-1', criteriaId: 'crit-1', criteriaRevision: '1', attemptId: 'att-1' };
    const baseBinding = {
      sourceId: 'src-1', inputRevision: '1', actionId: 'act-1', actionRevision: '1',
      authorityId: 'auth-1', authorityRevision: '1', scopeId: 'scope-1', scopeRevision: '1',
    };
    const makeAdmission = (isolation: 'auto' | 'worktree' | undefined) => {
      const request = freezeDurableRequest({
        key: baseKey,
        binding: baseBinding,
        input: {
          ask: 'Review the repo, do not edit any files.',
          sessionId: 'sess-1',
          origin: 'cli',
          projectRoot,
          ...(isolation === undefined ? {} : { isolation }),
        },
      });
      return parseDurableAdmission({
        ...request,
        schemaVersion: 2,
        execution: {
          isolation: 'worktree',
          branch: `contract/${contractId.slice(4)}`,
          worktreePath: productWorktreePath(projectRoot, 'contract', contractId.slice(4)),
          baseBranch: 'main',
        },
        contractId,
        ownerAgentId: 'owner-1',
        payloadRevision: durablePayloadRevision(request),
      });
    };

    const makeContract = (admission: ReturnType<typeof makeAdmission>, shape = shapeOf(['forbids_writing'])): Contract => ({
      id: contractId,
      schemaVersion: 6,
      sessionId: 'sess-1',
      origin: 'cli',
      ask: admission.input.ask,
      ownerAgentId: 'owner-1',
      projectRoot,
      durableAdmission: admission,
      durableLaunchState: 'launch-claimed',
      isolation: 'shared',
      shape,
      goal: 'Review',
      criteria: [],
      groups: [],
      units: [],
      status: 'planning',
      checks: [],
      fixRounds: 0,
      escalations: [],
      decisions: [],
      usage: emptyWorkItemUsage(),
      judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
      plannerAgentIds: [],
      createdAt: 1,
    });

    // Allowed when admitted with isolation: 'auto' or undefined and forbids_writing is yes at act.
    const autoAdmission = makeAdmission('auto');
    expect(() => assertDurableCheckpoint(makeContract(autoAdmission), autoAdmission)).not.toThrow();
    const defaultAdmission = makeAdmission(undefined);
    expect(() => assertDurableCheckpoint(makeContract(defaultAdmission), defaultAdmission)).not.toThrow();

    // Refused when admitted with explicit isolation: 'worktree'.
    const explicitAdmission = makeAdmission('worktree');
    expect(() => assertDurableCheckpoint(makeContract(explicitAdmission), explicitAdmission)).toThrow(DurableContractAdmissionError);

    // Refused when forbids_writing is not yes at act.
    expect(() => assertDurableCheckpoint(makeContract(autoAdmission, shapeOf([])), autoAdmission)).toThrow(DurableContractAdmissionError);
  });

  test('non-durable requestedIsolation survives checkpoint serialization and prevents read-only downgrade after restart, and queued resumeFrom is not a zombie', async () => {
    const repo = makeRepo();
    tempDirs.push(repo);
    writeFileSync(join(repo, 'README.md'), '# demo\nUNCOMMITTED_DIRTY_EDIT\n');

    // D-P1: explicit isolation: 'worktree' on a non-durable contract persists requestedIsolation across serialize/deserialize.
    const baseContract: Contract = {
      id: 'ctr-d101cafe',
      schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION,
      sessionId: 'sess-restart',
      origin: 'cli',
      ask: 'Review the repository without changing any files.',
      ownerAgentId: 'owner-d1p1',
      projectRoot: repo,
      isolation: 'worktree',
      requestedIsolation: 'worktree',
      branch: 'contract/d101cafe',
      worktreePath: productWorktreePath(repo, 'contract', 'd101cafe'),
      baseBranch: 'main',
      goal: '',
      criteria: [],
      groups: [],
      units: [],
      status: 'queued',
      resumeFrom: 'queued',
      checks: [],
      fixRounds: 0,
      escalations: [],
      decisions: [],
      usage: emptyWorkItemUsage(),
      judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
      plannerAgentIds: [],
      createdAt: 1,
    };

    const json = serializeContract(baseContract, 10);
    expect(json).not.toBeNull();
    const restored = deserializeContract(json!);
    expect(restored).not.toBeNull();
    expect(restored!.requestedIsolation).toBe('worktree');

    // D-P2: worktree contract queued with resumeFrom: 'queued' and no inputSnapshot is NOT flagged as a zombie,
    // whereas resumeFrom: 'running' without an inputSnapshot IS flagged.
    expect(findZombieCause(restored!)).toBeNull();
    expect(findZombieCause({ ...restored!, resumeFrom: 'running' })).toContain('no recorded input receipt');

    // Restarting from that checkpoint under contract.isolation = 'auto' with forbids_writing = yes at act
    // must keep isolation: 'worktree' because requestedIsolation: 'worktree' survived serialization.
    const restartHarness = makeHarness({
      root: repo,
      plan: reviewPlan(),
      contract: { isolation: 'auto', maxParallelUnits: 8 },
      port: ({ name, question }) => {
        if (name === 'forbids_writing' || name === 'project_review') return noulAnswer(0.97);
        if (name === 'role') return choiceAnswer(question, 'research', 0.95);
        return undefined;
      },
      scripts: {
        u1: () => [{ text: 'Reviewed README in worktree after restart.' }],
        u2: () => [{ text: 'Reviewed dirty-notes in worktree after restart.' }],
        u3: () => [{ text: 'Consolidated worktree review after restart.' }],
      },
    });
    harnesses.push(restartHarness);

    expect(restartHarness.runner.importContract(json!, true)).toBe(true);
    const report = await restartHarness.runner.resumeAll();
    expect(report.resumed.map((entry) => entry.contractId)).toContain(baseContract.id);
    await restartHarness.runner.join(baseContract.id);
    const ended = restartHarness.runner.get(baseContract.id)!;
    expect(ended.status).toBe('passed');
    expect(ended.requestedIsolation).toBe('worktree');
    expect(ended.isolation).toBe('worktree');
    expect(ended.inputSnapshot).toBeDefined();
  });
});

describe('oscillation-resistant detectStall and finite nudge/budget bounds', () => {
  test('detectStall catches oscillating qualityProblems and criteria while still resetting after a prior stall', () => {
    const unitForQuality = (qualities: readonly number[]): Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> => ({
      criteria: [{
        id: 'u1.c1', text: 'Deliver report', origin: 'stated', serves: [], disposition: 'judged', status: 'unmet',
        readings: qualities.map((_, idx) => ({
          checkId: `u1.k${idx + 1}`, at: idx + 1, probabilityUnmet: 0.6, verdict: 'unmet', outcome: 'confirm', decisionId: `d${idx}`,
        })),
      }],
      checks: qualities.map((count, idx) => makeCheck(`u1.k${idx + 1}`, 'nudge', {
        qualityProblems: count > 0 ? ['unsupported_claims'] : [],
      })),
      nudges: [],
    });

    // k1(1) -> k2(0, new best!) -> k3(1, run=1) -> k4(0, already seen -> run=2) -> k5(1, run=3 -> STALL!)
    const history4 = unitForQuality([1, 0, 1, 0]);
    const k5Check = makeCheck('u1.k5', 'nudge', { qualityProblems: ['unsupported_claims'] });
    const k5Unit = {
      ...history4,
      criteria: [{
        ...history4.criteria[0]!,
        readings: [...history4.criteria[0]!.readings, { checkId: 'u1.k5', at: 5, probabilityUnmet: 0.6, verdict: 'unmet' as const, outcome: 'confirm' as const, decisionId: 'd4' }],
      }],
    };
    expect(detectStall(history4, standingOf(k5Unit, k5Check), [], { stallLimit: 3, maxNudgesPerUnit: 0 }))
      .toEqual({ kind: 'no-progress', checks: 3 });

    // Flickering met/unshown criteria: {c1} -> {} -> {c1} -> {} (run=3 -> STALL)
    const flickerVerdicts: readonly ('met' | 'unshown')[] = ['met', 'unshown', 'met'];
    const flickerHistory: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      criteria: [{
        id: 'u1.c1', text: 'Deliver report', origin: 'stated', serves: [], disposition: 'judged', status: 'unshown',
        readings: flickerVerdicts.map((verdict, idx) => ({
          checkId: `u1.k${idx + 1}`, at: idx + 1, probabilityUnmet: verdict === 'met' ? 0.05 : 0.5, verdict, outcome: 'act', decisionId: `f${idx}`,
        })),
      }],
      checks: flickerVerdicts.map((_, idx) => makeCheck(`u1.k${idx + 1}`, 'nudge')),
      nudges: [],
    };
    const f4Check = makeCheck('u1.k4', 'nudge');
    const f4Unit = {
      ...flickerHistory,
      criteria: [{
        ...flickerHistory.criteria[0]!,
        readings: [...flickerHistory.criteria[0]!.readings, { checkId: 'u1.k4', at: 4, probabilityUnmet: 0.5, verdict: 'unshown' as const, outcome: 'confirm' as const, decisionId: 'f3' }],
      }],
    };
    expect(detectStall(flickerHistory, standingOf(f4Unit, f4Check), [], { stallLimit: 3, maxNudgesPerUnit: 0 }))
      .toEqual({ kind: 'no-progress', checks: 3 });

    // Control: after a 'stall' check, a fresh worker's first check resets the round and does NOT instant-stall.
    const afterStallHistory: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      ...k5Unit,
      checks: [...history4.checks, { ...k5Check, result: 'stall' }],
    };
    const k6Check = makeCheck('u1.k6', 'nudge', { qualityProblems: ['unsupported_claims'] });
    const k6Unit = {
      ...afterStallHistory,
      criteria: [{
        ...afterStallHistory.criteria[0]!,
        readings: [...afterStallHistory.criteria[0]!.readings, { checkId: 'u1.k6', at: 6, probabilityUnmet: 0.6, verdict: 'unmet' as const, outcome: 'confirm' as const, decisionId: 'd5' }],
      }],
    };
    expect(detectStall(afterStallHistory, standingOf(k6Unit, k6Check), [], { stallLimit: 3, maxNudgesPerUnit: 0 })).toBeNull();
    expect(describeStall({ kind: 'judgment-budget', calls: 400, budget: 400 })).toContain('judgment call budget exhausted');
  });

  test('nudge defaults are finite and judgmentCallBudget exhaustion turns a completion nudge into a stall', async () => {
    expect(CONTRACT_CONFIG_DEFAULTS.maxNudgesPerUnit).toBe(6);
    expect(CONTRACT_CONFIG_DEFAULTS.evidenceNudgeLimit).toBe(3);
    expect(contractConfigDefaults.contract.maxNudgesPerUnit).toBe(6);
    expect(contractConfigDefaults.contract.evidenceNudgeLimit).toBe(3);

    let u1Attempts = 0;
    const harness = makeHarness({
      plan: oneUnitPlan(1),
      contract: {
        isolation: 'shared',
        judgmentCallBudget: 1,
        maxNudgesPerUnit: 10,
        stallLimit: 10,
        maxFixRounds: 3,
        midRunChecks: true,
      },
      scripts: {
        u1: () => {
          u1Attempts += 1;
          return [
            { files: { 'src/csv.ts': 'export const x = 1;\n' }, text: 'working', tool: true },
            { text: '[unmet] incomplete csv parser' },
            { text: 'should never be reached via nudge' },
          ];
        },
      },
    });
    harnesses.push(harness);

    let escalatedResolve!: () => void;
    const escalated = new Promise<void>((resolve) => { escalatedResolve = resolve; });
    harness.runner.on((event) => {
      if (event.type === 'CONTRACT_ESCALATED') escalatedResolve();
    });

    const started = await startContract(harness, { isolation: 'shared' });
    await escalated;

    const contract = harness.runner.get(started.contract.id)!;
    const u1 = contract.units.find((unit) => unit.id === 'u1')!;
    expect(u1Attempts).toBe(1);
    expect(u1.nudges).toHaveLength(0);
    expect(u1.checks.some((check) => check.trigger === 'turn-end')).toBe(false);
    expect(u1.checks.at(-1)?.result).toBe('stall');
    expect(contract.decisions.some((decision) => decision.action === 'stalled' && decision.reason.includes('judgment call budget exhausted'))).toBe(true);
    expect(contract.status).toBe('awaiting-owner');
  });
});

describe('original-obligation spiral guard and preserved failure output', () => {
  test('repeated original-obligations-only deliverable failure stops after 1 fix round and preserves drafted answer on owner.fullOutput', async () => {
    const draftedReview = '# Comprehensive Code Review\n\nAll files inspected with line-level findings and concrete fixes.';
    const nativeSource: NativeContractSource = {
      sourceId: 'src-review-1',
      sourceRevision: '1',
      inputRevision: '1',
      criteriaId: 'crit-review-1',
      criteriaRevision: '1',
      goal: 'Deliver a comprehensive code review of the repository',
      criteria: ['Inspect README.md and return concrete review findings'],
    };
    const nativePlan: DraftPlan = {
      goal: nativeSource.goal,
      criteria: [{ id: 'c1', text: nativeSource.criteria[0]!, quote: nativeSource.criteria[0]! }],
      groups: [{
        id: 'g1', title: 'Review', goal: 'Review README.md', kind: 'work', dependsOn: [], criteria: [],
        units: [{
          id: 'u1', title: 'Review README', goal: 'Inspect README.md', role: 'research', brief: 'Inspect README.md and write findings.',
          dependsOn: [], files: ['README.md', '.gitignore'], attempts: undefined,
          criteria: [{ id: 'u1.c1', text: 'Inspect README.md and return concrete review findings', serves: ['c1'] }],
        }],
      }],
    };
    const fixPlanJson = JSON.stringify({
      goal: 'Ensure original obligations are addressed',
      criteria: [],
      groups: [{
        id: 'g1',
        kind: 'fix',
        title: 'Clarify review findings',
        goal: 'Ensure original obligations are addressed',
        dependsOn: [],
        units: [{
          id: 'u1',
          title: 'Polish review',
          goal: 'Refine review evidence',
          role: 'research',
          brief: 'Double-check README.md findings.',
          dependsOn: [],
          files: ['README.md', '.gitignore'],
          criteria: [{ id: 'u1.c1', text: 'Review findings are complete', serves: ['c1'] }],
        }],
      }],
    }, null, 2);

    let plannerCalls = 0;
    const anyUnitScript = new Proxy<Record<string, () => readonly { readonly text: string }[]>>({}, {
      get: () => () => [{ text: draftedReview }],
    });
    const harness = makeHarness({
      recordNative: true,
      contract: { isolation: 'shared', maxFixRounds: 3 },
      planner: {
        run: async () => {
          plannerCalls += 1;
          return {
            status: 'completed',
            output: plannerCalls === 1 ? plannerOutput(nativePlan) : `\`\`\`json\n${fixPlanJson}\n\`\`\``,
            elapsedMs: 1,
            agentId: `planner-${plannerCalls}`,
          };
        },
      },
      port: ({ name, question }) => {
        if (name === 'forbids_writing' || name === 'project_review') return noulAnswer(0.97);
        if (name === 'role') return choiceAnswer(question, 'research', 0.95);
        // deliverable-judge and final-answer-review pass, while original_obligations_unmet persistently rejects.
        if (name === 'original_obligations_unmet') return noulAnswer(0.97);
        return undefined;
      },
      scripts: anyUnitScript,
    });
    harnesses.push(harness);

    const started = await startContract(harness, {
      ask: nativeSource.goal,
      isolation: 'shared',
      nativeSource,
    });
    await started.settled;

    const ended = harness.runner.get(started.contract.id)!;
    const owner = harness.manager.getStatus(started.owner.id)!;
    expect(ended.status).toBe('failed');
    // Stopped after 1 failed fix round instead of burning all 3 fix rounds.
    expect(ended.fixRounds).toBe(1);
    expect(ended.error).toContain('original-obligation coverage failed again');
    // contract.answer stays unset on failed contracts, while owner.fullOutput preserves the drafted answer.
    expect(ended.answer).toBeUndefined();
    expect(owner.status).toBe('failed');
    expect(owner.error).toContain('original-obligation coverage failed again');
    expect(owner.fullOutput).toBe(draftedReview);
  });

  test('failed contract propagates partialOutput over work.list -> daemon-work-delegation -> manager-delegated-work -> record.fullOutput while keeping answer unset', async () => {
    const draftedOwnerOutput = '# Partial Findings (from owner record)\n\nDetailed evidence collected before failure.';
    const draftedUnitOutput = '# Partial Findings (from unit fallback)\n\nUnit answer preserved even without live owner record.';
    const makeFailedContract = (id: string, ownerAgentId: string, unitAnswer: string): Contract => ({
      id,
      schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION,
      sessionId: 'sess-fail',
      origin: 'agent-tool',
      ask: 'Review architecture',
      ownerAgentId,
      projectRoot: '/tmp/gv-partial-output-proj',
      isolation: 'shared',
      goal: 'Review architecture',
      criteria: [{ id: 'c1', text: 'Complete review', origin: 'stated', quote: 'Review architecture', serves: [], disposition: 'judged', status: 'unmet', readings: [] }],
      groups: [{
        id: 'g1', title: 'Review', goal: 'Review architecture', kind: 'work', dependsOn: [],
        criteria: [], unitIds: ['u1'], status: 'passed', checks: [], fixRounds: 0, usage: emptyWorkItemUsage(),
      }],
      units: [{
        id: 'u1', groupId: 'g1', title: 'Review unit', goal: 'Review architecture', role: 'research', brief: 'Review',
        dependsOn: [], files: [], attempts: 1, criteria: [], status: 'passed', agentIds: ['a-1'], checks: [], nudges: [],
        fixRounds: 0, freshAgents: 0, transportRetries: 0, touchedPaths: [], usage: emptyWorkItemUsage(),
        answer: unitAnswer,
      }],
      status: 'failed',
      statusLine: 'The work failed: original-obligation coverage failed again. Kept: no files were changed.',
      error: 'original-obligation coverage failed again',
      checks: [],
      fixRounds: 1,
      escalations: [],
      decisions: [],
      usage: emptyWorkItemUsage(),
      judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
      plannerAgentIds: [],
      createdAt: 1_000,
      completedAt: 2_000,
    });

    const contractWithOwner = makeFailedContract('ctr-fail0001', 'owner-live', draftedUnitOutput);
    const contractFallbackOnly = makeFailedContract('ctr-fail0002', 'owner-evicted', draftedUnitOutput);
    const catalog = new GatewayMethodCatalog();
    registerWorkGatewayMethods(catalog, {
      projectId: 'proj-partial',
      reader: {
        projectId: 'proj-partial',
        readSnapshot: async () => ({
          projectId: 'proj-partial',
          works: [
            {
              work: { id: 'work-fail-1', title: 'Audit review', goal: 'Review architecture', criteria: ['Complete review'], source: null, revision: 1, criteriaRevision: 1, reportedState: 'blocked', currentAttemptId: 'att-1', createdAt: 1_000, updatedAt: 2_000 },
              attempt: { id: 'att-1', workId: 'work-fail-1', predecessorId: null, ownerId: 'local-owner', revision: 1, state: 'failed', report: null, blocker: 'The work failed: original-obligation coverage failed again.', createdAt: 1_000, updatedAt: 2_000 },
              verification: { state: 'failed', reason: '' },
              attention: [],
            },
            {
              work: { id: 'work-fail-2', title: 'Audit review fallback', goal: 'Review architecture', criteria: ['Complete review'], source: null, revision: 1, criteriaRevision: 1, reportedState: 'blocked', currentAttemptId: 'att-2', createdAt: 1_000, updatedAt: 2_000 },
              attempt: { id: 'att-2', workId: 'work-fail-2', predecessorId: null, ownerId: 'local-owner', revision: 1, state: 'failed', report: null, blocker: 'The work failed: original-obligation coverage failed again.', createdAt: 1_000, updatedAt: 2_000 },
              verification: { state: 'failed', reason: '' },
              attention: [],
            },
          ],
          history: [],
        }) as unknown as Awaited<ReturnType<import('../platform/src/platform/workflow/work-ledger/index.js').WorkLedgerReadClient['readSnapshot']>>,
        history: async () => [],
        subscribe: () => () => {},
        dispose: () => {},
      },
      acquire: async () => ({
        statusByAttempt: (workId) => ({
          kind: 'execution',
          execution: { state: 'launch-claimed' } as never,
          contract: workId === 'work-fail-1' ? contractWithOwner : contractFallbackOnly,
          currentTarget: null,
          currentAttempt: true,
          recovery: 'available' as const,
          integration: { state: 'unavailable' as const, reason: 'recovery-required' as const },
        }),
      }),
      inspectAgent: (id) => (
        id === 'owner-live'
          ? {
              record: {
                id: 'owner-live',
                task: 'Review architecture',
                template: 'orchestrator',
                tools: [],
                status: 'failed',
                startedAt: 1_000,
                completedAt: 2_000,
                toolCallCount: 0,
                orchestrationDepth: 0,
                fullOutput: draftedOwnerOutput,
              } as unknown as AgentRecord,
            }
          : undefined
      ),
    });

    const invokeWorkList = async (): Promise<{ works: WorkItemView[] }> => {
      const nativeSnapshot = {
        kind: 'local' as const,
        tokenId: 'tok-local',
        principalId: 'local-owner',
        authorityId: 'local-owner',
        authorityRevision: 'tok-local',
        scopes: ['read:work-ledger', 'write:fleet'],
      };
      return await catalog.invoke('work.list', {
        query: {},
        body: {},
        isAuthorized: () => true,
        nativeExecutionAuthority: {
          current: () => nativeSnapshot,
          withCurrent: async (_expected, callback) => callback(() => nativeSnapshot),
        },
        context: {
          principalId: 'local-owner',
          principalKind: 'user',
          credentialKind: 'local',
          actor: { class: 'owner', id: 'local-owner', scopes: 'all', via: 'local' },
          admin: true,
          scopes: ['read:work-ledger', 'write:fleet'],
          transport: 'loopback',
          clientKind: 'tui',
        },
      }) as { works: WorkItemView[] };
    };

    const listed = await invokeWorkList();
    const itemWithOwner = listed.works.find((w) => w.id === 'work-fail-1')!;
    const itemFallback = listed.works.find((w) => w.id === 'work-fail-2')!;
    expect(itemWithOwner.state).toBe('failed');
    expect(itemWithOwner.run?.answer).toBeUndefined();
    expect(itemWithOwner.run?.partialOutput).toBe(draftedOwnerOutput);
    expect(itemFallback.state).toBe('failed');
    expect(itemFallback.run?.answer).toBeUndefined();
    expect(itemFallback.run?.partialOutput).toBe(draftedUnitOutput);

    // End-to-end through createDaemonWorkDelegation -> startDelegatedAgentWork -> record.fullOutput.
    const homeDir = mkdtempSync(join(tmpdir(), 'gv-partial-home-'));
    tempDirs.push(homeDir);
    const tokenFile = connectedHostOperatorTokenPath(homeDir);
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, JSON.stringify({ token: 'local-test-token' }), 'utf8');

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/capabilities.run/invoke')) {
          const payload = await req.json() as { body?: { id?: string } };
          if (payload.body?.id === 'work.delegate') {
            return Response.json({ ok: true, text: 'Started', data: { work: 'work-fail-1', title: 'Audit review' } });
          }
          if (payload.body?.id === 'work.list') {
            const data = await invokeWorkList();
            return Response.json({ ok: true, text: 'Listed', data });
          }
        }
        return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const delegation = createDaemonWorkDelegation({
      shellPaths: { homeDirectory: homeDir, workingDirectory: '/tmp/gv-partial-output-proj' } as ShellPathService,
      configManager: {
        get: (key: string) => {
          if (key === 'daemon.connectedHost.enabled') return true;
          if (key === 'daemon.connectedHost.url') return server.url.origin;
          return undefined;
        },
      },
      program: 'tui',
    });
    try {
      const record: AgentRecord = {
        id: 'tui-owner-1',
        task: 'Review architecture',
        template: 'general',
        tools: ['read'],
        status: 'pending',
        startedAt: 1_000,
        toolCallCount: 0,
        orchestrationDepth: 0,
      } as unknown as AgentRecord;
      const delegated = await startDelegatedAgentWork(record, new AbortController().signal, {
        workDelegation: delegation,
        runtimeBus: null,
        otherParty: undefined,
      });
      await delegated.settled;
      expect(record.status).toBe('failed');
      expect(record.error).toContain('original-obligation coverage failed again');
      expect(record.fullOutput).toBe(draftedOwnerOutput);
    } finally {
      delegation.close();
      await server.stop(true);
    }
  });
});
