import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeStatisticalDrift, isoTime, JudgmentError, SqliteDecisionLog, withDecisionLog, type DecisionId, type JudgmentPort } from '@goodvibes/judgment';
import { choiceAnswer, fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import {
  errorsJudgmentRegistry,
  failureReading,
  installJudgmentPort,
  installJudgmentRuntimeScope,
  judgmentPort,
  JudgmentPortMissingError,
  JudgmentRuntimeRetiredError,
  restoreJudgmentPort,
  retireJudgmentPort,
} from '@goodvibes/engine/errors';
import { judgmentPortInstallation } from '../errors/src/judgment-port.ts';
import { interruptible } from '../../judgment/src/port/retry.ts';
import {
  CONTRACT_CONFIG_DEFAULTS,
  CURRENT_CONTRACT_SCHEMA_VERSION,
  createContractOperatorService,
  detectStall,
  runUnitCheck,
  standingOf,
  unitWorkItem,
  type Contract,
  type ContractRunner,
  type ContractUnit,
  type OperatorContractRunner,
  type UnitCheck,
} from '../platform/src/platform/contract/index.js';
import { ConfigManager } from '../platform/src/platform/config/index.js';
import { createCancellationRegistry } from '../platform/src/platform/orchestration/cancellation.js';
import { contractUnitSpawn } from '../platform/src/platform/orchestration/contract-binding.js';
import { runPhase } from '../platform/src/platform/orchestration/phase-runner.js';
import type { Phase, WorkItem, Workstream } from '../platform/src/platform/orchestration/types.js';
import type { ContractUnitBinding } from '../platform/src/platform/tools/agent/contract-binding.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/record.js';
import { readTarget } from '../platform/src/platform/contract/completion-target-check.js';
import type { AcceptedSource } from '../platform/src/platform/contract/completion-shared.js';
import { currentFileObservations } from '../platform/src/platform/contract/current-file-observations.js';
import { durablePayloadRevision, freezeDurableRequest, parseDurableAdmission } from '../platform/src/platform/contract/durable-admission.js';
import { ContractRun } from '../platform/src/platform/contract/run-context.js';
import { emptyWorkItemUsage } from '../platform/src/platform/orchestration/types.js';
import { collectPlatformBatteryAccuracyFloors, composeJudgment, decisionModelReadiness } from '../platform/src/platform/runtime/judgment-services.js';
import { createAsyncDisposalScope } from '../platform/src/platform/runtime/disposal.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { Secret } from '../platform/src/platform/security/secret.js';
import { CrossSessionTaskRegistry } from '../platform/src/platform/sessions/orchestration/index.js';
import { LEGACY_TASK_NAMESPACE } from '../platform/src/platform/sessions/orchestration/types.js';
import { createTaskTool } from '../platform/src/platform/tools/task/index.js';
import { createRemoteTool } from '../platform/src/platform/tools/remote-trigger/index.js';
import { createWorkPlanTool, type WorkPlanToolStore } from '../platform/src/platform/tools/work-plan/index.js';
import { RemoteRunnerRegistry } from '../platform/src/platform/runtime/remote/runner-registry.js';
import { UserAuthManager } from '../platform/src/platform/security/user-auth.js';
import { SettingsAuthorityUnavailableError } from '../platform/src/platform/security/settings-authority.js';
import { resolveSkillRoots } from '../platform/src/platform/skills/roots.js';
import { SkillLibrary } from '../platform/src/platform/skills/library.js';
import { ClaudeHarnessSession } from '../platform/src/platform/harnesses/claude-adapter.js';
import { AcpBridgeHarnessSession } from '../platform/src/platform/harnesses/acp-bridge-adapter.js';
import { createOpenCodeHarnessAdapter, type OpenCodeChildProcess } from '../platform/src/platform/harnesses/opencode-adapter.js';
import { HostedHarnessManager } from '../platform/src/platform/harnesses/manager.js';
import { HostedSessionHarnessBridge } from '../platform/src/platform/hosted-sessions/harness-turn-bridge.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import { MAX_ACP_NDJSON_LINE_CHARS } from '../platform/src/platform/acp/protocol.js';
import { redactSensitiveDataAsync, redactStructuredDataAsync } from '../platform/src/platform/utils/redaction.js';
import { makeHarness, makeRepo, oneUnitPlan, startContract, type Harness } from './contract/runner-support.js';

const harnesses: Harness[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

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

describe('Domain 2 v3.10.0 burn-down: contracts, orchestration, work-ledger & judgment', () => {
  test('retireJudgmentPort prevents late installJudgmentPort(retiredPort) from resurrecting a shut-down port', () => {
    const saved = installJudgmentPort(undefined);
    const portA = fakePort(() => noulAnswer(0.1)).port;
    const portB = fakePort(() => noulAnswer(0.2)).port;
    const overridePort = fakePort(() => noulAnswer(0.3)).port;
    try {
      // Scenario 1: runtime portA retires while an override port is installed; late restore must not resurrect portA.
      installJudgmentPort(portA, { alongside: true });
      const prev = installJudgmentPort(overridePort);
      expect(prev).toBe(portA);

      retireJudgmentPort(portA);
      // Simulates `finally { installJudgmentPort(prev); }` running after portA shut down.
      installJudgmentPort(prev);
      expect(() => judgmentPort('test.retired.empty')).toThrow(JudgmentPortMissingError);

      // Scenario 2: a newer live alongside runtime (portB) is running; late restore of retired portA keeps portB.
      installJudgmentPort(portB, { alongside: true });
      installJudgmentPort(portA);
      expect(judgmentPort('test.retired.live-alongside')).toBe(portB);

      // Scenario 3: a runtime scope naming retired portA is refused with JudgmentRuntimeRetiredError.
      installJudgmentRuntimeScope(() => portA);
      expect(() => judgmentPort('test.retired.scoped')).toThrow(JudgmentRuntimeRetiredError);
    } finally {
      installJudgmentRuntimeScope(undefined);
      retireJudgmentPort(portB);
      retireJudgmentPort(overridePort);
      installJudgmentPort(saved);
    }
  });

  test('detectStall scopes nudge-limit and double-regression to the current correction round after a stall or owner-amend', () => {
    // 1. Nudge-limit resets after a prior stall so a fresh replacement worker receives its own maxNudgesPerUnit nudges.
    const priorNudges = [
      { id: 'n1', checkId: 'u1.k1', at: 1, kinds: ['unmet' as const], criterionIds: ['u1.c1'], text: 'fix 1', delivery: 'hold' as const, agentId: 'a1' },
      { id: 'n2', checkId: 'u1.k2', at: 2, kinds: ['unmet' as const], criterionIds: ['u1.c1'], text: 'fix 2', delivery: 'hold' as const, agentId: 'a1' },
    ];
    const beforeStallUnit: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      criteria: [{
        id: 'u1.c1', text: 'Deliver work', origin: 'stated', serves: [], disposition: 'judged', status: 'unmet',
        readings: ['u1.k1', 'u1.k2'].map((checkId, idx) => ({
          checkId, at: idx + 1, probabilityUnmet: 0.7, verdict: 'unmet', outcome: 'act', decisionId: `d${idx}`,
        })),
      }],
      checks: [makeCheck('u1.k1', 'nudge'), makeCheck('u1.k2', 'nudge')],
      nudges: priorNudges,
    };
    const k3Check = makeCheck('u1.k3', 'nudge');
    const k3Unit = {
      ...beforeStallUnit,
      criteria: [{
        ...beforeStallUnit.criteria[0]!,
        readings: [...beforeStallUnit.criteria[0]!.readings, { checkId: 'u1.k3', at: 3, probabilityUnmet: 0.7, verdict: 'unmet' as const, outcome: 'act' as const, decisionId: 'd3' }],
      }],
    };
    expect(detectStall(beforeStallUnit, standingOf(k3Unit, k3Check), [], { stallLimit: 5, maxNudgesPerUnit: 2 }))
      .toEqual({ kind: 'nudge-limit', nudges: 2 });

    // After k3 stalls and hands off to a fresh worker, k4 has 0 nudges in the new round and must NOT instant-stall.
    const afterStallUnit: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      criteria: k3Unit.criteria,
      checks: [...beforeStallUnit.checks, makeCheck('u1.k3', 'stall')],
      nudges: priorNudges,
    };
    const k4Check = makeCheck('u1.k4', 'nudge');
    const k4Unit = {
      ...afterStallUnit,
      criteria: [{
        ...afterStallUnit.criteria[0]!,
        readings: [...afterStallUnit.criteria[0]!.readings, { checkId: 'u1.k4', at: 4, probabilityUnmet: 0.7, verdict: 'unmet' as const, outcome: 'act' as const, decisionId: 'd4' }],
      }],
    };
    expect(detectStall(afterStallUnit, standingOf(k4Unit, k4Check), [], { stallLimit: 5, maxNudgesPerUnit: 2 })).toBeNull();

    // Once the fresh worker spends 2 nudges in the new round (k4, k5), k6 hits the round's nudge-limit cleanly.
    const exhaustedNewRoundUnit: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      criteria: [{
        ...k4Unit.criteria[0]!,
        readings: [...k4Unit.criteria[0]!.readings, { checkId: 'u1.k5', at: 5, probabilityUnmet: 0.7, verdict: 'unmet' as const, outcome: 'act' as const, decisionId: 'd5' }],
      }],
      checks: [...afterStallUnit.checks, makeCheck('u1.k4', 'nudge'), makeCheck('u1.k5', 'nudge')],
      nudges: [
        ...priorNudges,
        { id: 'n3', checkId: 'u1.k4', at: 4, kinds: ['unmet' as const], criterionIds: ['u1.c1'], text: 'fix 3', delivery: 'hold' as const, agentId: 'a2' },
        { id: 'n4', checkId: 'u1.k5', at: 5, kinds: ['unmet' as const], criterionIds: ['u1.c1'], text: 'fix 4', delivery: 'hold' as const, agentId: 'a2' },
      ],
    };
    const k6Check = makeCheck('u1.k6', 'nudge');
    expect(detectStall(exhaustedNewRoundUnit, standingOf(exhaustedNewRoundUnit, k6Check), [], { stallLimit: 5, maxNudgesPerUnit: 2 }))
      .toEqual({ kind: 'nudge-limit', nudges: 2 });

    // Owner amendment also starts a fresh round instead of inheriting prior nudges.
    const amendCheck = makeCheck('u1.k3', 'nudge', { trigger: 'owner-amend' });
    expect(detectStall(beforeStallUnit, standingOf(k3Unit, amendCheck), [], { stallLimit: 5, maxNudgesPerUnit: 2 })).toBeNull();

    // 2. Double-regression counts only regressions in the current round and requires a regression on the current check.
    const regressedBeforeStall: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      criteria: [{
        id: 'u1.c1', text: 'Deliver work', origin: 'stated', serves: [], disposition: 'judged', status: 'unmet',
        readings: [
          { checkId: 'u1.k1', at: 1, probabilityUnmet: 0.05, verdict: 'met', outcome: 'act', decisionId: 'r1' },
          { checkId: 'u1.k2', at: 2, probabilityUnmet: 0.95, verdict: 'unmet', outcome: 'act', decisionId: 'r2' },
          { checkId: 'u1.k3', at: 3, probabilityUnmet: 0.05, verdict: 'met', outcome: 'act', decisionId: 'r3' },
          { checkId: 'u1.k4', at: 4, probabilityUnmet: 0.95, verdict: 'unmet', outcome: 'act', decisionId: 'r4' },
        ],
      }],
      checks: [
        makeCheck('u1.k1', 'nudge'),
        makeCheck('u1.k2', 'nudge'),
        makeCheck('u1.k3', 'nudge'),
        makeCheck('u1.k4', 'stall'),
      ],
      nudges: [],
    };
    const freshK5 = makeCheck('u1.k5', 'nudge');
    // Check #1 after stall (no new regression) must NOT instant-stall on prior round's double-regression.
    expect(detectStall(regressedBeforeStall, standingOf(regressedBeforeStall, freshK5), [], { stallLimit: 5, maxNudgesPerUnit: 6 })).toBeNull();

    // A single regression in the new round (k5 met -> k6 unmet) is count 1, not yet double-regression.
    const afterOneMetInNewRound: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      criteria: [{
        ...regressedBeforeStall.criteria[0]!,
        readings: [
          ...regressedBeforeStall.criteria[0]!.readings,
          { checkId: 'u1.k5', at: 5, probabilityUnmet: 0.05, verdict: 'met', outcome: 'act', decisionId: 'r5' },
        ],
      }],
      checks: [...regressedBeforeStall.checks, makeCheck('u1.k5', 'nudge')],
      nudges: [],
    };
    const freshK6 = makeCheck('u1.k6', 'nudge');
    expect(detectStall(afterOneMetInNewRound, standingOf(afterOneMetInNewRound, freshK6), [{ criterionId: 'u1.c1', metAtCheckId: 'u1.k5' }], { stallLimit: 5, maxNudgesPerUnit: 6 }))
      .toBeNull();

    // A second regression in the SAME new round (k7 met -> k8 unmet) stalls with double-regression.
    const afterSecondMetInNewRound: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'> = {
      criteria: [{
        ...afterOneMetInNewRound.criteria[0]!,
        readings: [
          ...afterOneMetInNewRound.criteria[0]!.readings,
          { checkId: 'u1.k6', at: 6, probabilityUnmet: 0.95, verdict: 'unmet', outcome: 'act', decisionId: 'r6' },
          { checkId: 'u1.k7', at: 7, probabilityUnmet: 0.05, verdict: 'met', outcome: 'act', decisionId: 'r7' },
        ],
      }],
      checks: [...afterOneMetInNewRound.checks, makeCheck('u1.k6', 'nudge'), makeCheck('u1.k7', 'nudge')],
      nudges: [],
    };
    const freshK8 = makeCheck('u1.k8', 'nudge');
    expect(detectStall(afterSecondMetInNewRound, standingOf(afterSecondMetInNewRound, freshK8), [{ criterionId: 'u1.c1', metAtCheckId: 'u1.k7' }], { stallLimit: 5, maxNudgesPerUnit: 6 }))
      .toEqual({ kind: 'double-regression', criterionIds: ['u1.c1'] });
  });

  test('readTarget preserves a Jev refusal when optional finding localization throws JudgmentError("unavailable")', async () => {
    const repo = makeRepo();
    tempDirs.push(repo);
    const savedPort = installJudgmentPort(undefined);
    let ownerAcceptanceCalled = false;
    const basePort = fakePort((name) => {
      if (name === 'unfinished') return noulAnswer(0.95);
      return noulAnswer(0.05);
    }).port;
    const portWithLocalizationOutage: JudgmentPort = {
      ...basePort,
      async ask(request) {
        if (request.context?.site === 'contract.check.final-answer-finding') {
          throw new JudgmentError('unavailable', 'localization endpoint timed out');
        }
        return basePort.ask(request);
      },
    };
    installJudgmentPort(portWithLocalizationOutage);
    try {
      const contract: Contract = {
        id: 'ctr-01234567',
        schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION,
        sessionId: 'sess-refusal',
        origin: 'cli',
        ask: 'Deliver complete review findings.',
        ownerAgentId: 'owner-refusal',
        projectRoot: repo,
        isolation: 'shared',
        goal: 'Deliver complete review findings.',
        criteria: [{
          id: 'c1', text: 'Complete review findings delivered', origin: 'stated', serves: [], disposition: 'judged', status: 'unread', readings: [],
        }],
        groups: [{
          id: 'g1', title: 'Review', goal: 'Review files', kind: 'work', dependsOn: [],
          criteria: [], unitIds: ['u1'], status: 'passed', checks: [], fixRounds: 0, usage: emptyWorkItemUsage(),
        }],
        units: [{
          id: 'u1', groupId: 'g1', title: 'Review', goal: 'Review files', role: 'research', brief: 'Review',
          dependsOn: [], files: [], attempts: 1, criteria: [], status: 'passed', agentIds: ['a1'], checks: [], nudges: [],
          fixRounds: 0, freshAgents: 0, transportRetries: 0, touchedPaths: [], usage: emptyWorkItemUsage(),
          answer: 'Incomplete draft answer with TODO left behind.',
        }],
        status: 'running',
        checks: [],
        fixRounds: 0,
        escalations: [],
        decisions: [],
        usage: emptyWorkItemUsage(),
        judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
        plannerAgentIds: [],
        createdAt: 1,
      };
      const runtimeBus = new RuntimeEventBus();
      const run = new ContractRun(contract, {
        now: () => 100,
        config: () => CONTRACT_CONFIG_DEFAULTS,
        emit: () => {},
        touchAgent: () => {},
      }, {
        passGroup: () => {},
        finishPassed: () => {},
        fail: () => {},
        cancel: () => {},
      });
      const reading = await readTarget({
        context: {
          configManager: new ConfigManager({ configDir: '/tmp', readOnly: true }),
          runtimeBus,
          getStatus: () => null,
          ownerProgress: () => {},
          checkpoint: () => {},
        } as unknown as Parameters<typeof readTarget>[0]['context'],
        correction: {
          ownerAcceptance: () => {
            ownerAcceptanceCalled = true;
            return 'esc-unexpected';
          },
        },
        acceptedSources: new WeakMap<ContractRun, AcceptedSource>(),
      }, run, {
        scope: 'deliverable',
        targetId: contract.id,
        goal: contract.goal,
        criteria: contract.criteria,
        checks: contract.checks,
        baseline: undefined,
        unitIds: new Set(['u1']),
        output: 'Incomplete draft answer with TODO left behind.',
        summaries: [{ id: 'u1', answer: 'Incomplete draft answer with TODO left behind.' }],
        trigger: 'completion',
      });

      expect(ownerAcceptanceCalled).toBe(false);
      expect(reading).not.toBeNull();
      expect(reading!.passed).toBe(false);
      expect(reading!.awaitingOwner).toBeUndefined();
      expect(reading!.check.result).toBe('stall');
      expect(reading!.check.notJudged).toBeUndefined();
      expect(reading!.output).toContain('"localization":"unavailable"');
      expect(contract.checks).toHaveLength(1);
    } finally {
      installJudgmentPort(savedPort);
    }
  });

  test('ContractOperatorService.list() and summaries() prefer live nativeRunners over stale deps.runner copies for durable contracts', () => {
    const projectRoot = '/tmp/gv-op-native-pref';
    const contractId = 'ctr-abcdef01';
    const frozen = freezeDurableRequest({
      key: { workId: 'work-1', criteriaId: 'crit-1', criteriaRevision: '1', attemptId: 'att-1' },
      binding: {
        sourceId: 'src-1', inputRevision: '1', actionId: 'act-1', actionRevision: '1',
        authorityId: 'auth-1', authorityRevision: '1', scopeId: 'scope-1', scopeRevision: '1',
      },
      input: { ask: 'Ship feature', sessionId: 'sess-work', origin: 'external', projectRoot },
    });
    const durableAdmission = parseDurableAdmission({
      ...frozen,
      schemaVersion: 2,
      execution: { isolation: 'shared' },
      contractId,
      ownerAgentId: 'owner-1',
      payloadRevision: durablePayloadRevision(frozen),
    });
    const baseContract: Contract = {
      id: contractId,
      schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION,
      sessionId: 'sess-work',
      origin: 'external',
      ask: 'Ship feature',
      ownerAgentId: 'owner-1',
      projectRoot,
      durableAdmission,
      isolation: 'shared',
      goal: 'Ship feature',
      criteria: [],
      groups: [],
      units: [],
      status: 'running',
      statusLine: 'STALE DISK STATUS',
      checks: [],
      fixRounds: 0,
      escalations: [],
      decisions: [],
      usage: emptyWorkItemUsage(),
      judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
      plannerAgentIds: [],
      createdAt: 1_000,
    };
    const staleDiskCopy: Contract = { ...baseContract, status: 'running', statusLine: 'STALE DISK STATUS' };
    const liveNativeCopy: Contract = { ...baseContract, status: 'awaiting-owner', statusLine: 'LIVE NATIVE QUESTION' };

    const makeStubRunner = (contracts: readonly Contract[]): OperatorContractRunner => ({
      start: async () => { throw new Error('unused'); },
      startIdempotent: async () => { throw new Error('unused'); },
      get: (id) => contracts.find((candidate) => candidate.id === id) ?? null,
      list: (filter) => contracts.filter((candidate) => (filter?.includeTerminal === true || candidate.status !== 'passed')),
      cancel: () => false,
      reply: async () => { throw new Error('unused'); },
      remove: () => 'not-found',
      retryUnit: async () => ({ outcome: 'refused', reason: 'unused' }),
      raiseBudget: () => false,
      held: () => null,
    });

    const service = createContractOperatorService({
      runner: makeStubRunner([staleDiskCopy]),
      workingDirectory: projectRoot,
    });
    const nativeRunner: Pick<ContractRunner, 'get' | 'list' | 'reply'> = makeStubRunner([liveNativeCopy]);
    service.attachNative(nativeRunner);

    const listed = service.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.status).toBe('awaiting-owner');
    expect(listed[0]!.statusLine).toBe('LIVE NATIVE QUESTION');

    const summaries = service.summaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.status).toBe('awaiting-owner');
    expect(summaries[0]!.statusLine).toBe('LIVE NATIVE QUESTION');

    // Also: if the live native runner already finished the contract (terminal), an active-only list() must drop the stale 'running' copy.
    const terminalNativeRunner = makeStubRunner([{ ...baseContract, status: 'passed', statusLine: 'DONE' }]);
    service.attachNative(null);
    service.attachNative(terminalNativeRunner);
    expect(service.list({ includeTerminal: false })).toHaveLength(0);
    expect(service.list({ includeTerminal: true })[0]!.status).toBe('passed');
  });

  test('raiseBudget() clears spending-limit statusLine written by group-runner', async () => {
    const harness = makeHarness({
      plan: oneUnitPlan(1),
      contract: { isolation: 'shared' },
      scripts: {
        u1: () => [
          { text: 'working', tool: true },
          { text: '', stop: { kind: 'hang' } },
        ],
      },
    });
    harnesses.push(harness);

    const started = await startContract(harness, { isolation: 'shared' });
    const waitRunning = new Promise<void>((resolve) => {
      if (harness.runner.get(started.contract.id)?.status === 'running') { resolve(); return; }
      const off = harness.runner.on(() => {
        if (harness.runner.get(started.contract.id)?.status === 'running') { off(); resolve(); }
      });
    });
    await waitRunning;

    const live = harness.store.get(started.contract.id)!;
    live.statusLine = 'The work is waiting: its spending limit is used up ($0.50 spent of $0.50), so step "Implement" cannot start. Raise the limit or stop the work; what it did so far is kept.';
    expect(harness.runner.raiseBudget!(started.contract.id, { maxCostUsd: 5 })).toBe(true);
    expect(harness.runner.get(started.contract.id)?.statusLine).toBeUndefined();

    // Control: unrelated status lines stay intact when budget is raised.
    live.statusLine = 'Waiting on unrelated check.';
    expect(harness.runner.raiseBudget!(started.contract.id, { maxCostUsd: 10 })).toBe(true);
    expect(harness.runner.get(started.contract.id)?.statusLine).toBe('Waiting on unrelated check.');

    harness.runner.cancel(started.contract.id, 'test complete');
    await started.settled;
  });

  test('decisionModelReadiness() falls back to the secret store when keySource is env and env var is unset', async () => {
    const makeSource = (
      keySource: 'env' | 'secret',
      secretResult: () => Promise<Secret | null>,
    ) => ({
      config: {
        get(key: string) {
          if (key === 'judgment.policy') return 'Hybrid';
          if (key === 'judgment.keySource') return keySource;
          if (key === 'judgment.keyName') return 'TYPESAFE_API_KEY';
          return undefined;
        },
      },
      secrets: { get: secretResult },
      env: {},
    });

    const fromSecretStore = await decisionModelReadiness(
      makeSource('env', async () => Secret.of('stored-decision-key', 'TYPESAFE_API_KEY')),
    );
    expect(fromSecretStore.usable).toBe(true);

    const missingEverywhere = await decisionModelReadiness(
      makeSource('env', async () => null),
    );
    expect(missingEverywhere.usable).toBe(false);
    if (!missingEverywhere.usable) expect(missingEverywhere.missing).toBe('key');

    const secretReadErrorUnderEnv = await decisionModelReadiness(
      makeSource('env', async () => { throw new Error('keychain locked'); }),
    );
    expect(secretReadErrorUnderEnv.usable).toBe(false);
    if (!secretReadErrorUnderEnv.usable) expect(secretReadErrorUnderEnv.missing).toBe('key');

    // Control: explicit keySource: 'secret' still reports 'store' when the secret store fails.
    const secretReadErrorUnderSecret = await decisionModelReadiness(
      makeSource('secret', async () => { throw new Error('keychain locked'); }),
    );
    expect(secretReadErrorUnderSecret.usable).toBe(false);
    if (!secretReadErrorUnderSecret.usable) expect(secretReadErrorUnderSecret.missing).toBe('store');
  });

  test('runUnitCheck populates reviewedFiles when unlocalizedNonDecisiveUnsupported promotes pass and re-evaluates detectStall when phantom quality clears', async () => {
    const repo = makeRepo();
    tempDirs.push(repo);
    const makeResearchUnit = (): ContractUnit => ({
      id: 'u1', groupId: 'g1', title: 'Review', goal: 'Review code', brief: 'Static review',
      role: 'research', dependsOn: [], files: ['README.md'], attempts: 1,
      criteria: [{ id: 'u1.c1', text: 'Grounded review', quote: 'review', origin: 'stated', serves: [], disposition: 'judged', status: 'unread', readings: [] }],
      status: 'checking', agentIds: [], checks: [], nudges: [], fixRounds: 0, freshAgents: 0, transportRetries: 0, touchedPaths: [], usage: emptyWorkItemUsage(),
    });
    const reviewInventory = {
      paths: ['README.md'],
      source: 'git' as const,
      errors: [],
    };
    const evidence = {
      output: 'Static review of README.md. No tests were run.',
      changedPaths: [],
      diff: '',
      omitted: [],
      commands: [],
      sourceReads: [{ path: 'README.md', returnedRanges: ['1-10'], returnedLines: 10 }],
      orchestration: {
        currentFiles: currentFileObservations(repo, ['README.md']),
      },
    };
    const settings = { acceptanceStakes: 'high' as const, evidenceNudgeLimit: 2, stallLimit: 1, maxNudgesPerUnit: 6 };

    // 1. Promoted pass retains reviewedFiles.
    const promotedPort = fakePort((name, question) => {
      if (question.type === 'choice') return choiceAnswer(question, 'none', 0.9);
      if (name === 'unsupported_claims') return noulAnswer(0.62);
      return noulAnswer(0.05);
    });
    const promoted = await runUnitCheck({
      contract: { shape: undefined, nativeSource: undefined, reviewInventory, projectRoot: repo },
      unit: makeResearchUnit(),
      trigger: 'completion',
      evidence,
      settings,
      now: 1,
      checkPort: promotedPort.port,
    });
    expect(promoted.discarded).toBe(false);
    if (!promoted.discarded) {
      expect(promoted.check.result).toBe('pass');
      expect(promoted.check.reviewedFiles).toHaveLength(1);
      expect(promoted.check.reviewedFiles?.[0]?.path).toBe('README.md');
    }

    // 2. When prior check had qualityProblems: ['unsupported_claims'] + unmet criterion and stallLimit is 1,
    //    dropping phantom unsupported_claims on k2 reduces qualityProblems 1 -> 0 (progress!) and must clear the stale stall.
    const stalledHistoryUnit: ContractUnit = {
      ...makeResearchUnit(),
      criteria: [{
        id: 'u1.c1', text: 'Grounded review', quote: 'review', origin: 'stated', serves: [], disposition: 'judged', status: 'unmet',
        readings: [{ checkId: 'u1.k1', at: 1, probabilityUnmet: 0.7, verdict: 'unmet', outcome: 'confirm', decisionId: 'd1' }],
      }],
      checks: [makeCheck('u1.k1', 'nudge', { qualityProblems: ['unsupported_claims'], problems: ['unmet', 'quality'] })],
    };
    const mixedPort = fakePort((name, question) => {
      if (question.type === 'choice' && name === 'pick') return choiceAnswer(question, 'none', 0.9);
      if (question.type === 'choice' && name === 'gap') return choiceAnswer(question, 'partial', 0.7);
      if (name === 'criterion_0') return noulAnswer(0.65);
      if (name === 'unsupported_claims') return noulAnswer(0.62);
      return noulAnswer(0.05);
    });
    const reevaluated = await runUnitCheck({
      contract: { shape: undefined, nativeSource: undefined },
      unit: stalledHistoryUnit,
      trigger: 'completion',
      evidence,
      settings,
      now: 2,
      checkPort: mixedPort.port,
    });
    expect(reevaluated.discarded).toBe(false);
    if (!reevaluated.discarded) {
      expect(reevaluated.check.qualityProblems).toEqual([]);
      expect(reevaluated.check.result).toBe('nudge');
      expect(reevaluated.stall).toBeUndefined();
    }
  });

  test('unlocalizedNonDecisiveUnsupported re-evaluates chooseResult to honor evidenceNudgeLimit', async () => {
    const unitAtLimit: ContractUnit = {
      id: 'u1', groupId: 'g1', title: 'Check', goal: 'Complete work', brief: 'Work',
      role: 'implement', dependsOn: [], files: [], attempts: 1,
      criteria: [{
        id: 'u1.c1', text: 'Verify output', origin: 'stated', serves: [], disposition: 'judged', status: 'unshown',
        readings: [{ checkId: 'u1.k1', at: 1, probabilityUnmet: 0.5, verdict: 'unshown', outcome: 'confirm', decisionId: 'd1' }],
      }],
      status: 'checking', agentIds: [],
      checks: [makeCheck('u1.k1', 'nudge', { problems: ['unshown'], qualityProblems: [] })],
      nudges: [], fixRounds: 0, freshAgents: 0, transportRetries: 0, touchedPaths: [], usage: emptyWorkItemUsage(),
    };
    const port = fakePort((name, question) => {
      if (question.type === 'choice' && name === 'pick') return choiceAnswer(question, 'none', 0.9);
      if (question.type === 'choice' && name === 'gap') return choiceAnswer(question, 'missing_evidence', 0.7);
      if (name === 'criterion_0') return noulAnswer(0.5);
      if (name === 'unsupported_claims') return noulAnswer(0.62);
      return noulAnswer(0.05);
    });
    const outcome = await runUnitCheck({
      contract: { shape: undefined, nativeSource: undefined },
      unit: unitAtLimit,
      trigger: 'completion',
      evidence: {
        output: 'Done.',
        changedPaths: [],
        diff: '',
        omitted: [],
        commands: [],
        gates: [{ gate: 'test', passed: false, output: 'runner unverified', durationMs: 0, outcome: 'unverified', required: true }],
      },
      settings: { acceptanceStakes: 'high', evidenceNudgeLimit: 1, stallLimit: 3, maxNudgesPerUnit: 6 },
      now: 2,
      checkPort: port.port,
    });
    expect(outcome.discarded).toBe(false);
    if (!outcome.discarded) {
      expect(outcome.check.result).toBe('await-owner');
      expect(outcome.check.qualityProblems).toEqual([]);
      expect(outcome.nudge).toBeUndefined();
    }
  });

  test('ContractUnitBinding.clientOrigin flows through contractUnitSpawn and runPhase, and unitWorkItem forwards ownerEvidence', async () => {
    const origin = { program: 'goodvibes', host: 'dev.local', pid: 4242 };
    const workItem: WorkItem = {
      id: 'u1',
      title: 'Unit 1',
      task: 'Do work',
      dependsOn: [],
      contractId: 'ctr-origin-1',
      contractUnitId: 'u1',
      currentPhaseId: 'p1',
      state: 'in-phase',
      allAgentIds: [],
      visits: new Map(),
      touchedPaths: [],
      usage: emptyWorkItemUsage(),
      transportRetryCount: 0,
      createdAt: 1,
    };
    const direct = contractUnitSpawn(workItem, origin);
    expect(direct?.binding.clientOrigin).toEqual(origin);

    let capturedBinding: ContractUnitBinding | undefined;
    const phase: Phase = { id: 'p1', ordinal: 0, role: 'engineer', capacity: 1, kind: 'engineer', gate: { scope: 'off', gates: [] } };
    const workstream: Workstream = {
      id: 'g1', title: 'Group 1', schemaVersion: 1, phases: [phase], items: [workItem],
      createdAt: 1, isolation: 'shared', releasePolicy: 'reviewed-and-merged',
    };
    const fakeRecord: AgentRecord = {
      id: 'agent-origin-1', task: 'Do work', template: 'engineer', status: 'completed',
      startedAt: 1, completedAt: 2, toolCallCount: 0, fullOutput: 'done',
    } as AgentRecord;
    const runtimeBus = new RuntimeEventBus();
    const outcome = await runPhase(workstream, workItem, phase, [], {
      agentManager: {
        spawn: (_input, binding) => {
          capturedBinding = binding as ContractUnitBinding | undefined;
          return fakeRecord;
        },
        getStatus: () => fakeRecord,
        cancel: () => true,
        registerCancellationSignal: () => {},
        releaseCancellationSignal: () => {},
      },
      configManager: new ConfigManager({ configDir: '/tmp', readOnly: true }),
      runtimeBus,
      projectRoot: '/tmp',
      sessionId: 'sess-origin',
      cancellation: createCancellationRegistry(),
      contractUnitSettlement: {
        clientOrigin: () => origin,
        beforeSpawn: async () => ({ kind: 'spawn' }),
        settle: async () => 'completed',
      },
    });
    expect(outcome.agentStatus).toBe('completed');
    expect(capturedBinding?.clientOrigin).toEqual(origin);

    // unitWorkItem forwards optional ownerEvidence to buildUnitBrief.
    const contract: Contract = {
      id: 'ctr-ev-1', schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION, sessionId: 's1', origin: 'cli',
      ask: 'Review', ownerAgentId: 'owner-1', projectRoot: '/tmp', isolation: 'shared',
      goal: 'Review', criteria: [], groups: [{
        id: 'g1', title: 'G1', goal: 'G1', kind: 'work', dependsOn: [], criteria: [], unitIds: ['u1'],
        status: 'pending', checks: [], fixRounds: 0, usage: emptyWorkItemUsage(),
      }],
      units: [{
        id: 'u1', groupId: 'g1', title: 'U1', goal: 'U1', role: 'research', brief: 'Check files',
        dependsOn: [], files: [], attempts: 1, criteria: [], status: 'pending',
        route: { model: 'm', provider: 'p', reason: 'r' },
        agentIds: [], checks: [], nudges: [], fixRounds: 0, freshAgents: 0, transportRetries: 0,
        touchedPaths: [], usage: emptyWorkItemUsage(),
      }],
      shape: {
        forbids_writing: { verdict: 'yes', probability: 0.95, outcome: 'act' },
        forbids_delegation: { verdict: 'no', probability: 0.05, outcome: 'act' },
        needs_clarification: { verdict: 'no', probability: 0.05, outcome: 'act' },
        requests_parallel_agents: { verdict: 'no', probability: 0.05, outcome: 'act' },
      } as unknown as Contract['shape'],
      status: 'running', checks: [], fixRounds: 0, escalations: [], decisions: [],
      usage: emptyWorkItemUsage(), judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
      plannerAgentIds: [], createdAt: 1,
    };
    const withEvidence = unitWorkItem(contract, contract.groups[0]!, contract.units[0]!, 'OWNER_EVIDENCE_MARKER');
    const withoutEvidence = unitWorkItem(contract, contract.groups[0]!, contract.units[0]!);
    expect(withEvidence.task).toContain('OWNER_EVIDENCE_MARKER');
    expect(withoutEvidence.task).not.toContain('OWNER_EVIDENCE_MARKER');
  });

  test('interruptible defuses a losing pending promise that rejects after abort', async () => {
    const ac = new AbortController();
    let rejectWork!: (err: Error) => void;
    const work = new Promise<string>((_resolve, reject) => { rejectWork = reject; });
    const raced = interruptible(work, ac.signal);
    const abortReason = new Error('caller aborted');
    ac.abort(abortReason);
    await expect(raced).rejects.toBe(abortReason);
    // Rejecting the losing promise after abort must not produce an unhandled rejection.
    rejectWork(new Error('late network error'));
    await Promise.resolve();
  });

  test('collectPlatformBatteryAccuracyFloors includes errorsJudgmentRegistry and composeJudgment().statisticalDrift() enforces battery floors by default', async () => {
    expect(errorsJudgmentRegistry.list().some((d) => d.name === failureReading.name)).toBe(true);
    const floors = collectPlatformBatteryAccuracyFloors();
    expect(floors.get(failureReading.name)).toBe(failureReading.accuracyFloor);

    const stateRoot = mkdtempSync(join(tmpdir(), 'gv-d2-drift-floors-'));
    tempDirs.push(stateRoot);
    const disposal = createAsyncDisposalScope('test-drift-floors');
    const services = composeJudgment({
      stateRoot,
      disposal: disposal.registry,
      startDriftMonitor: false,
      config: {
        get(key: string) {
          if (key === 'judgment.policy') return 'Hybrid';
          if (key === 'judgment.keySource') return 'none';
          if (key === 'judgment.endpoint') return 'http://127.0.0.1:9/v1';
          if (key === 'judgment.model') return 'fixture-model';
          return undefined;
        },
      },
      secrets: { get: async () => null },
      env: {},
    });
    try {
      // Seed 6 ground-truth checks for failureReading with 0% accuracy (well below its accuracyFloor).
      for (let i = 0; i < 6; i += 1) {
        services.decisionLog.recordWithNotes({
          status: 'answered',
          at: isoTime(new Date(1_000 + i)),
          context: {
            site: 'test.drift',
            battery: failureReading.name,
            batteryVersion: failureReading.version,
          },
          requestedModel: 'fixture-model',
          model: 'fixture-model',
          questions: {},
          answers: {},
          usage: { inputTokens: 1, outputTokens: 1 },
          latencyMs: 1,
          requestId: undefined,
        }, [{
          kind: 'truth',
          truth: {
            source: 'outcome',
            checks: [{
              fixture: 'live:test',
              aspect: 'category',
              expected: 'transient',
              got: 'permanent',
              correct: false,
              signal: 0.9,
              outcome: 'act',
              answers: ['transient', 'permanent'],
            }],
          },
        }]);
      }
      const defaultReport = services.statisticalDrift!();
      expect(defaultReport.drifted).toBe(true);
      expect(defaultReport.findings.some((f) => f.battery === failureReading.name && f.kind === 'accuracy-below-floor')).toBe(true);

      // Control: caller-provided empty accuracyFloors overrides the default platform floors.
      const overriddenReport = services.statisticalDrift!({ accuracyFloors: {} });
      expect(overriddenReport.findings.some((f) => f.battery === failureReading.name && f.kind === 'accuracy-below-floor')).toBe(false);
    } finally {
      await disposal.dispose();
    }
  });

  test('installJudgmentPort deduplicates alongside entries and aborts replaced installation; retire/restore clean all entries', () => {
    const saved = installJudgmentPort(undefined);
    const portA = fakePort(() => noulAnswer(0.1)).port;
    const portB = fakePort(() => noulAnswer(0.2)).port;
    try {
      installJudgmentPort(portA, { alongside: true });
      const firstInstallA = judgmentPortInstallation('test.dedup.first');
      expect(firstInstallA.signal.aborted).toBe(false);

      installJudgmentPort(portB, { alongside: true });
      // Re-installing portA alongside must deduplicate and abort the earlier alongside entry for portA.
      installJudgmentPort(portA, { alongside: true });
      expect(firstInstallA.signal.aborted).toBe(true);
      const secondInstallA = judgmentPortInstallation('test.dedup.second');
      expect(secondInstallA.signal.aborted).toBe(false);

      // Retiring portA removes it completely and hands over to portB; second installation's signal aborts.
      restoreJudgmentPort(portA, undefined);
      expect(secondInstallA.signal.aborted).toBe(true);
      expect(judgmentPort('test.dedup.after-restore')).toBe(portB);
    } finally {
      retireJudgmentPort(portB);
      installJudgmentPort(saved);
    }
  });

  test('runUnitCheck drops stale evidenceDigest when unlocalizedNonDecisiveUnsupported clears unshown or promotes pass', async () => {
    const makeUnit = (): ContractUnit => ({
      id: 'u1', groupId: 'g1', title: 'Check', goal: 'Complete work', brief: 'Work',
      role: 'research', dependsOn: [], files: [], attempts: 1,
      criteria: [{ id: 'u1.c1', text: 'Deliver answer', origin: 'stated', serves: [], disposition: 'judged', status: 'unread', readings: [] }],
      status: 'checking', agentIds: [], checks: [], nudges: [], fixRounds: 0, freshAgents: 0, transportRetries: 0, touchedPaths: [], usage: emptyWorkItemUsage(),
    });
    const evidence = {
      output: 'Complete analysis without unsupported claims.',
      changedPaths: [],
      diff: '',
      omitted: [],
      commands: [],
    };
    const settings = { acceptanceStakes: 'high' as const, evidenceNudgeLimit: 2, stallLimit: 3, maxNudgesPerUnit: 6 };
    const nativeSource = {
      sourceId: 'src-1',
      sourceRevision: '1',
      inputRevision: 'rev-1',
      criteriaId: 'crit-1',
      criteriaRevision: '1',
      goal: 'Complete work',
      criteria: ['Deliver answer'],
    };
    const nativeInput = {
      contract: { nativeSource } as unknown as Contract,
      services: {} as NonNullable<Parameters<typeof runUnitCheck>[0]['native']>['services'],
    };

    // 1. Promoted pass: unsupported_claims was the only unshown item -> evidenceDigest must NOT leak onto passing check.
    const log1 = new SqliteDecisionLog(':memory:');
    try {
      const port1 = withDecisionLog(fakePort((name, question) => {
        if (question.type === 'choice') return choiceAnswer(question, 'none', 0.9);
        if (name === 'unsupported_claims') return noulAnswer(0.62);
        return noulAnswer(0.05);
      }).port, log1);
      const promoted = await runUnitCheck({
        contract: { shape: undefined, nativeSource },
        unit: makeUnit(),
        trigger: 'completion',
        evidence,
        settings,
        now: 1,
        checkPort: port1,
        native: nativeInput,
      });
      expect(promoted.discarded).toBe(false);
      if (!promoted.discarded) {
        expect(promoted.check.result).toBe('pass');
        expect(promoted.check.evidenceDigest).toBeUndefined();
      }
    } finally {
      log1[Symbol.dispose]();
    }

    // 2. Non-pass with unmet criterion (no remaining unshown problem) -> stale evidenceDigest must be dropped.
    const log2 = new SqliteDecisionLog(':memory:');
    try {
      const port2 = withDecisionLog(fakePort((name, question) => {
        if (question.type === 'choice' && name === 'pick') return choiceAnswer(question, 'none', 0.9);
        if (question.type === 'choice' && name === 'gap') return choiceAnswer(question, 'partial', 0.7);
        if (name === 'criterion_0') return noulAnswer(0.85);
        if (name === 'unsupported_claims') return noulAnswer(0.62);
        return noulAnswer(0.05);
      }).port, log2);
      const unmetOnly = await runUnitCheck({
        contract: { shape: undefined, nativeSource },
        unit: makeUnit(),
        trigger: 'completion',
        evidence,
        settings,
        now: 2,
        checkPort: port2,
        native: nativeInput,
      });
      expect(unmetOnly.discarded).toBe(false);
      if (!unmetOnly.discarded) {
        expect(unmetOnly.check.result).toBe('nudge');
        expect(unmetOnly.check.problems).not.toContain('unshown');
        expect(unmetOnly.check.evidenceDigest).toBeUndefined();
      }
    } finally {
      log2[Symbol.dispose]();
    }

    // 3. Control: non-pass that still has a real unshown problem (unverified required gate) keeps evidenceDigest.
    const log3 = new SqliteDecisionLog(':memory:');
    try {
      const port3 = withDecisionLog(fakePort((name, question) => {
        if (question.type === 'choice' && name === 'pick') return choiceAnswer(question, 'none', 0.9);
        if (question.type === 'choice' && name === 'gap') return choiceAnswer(question, 'missing_evidence', 0.7);
        if (name === 'unsupported_claims') return noulAnswer(0.62);
        return noulAnswer(0.05);
      }).port, log3);
      const stillUnshown = await runUnitCheck({
        contract: { shape: undefined, nativeSource },
        unit: makeUnit(),
        trigger: 'completion',
        evidence: {
          ...evidence,
          gates: [{ gate: 'test', passed: false, output: 'runner unverified', durationMs: 0, outcome: 'unverified', required: true }],
        },
        settings,
        now: 3,
        checkPort: port3,
        native: nativeInput,
      });
      expect(stillUnshown.discarded).toBe(false);
      if (!stillUnshown.discarded) {
        expect(stillUnshown.check.result).toBe('nudge');
        expect(stillUnshown.check.problems).toContain('unshown');
        expect(stillUnshown.check.evidenceDigest).toBeDefined();
      }
    } finally {
      log3[Symbol.dispose]();
    }
  });

  test('computeStatisticalDrift resolveFloor ignores prototype-chain and non-finite accuracy floors while enforcing own finite floors', () => {
    const makeEntries = (battery: string) =>
      Array.from({ length: 6 }, (_, i) => ({
        id: `d-${battery}-${i}` as DecisionId,
        status: 'answered' as const,
        at: isoTime(new Date(2_000 + i)),
        context: { site: 'test.floor', battery, batteryVersion: 1 },
        requestedModel: 'fixture-model',
        model: 'fixture-model',
        questions: {},
        answers: {},
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 1,
        requestId: undefined,
        notes: [{
          kind: 'truth' as const,
          at: isoTime(new Date(2_000 + i)),
          truth: {
            source: 'outcome' as const,
            checks: [{
              fixture: `f-${i}`,
              aspect: 'a',
              expected: 'yes',
              got: i === 0 ? 'yes' : 'no',
              correct: i === 0,
              signal: 0.2,
              outcome: 'act' as const,
              answers: ['yes', 'no'],
            }],
          },
        }],
      }));

    // Prototype-inherited numeric floor and Object.prototype keys must be ignored.
    const inheritedFloors = Object.create({ protoBattery: 0.95 }) as Record<string, number>;
    const protoReport = computeStatisticalDrift(
      [...makeEntries('protoBattery'), ...makeEntries('toString')],
      { accuracyFloors: inheritedFloors, minTruthChecks: 5 },
    );
    expect(protoReport.findings.some((f) => f.kind === 'accuracy-below-floor')).toBe(false);

    // Non-finite floor values must be ignored.
    const nonFiniteReport = computeStatisticalDrift(
      makeEntries('infBattery'),
      { accuracyFloors: { infBattery: Number.POSITIVE_INFINITY }, minTruthChecks: 5 },
    );
    expect(nonFiniteReport.findings.some((f) => f.kind === 'accuracy-below-floor')).toBe(false);

    // Control: own finite floor triggers accuracy-below-floor.
    const ownReport = computeStatisticalDrift(
      makeEntries('ownBattery'),
      { accuracyFloors: { ownBattery: 0.9 }, minTruthChecks: 5 },
    );
    expect(ownReport.findings.some((f) => f.battery === 'ownBattery' && f.kind === 'accuracy-below-floor')).toBe(true);
  });

  test('R5 Track A: task tool ownSessionOnly isolates handoffs, depend, and acknowledge without disclosing foreign sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r5-task-own-'));
    tempDirs.push(dir);
    const registry = new CrossSessionTaskRegistry(join(dir, 'tasks.json'));
    const now = Date.now();
    registry.linkTask({ sessionId: 'sess-a', taskId: 't-a', title: 'A task', status: 'queued', createdAt: now, updatedAt: now });
    registry.linkTask({ sessionId: 'sess-b', taskId: 't-b', title: 'B task', status: 'queued', createdAt: now, updatedAt: now });
    registry.linkTask({ sessionId: 'sess-b', taskId: 't-b2', title: 'B2 task', status: 'queued', createdAt: now, updatedAt: now });
    registry.linkTask({ sessionId: 'sess-c', taskId: 't-c', title: 'C task', status: 'queued', createdAt: now, updatedAt: now });
    registry.linkTask({ sessionId: LEGACY_TASK_NAMESPACE, taskId: 't-legacy', title: 'Legacy task', status: 'queued', createdAt: now, updatedAt: now });

    const foreignHandoff = registry.initiateHandoff({ sessionId: 'sess-b', taskId: 't-b' }, 'sess-b', 'sess-c', 'private');
    const ownHandoff = registry.initiateHandoff({ sessionId: 'sess-b', taskId: 't-b2' }, 'sess-b', 'sess-a', 'for A');
    expect(foreignHandoff.ok).toBe(true);
    expect(ownHandoff.ok).toBe(true);

    const taskToolA = createTaskTool(registry, { resolveSessionId: () => 'sess-a', ownSessionOnly: true });

    // mode=handoffs filters out handoffs that neither originate from nor target sess-a.
    const handoffsRes = await taskToolA.execute({ mode: 'handoffs' });
    expect(handoffsRes.success).toBe(true);
    const handoffsPayload = JSON.parse(handoffsRes.output!) as { handoffs: Array<{ handoffId: string }> };
    expect(handoffsPayload.handoffs.map((h) => h.handoffId)).toEqual([ownHandoff.handoffId!]);

    // mode=depend rejects foreign dependsOnSessionId, but allows own session and LEGACY_TASK_NAMESPACE.
    const foreignDep = await taskToolA.execute({ mode: 'depend', taskId: 't-a', dependsOnSessionId: 'sess-b', dependsOnTaskId: 't-b' });
    expect(foreignDep.success).toBe(false);
    const legacyDep = await taskToolA.execute({ mode: 'depend', taskId: 't-a', dependsOnSessionId: LEGACY_TASK_NAMESPACE, dependsOnTaskId: 't-legacy' });
    expect(legacyDep.success).toBe(true);

    // mode=acknowledge on foreign handoff returns generic Unknown handoff without disclosing sess-c.
    const ackForeign = await taskToolA.execute({ mode: 'acknowledge', handoffId: foreignHandoff.handoffId! });
    expect(ackForeign.success).toBe(false);
    expect(ackForeign.error).toContain(`Unknown handoff: ${foreignHandoff.handoffId!}`);
    expect(ackForeign.error).not.toContain('sess-c');
  });

  test('R5 Track A: redactSensitiveDataAsync fails closed on malformed quoted input while preserving assertCurrent errors', async () => {
    const malformed = 'token="unterminated-secret-value';
    expect(await redactSensitiveDataAsync(malformed)).toBe('[REDACTED]');
    await expect(
      redactSensitiveDataAsync(malformed, { assertCurrent: () => { throw new Error('context stale'); } }),
    ).rejects.toThrow('context stale');
  });

  test('R6 Track A [H3]: UserAuthManager protects owner and last full admin and enforces bootstrap and scope checks on settings authority', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-h3-auth-'));
    tempDirs.push(dir);
    const bootstrapFilePath = join(dir, 'users.json');
    const bootstrapCredentialPath = join(dir, 'bootstrap-credential.txt');
    const auth = new UserAuthManager({
      bootstrapFilePath,
      bootstrapCredentialPath,
      scryptParams: { N: 1024, r: 8, p: 1 },
    });
    const ownerName = auth.ownerUsername()!;
    expect(ownerName).toBeTruthy();

    // Add a narrowed admin and a second full admin.
    auth.addUser('narrow-admin', 'password1234', ['admin'], ['read']);
    auth.addUser('full-admin-2', 'password1234', ['admin']);

    // 1. Owner cannot be deleted or have scopes narrowed even when another full admin exists.
    expect(() => auth.deleteUser(ownerName)).toThrow(/owner/i);
    expect(() => auth.setUserScopes(ownerName, ['read'])).toThrow(/owner/i);

    // 2. Settings authority requires full scopes (narrowed admin is rejected).
    const narrowAuth = await auth.authenticate('narrow-admin', 'password1234');
    expect(narrowAuth).not.toBeNull();
    const narrowSession = auth.createSession('narrow-admin');
    expect(auth.captureSettingsAuthority(narrowSession.token)).toBeNull();

    // 3. Bootstrap session settings authority enforces bootstrap-credential liveness.
    const bootCred = auth.createSession(ownerName, { viaBootstrapCredential: true });
    const captured = auth.captureSettingsAuthority(bootCred.token);
    expect(captured).not.toBeNull();
    rmSync(bootstrapCredentialPath, { force: true });
    expect(() => auth.assertSettingsAuthorityCurrent(captured!)).toThrow(SettingsAuthorityUnavailableError);
    expect(auth.captureSettingsAuthority(bootCred.token)).toBeNull();

    // 4. Last full admin cannot be deleted or narrowed when only a narrowed admin remains (non-owner store).
    const dir2 = mkdtempSync(join(tmpdir(), 'gv-r6-h3-lastadmin-'));
    tempDirs.push(dir2);
    const auth2 = new UserAuthManager({
      bootstrapFilePath: join(dir2, 'users.json'),
      bootstrapCredentialPath: join(dir2, 'bootstrap-credential.txt'),
      scryptParams: { N: 1024, r: 8, p: 1 },
      users: [
        { username: 'scoped-only', passwordHash: 'x', roles: ['admin'], scopes: ['read'], owner: true },
        { username: 'sole-full', passwordHash: 'x', roles: ['admin'] },
      ],
    });
    expect(() => auth2.deleteUser('sole-full')).toThrow(/last full admin/i);
    expect(() => auth2.setUserScopes('sole-full', ['read'])).toThrow(/last full admin/i);
  });

  test('R6 Track A [H4, H5, L2]: task cross-conversation handoff/show isolation, remote artifact project/pool isolation, and work-plan perConversation counts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-h4h5l2-'));
    tempDirs.push(dir);

    // H4: task tool ownSessionOnly refuses cross-conversation handoff and filters foreign dependencies in show.
    const taskReg = new CrossSessionTaskRegistry(join(dir, 'tasks.json'));
    const now = Date.now();
    taskReg.linkTask({ sessionId: 'sess-a', taskId: 'ta', title: 'Task A', status: 'queued', createdAt: now, updatedAt: now });
    taskReg.linkTask({ sessionId: 'sess-b', taskId: 'tb', title: 'Task B', status: 'queued', createdAt: now, updatedAt: now });
    taskReg.linkTask({ sessionId: LEGACY_TASK_NAMESPACE, taskId: 'tleg', title: 'Legacy', status: 'queued', createdAt: now, updatedAt: now });
    // Link legacy task to foreign sess-b task.
    taskReg.linkTask(taskReg.getRef(LEGACY_TASK_NAMESPACE, 'tleg')!, { sessionId: 'sess-b', taskId: 'tb' });
    const taskToolA = createTaskTool(taskReg, { resolveSessionId: () => 'sess-a', ownSessionOnly: true });
    const badHandoff = await taskToolA.execute({ mode: 'handoff', taskId: 'ta', toSessionId: 'sess-b' });
    expect(badHandoff.success).toBe(false);
    const showLegacy = await taskToolA.execute({ mode: 'show', sessionId: LEGACY_TASK_NAMESPACE, taskId: 'tleg' });
    expect(showLegacy.success).toBe(true);
    const showPayload = JSON.parse(showLegacy.output!) as { dependencies: Array<{ sessionId: string }>; dependents: Array<{ sessionId: string }> };
    expect(showPayload.dependencies.some((d) => d.sessionId === 'sess-b')).toBe(false);
    expect(showPayload.dependents.some((d) => d.sessionId === 'sess-b')).toBe(false);

    // H5: remote tool enforces project scoping on import-artifact and wraps pools with poolHere.
    const projA = join(dir, 'proj-a');
    const projB = join(dir, 'proj-b');
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    const fakeAgentManager = { getStatus: () => null, list: () => [] } as unknown as ConstructorParameters<typeof RemoteRunnerRegistry>[0];
    const remoteReg = new RemoteRunnerRegistry(fakeAgentManager, projA);
    const contractA = {
      id: 'c-a', runnerId: 'runner-a', label: 'A', template: 'worker', sourceTransport: 'acp' as const,
      trustClass: 'self-hosted-acp' as const, workspaceRoot: projA, createdAt: now, lastUpdatedAt: now,
      capabilityCeiling: { allowedTools: ['read'], capabilityCeilingTools: ['read'], writeScope: [], executionProtocol: 'gather-plan-apply' as const, reviewMode: 'none' as const, communicationLane: 'direct' as const, orchestrationDepth: 1, successCriteria: [], requiredEvidence: [] },
    };
    const contractB = { ...contractA, id: 'c-b', runnerId: 'runner-b', label: 'B', trustClass: 'local-daemon' as const, workspaceRoot: projB };
    remoteReg.registerContract(contractA);
    remoteReg.registerContract(contractB);
    remoteReg.createPool({ id: 'shared-pool', label: 'Shared' });
    remoteReg.assignRunnerToPool('shared-pool', 'runner-b');

    const remoteToolA = createRemoteTool(remoteReg, { onlyProject: projA, importRoot: projA });
    const dupPool = await remoteToolA.execute({ mode: 'create-pool', poolId: 'shared-pool' });
    expect(dupPool.success).toBe(false);
    expect(dupPool.error).toContain('0 runner(s)');
    const assignRes = await remoteToolA.execute({ mode: 'assign', poolId: 'shared-pool', runnerId: 'runner-a' });
    expect(assignRes.success).toBe(true);
    const assignBody = JSON.parse(assignRes.output!) as { pool: { runnerIds: string[] } };
    expect(assignBody.pool.runnerIds).toEqual(['runner-a']);
    const unassignRes = await remoteToolA.execute({ mode: 'unassign', poolId: 'shared-pool', runnerId: 'runner-a' });
    expect(unassignRes.success).toBe(true);
    expect((JSON.parse(unassignRes.output!) as { runnerIds: string[] }).runnerIds).toEqual([]);

    // Foreign workspace artifact import is refused.
    const foreignArtPath = join(projA, 'foreign-art.json');
    writeFileSync(foreignArtPath, JSON.stringify({
      id: 'art-b', runnerId: 'runner-b', createdAt: now, runnerContract: contractB,
      task: { task: 'do b', status: 'completed', output: 'ok', startedAt: now, completedAt: now },
      evidence: { filesModified: [], verificationResults: [], summary: 'ok' },
      knowledgeInjections: [],
    }));
    const importForeign = await remoteToolA.execute({ mode: 'import-artifact', path: 'foreign-art.json' });
    expect(importForeign.success).toBe(false);

    // L2: work_plan perConversation does not leak global project counts on add/update/set_status/remove.
    const tasksState = [
      { taskId: 'other-1', projectId: 'p', knowledgeSpaceId: 'k', title: 'Other conv', status: 'pending' as const, order: 0, tags: [], linkedArtifactIds: [], linkedSourceIds: [], linkedNodeIds: [], createdAt: now, updatedAt: now, sessionId: 'sess-other' },
    ];
    const mockStore: WorkPlanToolStore = {
      snapshot: async () => ({
        ok: true, projectId: 'p', knowledgeSpaceId: 'k', workPlanId: 'wp', revision: 1, updatedAt: now,
        tasks: [...tasksState],
        counts: { total: tasksState.length, pending: tasksState.length, in_progress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 },
      }),
      add: async (title, opts) => {
        const t = { taskId: 'mine-1', projectId: 'p', knowledgeSpaceId: 'k', title, status: 'pending' as const, order: 1, tags: [], linkedArtifactIds: [], linkedSourceIds: [], linkedNodeIds: [], createdAt: now, updatedAt: now, sessionId: opts?.sessionId };
        tasksState.push(t as unknown as typeof tasksState[number]);
        return { ok: true, projectId: 'p', knowledgeSpaceId: 'k', workPlanId: 'wp', changed: true, updatedAt: now, task: t, revision: 2, counts: { total: 2, pending: 2, in_progress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 } };
      },
      update: async () => { throw new Error('unused'); },
      setStatus: async () => { throw new Error('unused'); },
      remove: async () => { throw new Error('unused'); },
      clearCompleted: async () => { throw new Error('unused'); },
    };
    const wpTool = createWorkPlanTool(mockStore, { resolveSessionId: () => 'sess-mine', perConversation: true });
    const addRes = await wpTool.execute({ action: 'add', title: 'My item' });
    expect(addRes.success).toBe(true);
    const addBody = JSON.parse(addRes.output!) as { plan: string };
    expect(addBody.plan).toContain('1 item');
    expect(addBody.plan).not.toContain('2 items');
  });

  test('R6 Track A [M1, M2, M3]: skills root stops before HOME/tmp, redactStructuredDataAsync sibling sensitivity & writable descriptors, and harness output/line caps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r6-m1m2m3-'));
    tempDirs.push(dir);

    // M2: resolveSkillRoots keeps $HOME/.agents/skills as global and does not walk into /tmp.
    const fakeHome = join(dir, 'home');
    const subProj = join(fakeHome, 'work', 'app');
    mkdirSync(join(fakeHome, '.agents', 'skills'), { recursive: true });
    mkdirSync(subProj, { recursive: true });
    const roots = resolveSkillRoots({ workingDirectory: subProj, homeDirectory: fakeHome }, 'tui');
    const homeAgentsRoot = roots.find((r) => r.directory === join(fakeHome, '.agents', 'skills'));
    expect(homeAgentsRoot?.origin).toBe('global');

    // M3: redactStructuredDataAsync redacts sibling secret/profile values and produces writable/configurable properties.
    const redacted = await redactStructuredDataAsync(
      { key: 'api_key', value: 'my-raw-secret-value', secret: true },
      { purpose: 'redaction' },
    ) as Record<string, unknown>;
    expect(redacted['value']).toBe('[REDACTED]');
    const desc = Object.getOwnPropertyDescriptor(redacted, 'value');
    expect(desc?.writable).toBe(true);
    expect(desc?.configurable).toBe(true);

    // M1: ClaudeHarnessSession caps accumulated turn output at 64_000 chars.
    let claudeStdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const claudeStdout = new ReadableStream<Uint8Array>({ start(c) { claudeStdoutCtrl = c; } });
    const claudeEnc = new TextEncoder();
    let claudeExitResolve!: (code: number) => void;
    const claudeExited = new Promise<number>((r) => { claudeExitResolve = r; });
    const claudeSession = new ClaudeHarnessSession(
      { id: 'claude-code', agentId: 'claude-code', title: 'Claude', transport: 'claude-cli', binaryPath: '/bin/claude', args: [], available: true },
      { harness: { id: 'claude-code', agentId: 'claude-code', title: 'Claude', transport: 'claude-cli', binaryPath: '/bin/claude', args: [], available: true }, cwd: dir },
      {
        spawn: () => ({
          pid: 99990,
          stdin: {
            write(chunk: string | Uint8Array) {
              const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              for (const line of text.split('\n').filter(Boolean)) {
                const msg = JSON.parse(line) as { type?: string; request_id?: string };
                if (msg.type === 'control_request' && msg.request_id) {
                  claudeStdoutCtrl.enqueue(claudeEnc.encode(`${JSON.stringify({
                    type: 'control_response',
                    response: { subtype: 'success', request_id: msg.request_id, response: {} },
                  })}\n`));
                  continue;
                }
                if (msg.type === 'user') {
                  claudeStdoutCtrl.enqueue(claudeEnc.encode(`${JSON.stringify({
                    type: 'stream_event',
                    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'A'.repeat(70_000) } },
                  })}\n`));
                  claudeStdoutCtrl.enqueue(claudeEnc.encode(`${JSON.stringify({
                    type: 'result',
                    subtype: 'end_turn',
                    result: 'A'.repeat(70_000),
                  })}\n`));
                }
              }
              return 1;
            },
            flush() { return 0; },
            end() { return 0; },
          },
          stdout: claudeStdout,
          stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
          exited: claudeExited,
          kill() { try { claudeStdoutCtrl.close(); } catch {} claudeExitResolve(0); },
        } as unknown as ReturnType<typeof Bun.spawn>),
      },
    );
    await claudeSession.initialize();
    const turn = await claudeSession.prompt('hi');
    expect(turn.output.length).toBeLessThan(65_000);
    expect(turn.output).toContain('[output truncated at 64000 characters]');
    await claudeSession.stop();

    // H2/M1: AcpBridgeHarnessSession maps delete/move to file-change and enforces MAX_ACP_NDJSON_LINE_CHARS.
    const seenKinds: string[] = [];
    let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
    const enc = new TextEncoder();
    let exitResolve!: (code: number) => void;
    const exited = new Promise<number>((r) => { exitResolve = r; });
    const acpHarness = { id: 'acp' as const, agentId: 'acp', title: 'ACP CLI', transport: 'acp' as const, binaryPath: '/bin/cursor-agent', args: ['acp'], available: true };
    const acpSession = new AcpBridgeHarnessSession(
      acpHarness,
      {
        harness: acpHarness,
        cwd: dir,
        approvalHandler: async (req) => {
          seenKinds.push(req.kind);
          return { approved: false, reason: 'deny' };
        },
      },
      {
        spawn: () => ({
          pid: 1,
          stdin: {
            write: (chunk: string) => {
              const msg = JSON.parse(chunk.trim()) as { id?: number; method?: string };
              if (msg.method === 'initialize') {
                stdoutCtrl.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`));
              } else if (msg.method === 'session/new') {
                stdoutCtrl.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-s1' } })}\n`));
              }
            },
          },
          stdout,
          stderr: null,
          exited,
          kill: () => { exitResolve(0); },
        } as unknown as ReturnType<typeof Bun.spawn>),
      },
    );
    await acpSession.initialize();
    void acpSession.prompt('test').catch(() => {});
    // Send ACP permission requests with kind=delete and kind=move -> must map to 'file-change'.
    const opts = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
    stdoutCtrl.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: 901, method: 'session/request_permission', params: { toolCall: { toolCallId: 'tc1', kind: 'delete', title: 'rm file', rawInput: { path: 'a.txt' } }, options: opts } })}\n`));
    stdoutCtrl.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: 902, method: 'session/request_permission', params: { toolCall: { toolCallId: 'tc2', kind: 'move', title: 'mv file', rawInput: { path: 'b.txt' } }, options: opts } })}\n`));
    // Wait a microtask turn for both requests to be dispatched, then send an oversized NDJSON line.
    await Promise.resolve();
    await Promise.resolve();
    expect(seenKinds).toEqual(['file-change', 'file-change']);
    stdoutCtrl.enqueue(enc.encode('x'.repeat(MAX_ACP_NDJSON_LINE_CHARS + 16)));
    await Promise.resolve();
    await Promise.resolve();
    expect(acpSession.snapshot().state).toBe('failed');
    await acpSession.stop();
  });

  test('R7 Track A [H2, M6, M7, m9, m12, m13]: work_plan prefix isolation & reclaimedTaskIds, async redaction contexts, opencode/bridge output cap & turnAbort, task withdraw/depend isolation, skills roots & nested project, and user-auth scope drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r7-track-a-'));
    tempDirs.push(dir);
    const now = Date.now();

    // H2: work_plan perConversation prefix resolution isolates foreign items without disclosing existence
    // and reports this conversation's reclaimedTaskIds using pre-mutation visible IDs.
    const wpTasks = [
      { taskId: 'foreign-abc1', projectId: 'p', knowledgeSpaceId: 'k', title: 'Foreign', status: 'pending' as const, order: 0, tags: [], linkedArtifactIds: [], linkedSourceIds: [], linkedNodeIds: [], createdAt: now, updatedAt: now, sessionId: 'sess-other' },
      { taskId: 'mine-old1', projectId: 'p', knowledgeSpaceId: 'k', title: 'Mine old', status: 'done' as const, order: 1, tags: [], linkedArtifactIds: [], linkedSourceIds: [], linkedNodeIds: [], createdAt: now, updatedAt: now, sessionId: 'sess-mine' },
      { taskId: 'mine-amb1', projectId: 'p', knowledgeSpaceId: 'k', title: 'Mine amb 1', status: 'pending' as const, order: 2, tags: [], linkedArtifactIds: [], linkedSourceIds: [], linkedNodeIds: [], createdAt: now, updatedAt: now, sessionId: 'sess-mine' },
      { taskId: 'mine-amb2', projectId: 'p', knowledgeSpaceId: 'k', title: 'Mine amb 2', status: 'pending' as const, order: 3, tags: [], linkedArtifactIds: [], linkedSourceIds: [], linkedNodeIds: [], createdAt: now, updatedAt: now, sessionId: 'sess-mine' },
    ];
    const updatedIds: string[] = [];
    const wpStore: WorkPlanToolStore = {
      snapshot: async () => ({
        ok: true, projectId: 'p', knowledgeSpaceId: 'k', workPlanId: 'wp', revision: 1, updatedAt: now,
        tasks: [...wpTasks],
        counts: { total: wpTasks.length, pending: 3, in_progress: 0, blocked: 0, done: 1, failed: 0, cancelled: 0 },
      }),
      add: async (title, opts) => {
        // Reclaim both our old completed task and a foreign task to verify filtering.
        const idx = wpTasks.findIndex((t) => t.taskId === 'mine-old1');
        if (idx >= 0) wpTasks.splice(idx, 1);
        const created = { taskId: 'mine-new1', projectId: 'p', knowledgeSpaceId: 'k', title, status: 'pending' as const, order: 4, tags: [], linkedArtifactIds: [], linkedSourceIds: [], linkedNodeIds: [], createdAt: now, updatedAt: now, sessionId: opts?.sessionId };
        wpTasks.push(created as unknown as typeof wpTasks[number]);
        return {
          ok: true, projectId: 'p', knowledgeSpaceId: 'k', workPlanId: 'wp', changed: true, updatedAt: now,
          task: created, revision: 2,
          counts: { total: wpTasks.length, pending: 4, in_progress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 },
          reclaimedTaskIds: ['mine-old1', 'foreign-reclaimed'],
        };
      },
      update: async (id, patch) => {
        updatedIds.push(id);
        const target = wpTasks.find((t) => t.taskId === id);
        if (!target) throw new Error(`missing ${id}`);
        if (patch.title) target.title = patch.title;
        return { ok: true, projectId: 'p', knowledgeSpaceId: 'k', workPlanId: 'wp', changed: true, updatedAt: now, task: target, revision: 3, counts: { total: wpTasks.length, pending: 4, in_progress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 } };
      },
      setStatus: async (id) => {
        const target = wpTasks.find((t) => t.taskId === id);
        if (!target) throw new Error(`missing ${id}`);
        return { ok: true, projectId: 'p', knowledgeSpaceId: 'k', workPlanId: 'wp', changed: true, updatedAt: now, task: target, revision: 4, counts: { total: wpTasks.length, pending: 4, in_progress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 } };
      },
      remove: async (id) => {
        const idx = wpTasks.findIndex((t) => t.taskId === id);
        if (idx < 0) throw new Error(`missing ${id}`);
        const [deleted] = wpTasks.splice(idx, 1);
        return { ok: true, projectId: 'p', knowledgeSpaceId: 'k', workPlanId: 'wp', changed: true, updatedAt: now, deletedTask: deleted!, revision: 5, counts: { total: wpTasks.length, pending: 3, in_progress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 } };
      },
      clearCompleted: async () => { throw new Error('unused'); },
    };
    const wpTool = createWorkPlanTool(wpStore, { resolveSessionId: () => 'sess-mine', perConversation: true });
    // Foreign prefix returns uniform Unknown work plan item (never calls store.update or leaks existence).
    const foreignPrefixRes = await wpTool.execute({ action: 'update', id: 'foreign-', title: 'Hijack' });
    expect(foreignPrefixRes.success).toBe(false);
    expect(foreignPrefixRes.error).toBe('Unknown work plan item: foreign-');
    expect(updatedIds).toEqual([]);
    // Ambiguous visible prefix fails with ambiguity message.
    const ambRes = await wpTool.execute({ action: 'update', id: 'mine-amb', title: 'Ambiguous' });
    expect(ambRes.success).toBe(false);
    expect(ambRes.error).toContain('ambiguous');
    // Unique visible prefix resolves to full taskId before calling store.update.
    const uniqRes = await wpTool.execute({ action: 'update', id: 'mine-amb1', title: 'Renamed' });
    expect(uniqRes.success).toBe(true);
    expect(updatedIds).toEqual(['mine-amb1']);
    // add preserves this conversation's reclaimedTaskIds while excluding foreign reclaimed IDs.
    const addRes = await wpTool.execute({ action: 'add', title: 'New item' });
    expect(addRes.success).toBe(true);
    const addPayload = JSON.parse(addRes.output!) as { plan: string };
    expect(addPayload.plan).toContain('removed 1 finished item');

    // M6: redactStructuredDataAsync threads pathContexts & siblingKeyContexts into nested objects/arrays
    // even when container/leaf fields are declared 'other'.
    const asyncRedacted = await redactStructuredDataAsync(
      {
        card: { number: '4111-2222-3333-4444', expiry: '12/30' },
        payment_card: [{ number: '5555-6666-7777-8888' }],
        entry: { key: 'card', value: { number: '9999-0000-1111-2222' } },
        meta: { number: '42' },
      },
      {
        purpose: 'redaction',
        declaredFields: [
          { path: ['card'], kind: 'other' },
          { path: ['card', 'number'], kind: 'other' },
          { path: ['card', 'expiry'], kind: 'other' },
          { path: ['payment_card'], kind: 'other' },
          { path: ['payment_card', '*', 'number'], kind: 'other' },
          { path: ['entry'], kind: 'other' },
          { path: ['entry', 'key'], kind: 'other' },
          { path: ['entry', 'value'], kind: 'other' },
          { path: ['entry', 'value', 'number'], kind: 'other' },
          { path: ['meta'], kind: 'other' },
          { path: ['meta', 'number'], kind: 'other' },
        ],
      },
    ) as {
      card: { number: string; expiry: string };
      payment_card: Array<{ number: string }>;
      entry: { key: string; value: { number: string } };
      meta: { number: string };
    };
    expect(asyncRedacted.card.number).toBe('[REDACTED]');
    expect(asyncRedacted.card.expiry).toBe('[REDACTED]');
    expect(asyncRedacted.payment_card[0]?.number).toBe('[REDACTED]');
    expect(asyncRedacted.entry.value.number).toBe('[REDACTED]');
    expect(asyncRedacted.meta.number).toBe('42');

    // M7: OpenCodeHarnessSession caps output at 64_000 chars and aborts POST /message via turnAbort.signal on interrupt();
    // HostedSessionHarnessBridge caps accumulated deltas at 64_000 chars.
    const makeFakeOpenCodeProc = (): OpenCodeChildProcess => {
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>((r) => { resolveExit = r; });
      return {
        pid: 42424,
        stdout: new ReadableStream<Uint8Array<ArrayBuffer>>({ start(c) { c.close(); } }),
        stderr: new ReadableStream<Uint8Array<ArrayBuffer>>({ start(c) { c.close(); } }),
        exited,
        kill() { resolveExit(0); },
      };
    };
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const sseStream = new ReadableStream<Uint8Array>({ start(c) { sseCtrl = c; } });
    const enc = new TextEncoder();
    let msgCall = 0;
    let messageEntered!: () => void;
    const messageEnteredPromise = new Promise<void>((r) => { messageEntered = r; });
    let messageSignalAborted = false;
    const ocHarness = { id: 'opencode' as const, agentId: 'opencode', title: 'OpenCode', transport: 'opencode-http' as const, binaryPath: '/bin/opencode', args: ['serve'], available: true };
    const ocSession = createOpenCodeHarnessAdapter(
      ocHarness,
      { harness: ocHarness, cwd: dir },
      {
        spawn: () => makeFakeOpenCodeProc(),
        allocatePort: async () => 41299,
        generatePassword: () => ['r7', 'opencode', 'secret', '012345'].join('-'),
        fetch: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === '/global/health') return Response.json({ healthy: true });
          if (url.pathname === '/session' && init?.method === 'POST') return Response.json({ id: 'oc-r7' });
          if (url.pathname === '/event') return new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          if (url.pathname === '/session/oc-r7/abort') return Response.json({ ok: true });
          if (url.pathname === '/session/oc-r7/message') {
            msgCall += 1;
            if (msgCall === 1) {
              const big = 'Z'.repeat(70_000);
              sseCtrl.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc-r7', part: { id: 'p1', type: 'text', text: big } } })}\n\n`));
              return Response.json({ info: { finish: 'stop' }, parts: [{ type: 'text', text: big }] });
            }
            messageEntered();
            return await new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener('abort', () => {
                messageSignalAborted = true;
                rej(new Error('turn aborted'));
              }, { once: true });
            });
          }
          return new Response('not found', { status: 404 });
        },
      },
    );
    await ocSession.initialize();
    const bigTurn = await ocSession.prompt('produce big output');
    expect(bigTurn.output.length).toBeLessThan(65_000);
    expect(bigTurn.output).toContain('[output truncated at 64000 characters]');

    const hangTurn = ocSession.prompt('hang until interrupt');
    await messageEnteredPromise;
    await ocSession.interrupt();
    await expect(hangTurn).rejects.toThrow('turn aborted');
    expect(messageSignalAborted).toBe(true);
    await ocSession.stop();

    // Bridge accumulated cap check
    const bridgeBus = new RuntimeEventBus();
    const bridgeConv = new ConversationManager();
    const accumulatedLengths: number[] = [];
    bridgeBus.onDomain('turn', (env) => {
      if (env.payload.type === 'STREAM_DELTA') {
        accumulatedLengths.push(env.payload.accumulated.length);
      }
    });
    const fakeManager = {
      start: async () => {
        const listeners = new Set<(e: import('../platform/src/platform/harnesses/types.js').HostedHarnessEvent) => void>();
        return {
          id: 'fake-h1',
          harnessId: 'codex' as const,
          transport: 'codex-app-server' as const,
          snapshot: () => ({ id: 'fake-h1', harnessId: 'codex' as const, transport: 'codex-app-server' as const, title: 't', binaryPath: '/bin/codex', cwd: dir, state: 'idle' as const, approvalMode: 'interactive' as const, startedAt: now, turnCount: 0, maxTurns: 5 }),
          subscribe: (fn: (e: import('../platform/src/platform/harnesses/types.js').HostedHarnessEvent) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          prompt: async () => {
            for (const fn of listeners) {
              fn({ type: 'text.delta', sessionId: 'fake-h1', harnessId: 'codex', at: now, text: 'X'.repeat(40_000) });
              fn({ type: 'text.delta', sessionId: 'fake-h1', harnessId: 'codex', at: now, text: 'Y'.repeat(40_000) });
            }
            return { output: '', stopReason: 'end_turn', turnId: 't1' };
          },
          steer: () => ({ queued: false as const, reason: 'nope' }),
          interrupt: async () => true,
          stop: async () => {},
        };
      },
    } as unknown as HostedHarnessManager;
    const bridge = new HostedSessionHarnessBridge({
      sessionId: 'sess-r7-bridge',
      workspaceRoot: dir,
      conversation: bridgeConv,
      runtimeBus: bridgeBus,
      hostedHarnesses: fakeManager,
      initialHarness: 'codex',
      getPermissionMode: () => 'ask-me',
      permissionManager: { checkDetailed: async () => { throw new Error('unused'); } },
      requestApproval: async () => ({ approved: true }),
    });
    await bridge.runTurn('stream big');
    expect(Math.max(...accumulatedLengths)).toBeLessThan(65_000);
    const assistantMsg = bridgeConv.getMessagesForLLM().find((m) => m.role === 'assistant');
    expect(typeof assistantMsg?.content === 'string' && assistantMsg.content.includes('[output truncated at 64000 characters]')).toBe(true);
    await bridge.dispose();

    // m9: task tool ownSessionOnly guards withdraw against foreign handoffs and filters foreign dependencies in mode=depend.
    const taskReg = new CrossSessionTaskRegistry(join(dir, 'tasks-r7.json'));
    taskReg.linkTask({ sessionId: 'sess-a', taskId: 'ta', title: 'A', status: 'queued', createdAt: now, updatedAt: now });
    taskReg.linkTask({ sessionId: 'sess-a', taskId: 'ta2', title: 'A2', status: 'queued', createdAt: now, updatedAt: now });
    taskReg.linkTask({ sessionId: 'sess-b', taskId: 'tb', title: 'B', status: 'queued', createdAt: now, updatedAt: now });
    // Pre-existing foreign dependency on ta (e.g. from legacy/non-isolated session).
    taskReg.linkTask(taskReg.getRef('sess-a', 'ta')!, { sessionId: 'sess-b', taskId: 'tb' });
    const foreignHandoff = taskReg.initiateHandoff({ sessionId: 'sess-b', taskId: 'tb' }, 'sess-b', 'sess-a', 'from b');
    const taskToolA = createTaskTool(taskReg, { resolveSessionId: () => 'sess-a', ownSessionOnly: true });
    const withdrawForeign = await taskToolA.execute({ mode: 'withdraw', handoffId: foreignHandoff.handoffId! });
    expect(withdrawForeign.success).toBe(false);
    expect(withdrawForeign.error).toContain(`Unknown handoff: ${foreignHandoff.handoffId!}`);
    expect(withdrawForeign.error).not.toContain('sess-b');
    const dependRes = await taskToolA.execute({ mode: 'depend', taskId: 'ta', dependsOnTaskId: 'ta2' });
    expect(dependRes.success).toBe(true);
    const depPayload = JSON.parse(dependRes.output!) as { dependencies: Array<{ sessionId: string }> };
    expect(depPayload.dependencies.some((d) => d.sessionId === 'sess-b')).toBe(false);

    // m12: resolveSkillRoots without homeDirectory/git stops walking ancestors;
    // SkillLibrary projectOfSkillFile uses rightmost /.goodvibes/ or /.agents/ marker.
    const outerDir = join(dir, 'outer');
    const innerNoGit = join(outerDir, 'nested', 'leaf');
    mkdirSync(join(outerDir, '.agents', 'skills'), { recursive: true });
    mkdirSync(innerNoGit, { recursive: true });
    const noHomeRoots = resolveSkillRoots({ workingDirectory: innerNoGit }, 'tui');
    expect(noHomeRoots.some((r) => r.directory === join(outerDir, '.agents', 'skills'))).toBe(false);

    const fakeHome = join(dir, 'home-nested');
    const worktreeProj = join(fakeHome, '.goodvibes', 'worktrees', 'app');
    const skillDir = join(worktreeProj, '.agents', 'skills', 'demo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\nDo demo\n');
    const lib = new SkillLibrary({
      roots: [{ directory: join(worktreeProj, '.agents', 'skills'), origin: 'project-local' }],
      goodvibesRoot: join(fakeHome, '.goodvibes'),
    });
    const demoSkill = lib.list().find((s) => s.name === 'demo');
    expect(demoSkill?.author?.kind).toBe('other');
    expect(demoSkill?.author?.who).toBe(`the project ${worktreeProj}`);

    // m13: assertSettingsAuthorityCurrent rejects user.scopes drift after captureSettingsAuthority.
    const authDir = join(dir, 'auth-r7');
    mkdirSync(authDir, { recursive: true });
    const auth = new UserAuthManager({
      bootstrapFilePath: join(authDir, 'users.json'),
      bootstrapCredentialPath: join(authDir, 'bootstrap-credential.txt'),
      scryptParams: { N: 1024, r: 8, p: 1 },
    });
    auth.addUser('admin-scope', 'password1234', ['admin'], ['*', 'extra']);
    const sess = auth.createSession('admin-scope');
    const cap = auth.captureSettingsAuthority(sess.token);
    expect(cap).not.toBeNull();
    auth.assertSettingsAuthorityCurrent(cap!);
    // Mutating scopes while still containing '*' must still invalidate the captured authority.
    auth.setUserScopes('admin-scope', ['*']);
    expect(() => auth.assertSettingsAuthorityCurrent(cap!)).toThrow(SettingsAuthorityUnavailableError);
  });

  test('R8 Track A [H4 adapters, M5 subtree isolation, m6 exact bridge cap]: opencode patterns & ACP locations forwarding, task subtree cancel under ownSessionOnly, and exact harness-turn-bridge cap check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-track-a-'));
    tempDirs.push(dir);
    const now = Date.now();
    const enc = new TextEncoder();

    // H4 (opencode-adapter): permission event preserves `patterns` array on request.input.
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const sseStream = new ReadableStream<Uint8Array>({ start(c) { sseCtrl = c; } });
    let resolveOcApproval!: () => void;
    const ocApprovalSeen = new Promise<void>((r) => { resolveOcApproval = r; });
    let capturedOcInput: Record<string, unknown> | undefined;
    const ocHarness = { id: 'opencode' as const, agentId: 'opencode', title: 'OpenCode', transport: 'opencode-http' as const, binaryPath: '/bin/opencode', args: ['serve'], available: true };
    const ocSession = createOpenCodeHarnessAdapter(
      ocHarness,
      {
        harness: ocHarness,
        cwd: dir,
        approvalHandler: async (req) => {
          capturedOcInput = req.input;
          resolveOcApproval();
          return { approved: false, reason: 'deny' };
        },
      },
      {
        spawn: () => {
          let resolveExit!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExit = r; });
          return {
            pid: 42425,
            stdout: new ReadableStream<Uint8Array<ArrayBuffer>>({ start(c) { c.close(); } }),
            stderr: new ReadableStream<Uint8Array<ArrayBuffer>>({ start(c) { c.close(); } }),
            exited,
            kill() { resolveExit(0); },
          } satisfies OpenCodeChildProcess;
        },
        allocatePort: async () => 41301,
        generatePassword: () => ['r8', 'opencode', 'secret', '654321'].join('-'),
        fetch: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === '/global/health') return Response.json({ healthy: true });
          if (url.pathname === '/session' && init?.method === 'POST') return Response.json({ id: 'oc-r8' });
          if (url.pathname === '/event') return new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          if (url.pathname.includes('/permissions/')) return Response.json({ ok: true });
          return new Response('not found', { status: 404 });
        },
      },
    );
    await ocSession.initialize();
    sseCtrl.enqueue(enc.encode(`data: ${JSON.stringify({
      type: 'permission.updated',
      properties: {
        id: 'perm-r8-1',
        sessionID: 'oc-r8',
        type: 'edit',
        patterns: ['/proj/safe.ts', '/home/u/.goodvibes/settings.json'],
      },
    })}\n\n`));
    await ocApprovalSeen;
    expect(capturedOcInput?.['patterns']).toEqual(['/proj/safe.ts', '/home/u/.goodvibes/settings.json']);
    expect(capturedOcInput?.['pattern']).toBe('/proj/safe.ts, /home/u/.goodvibes/settings.json');
    await ocSession.stop();

    // H4 (acp-bridge-adapter): toolCall.locations forwarded into request.input without clobbering rawInput.locations.
    const acpInputs: Array<Record<string, unknown>> = [];
    let acpStdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const acpStdout = new ReadableStream<Uint8Array>({ start(c) { acpStdoutCtrl = c; } });
    let acpExitResolve!: (code: number) => void;
    const acpExited = new Promise<number>((r) => { acpExitResolve = r; });
    const acpHarness = { id: 'acp' as const, agentId: 'acp', title: 'ACP CLI', transport: 'acp' as const, binaryPath: '/bin/cursor-agent', args: ['acp'], available: true };
    const acpSession = new AcpBridgeHarnessSession(
      acpHarness,
      {
        harness: acpHarness,
        cwd: dir,
        approvalHandler: async (req) => {
          acpInputs.push(req.input);
          return { approved: false, reason: 'deny' };
        },
      },
      {
        spawn: () => ({
          pid: 2,
          stdin: {
            write: (chunk: string) => {
              const msg = JSON.parse(chunk.trim()) as { id?: number; method?: string };
              if (msg.method === 'initialize') {
                acpStdoutCtrl.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`));
              } else if (msg.method === 'session/new') {
                acpStdoutCtrl.enqueue(enc.encode(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-r8' } })}\n`));
              }
            },
          },
          stdout: acpStdout,
          stderr: null,
          exited: acpExited,
          kill: () => { acpExitResolve(0); },
        } as unknown as ReturnType<typeof Bun.spawn>),
      },
    );
    await acpSession.initialize();
    void acpSession.prompt('test').catch(() => {});
    const acpOpts = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }];
    acpStdoutCtrl.enqueue(enc.encode(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 910,
      method: 'session/request_permission',
      params: {
        toolCall: {
          toolCallId: 'tc-r8-1',
          kind: 'edit',
          title: 'edit file',
          rawInput: {},
          locations: [{ path: '/home/u/.goodvibes/settings.json' }],
        },
        options: acpOpts,
      },
    })}\n`));
    acpStdoutCtrl.enqueue(enc.encode(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 911,
      method: 'session/request_permission',
      params: {
        toolCall: {
          toolCallId: 'tc-r8-2',
          kind: 'edit',
          title: 'edit file with raw locations',
          rawInput: { locations: [{ path: '/proj/raw.ts' }] },
          locations: [{ path: '/proj/outer.ts' }],
        },
        options: acpOpts,
      },
    })}\n`));
    await Promise.resolve();
    await Promise.resolve();
    expect(acpInputs).toHaveLength(2);
    expect(acpInputs[0]?.['locations']).toEqual([{ path: '/home/u/.goodvibes/settings.json' }]);
    expect(acpInputs[1]?.['locations']).toEqual([{ path: '/proj/raw.ts' }]);
    await acpSession.stop();

    // M5: task cancel scope='subtree' under ownSessionOnly=true skips cross-session reverse dependents.
    const taskReg = new CrossSessionTaskRegistry(join(dir, 'tasks-r8.json'));
    taskReg.linkTask({ sessionId: 'sess-a', taskId: 'root', title: 'Root', status: 'queued', createdAt: now, updatedAt: now });
    taskReg.linkTask({ sessionId: 'sess-a', taskId: 'child-a', title: 'Child A', status: 'queued', createdAt: now, updatedAt: now }, { sessionId: 'sess-a', taskId: 'root' });
    taskReg.linkTask({ sessionId: 'sess-b', taskId: 'child-b', title: 'Child B', status: 'queued', createdAt: now, updatedAt: now }, { sessionId: 'sess-a', taskId: 'root' });
    taskReg.linkTask({ sessionId: 'sess-b', taskId: 'grand-b', title: 'Grand B', status: 'queued', createdAt: now, updatedAt: now }, { sessionId: 'sess-b', taskId: 'child-b' });

    const isolatedTaskTool = createTaskTool(taskReg, { resolveSessionId: () => 'sess-a', ownSessionOnly: true });
    const cancelIsolated = await isolatedTaskTool.execute({ mode: 'cancel', taskId: 'root', scope: 'subtree' });
    expect(cancelIsolated.success).toBe(true);
    const cancelIsolatedPayload = JSON.parse(cancelIsolated.output!) as {
      cancelled: Array<{ sessionId: string; taskId: string }>;
      skipped: Array<{ sessionId: string; taskId: string }>;
    };
    expect(cancelIsolatedPayload.cancelled.map((entry) => `${entry.sessionId}:${entry.taskId}`)).toEqual(['sess-a:root', 'sess-a:child-a']);
    expect(cancelIsolatedPayload.skipped).toEqual([]);
    expect(taskReg.getRef('sess-a', 'root')?.status).toBe('cancelled');
    expect(taskReg.getRef('sess-a', 'child-a')?.status).toBe('cancelled');
    expect(taskReg.getRef('sess-b', 'child-b')?.status).toBe('queued');
    expect(taskReg.getRef('sess-b', 'grand-b')?.status).toBe('queued');

    // Control: without ownSessionOnly, subtree cancel still propagates across sessions.
    const sharedReg = new CrossSessionTaskRegistry(join(dir, 'tasks-r8-shared.json'));
    sharedReg.linkTask({ sessionId: 'sess-a', taskId: 'root', title: 'Root', status: 'queued', createdAt: now, updatedAt: now });
    sharedReg.linkTask({ sessionId: 'sess-b', taskId: 'child-b', title: 'Child B', status: 'queued', createdAt: now, updatedAt: now }, { sessionId: 'sess-a', taskId: 'root' });
    const sharedTaskTool = createTaskTool(sharedReg, { resolveSessionId: () => 'sess-a', ownSessionOnly: false });
    const cancelShared = await sharedTaskTool.execute({ mode: 'cancel', taskId: 'root', scope: 'subtree' });
    expect(cancelShared.success).toBe(true);
    expect(sharedReg.getRef('sess-b', 'child-b')?.status).toBe('cancelled');

    // m6: HostedSessionHarnessBridge truncates uncapped output > cap+marker even if it ends with the literal marker.
    const marker = '\n[output truncated at 64000 characters]';
    const spoofedUncapped = `${'A'.repeat(70_000)}${marker}`;
    const exactCapped = `${'B'.repeat(64_000)}${marker}`;
    let turnIndex = 0;
    const bridgeBus = new RuntimeEventBus();
    const bridgeConv = new ConversationManager();
    const fakeManager = {
      start: async () => ({
        id: 'fake-h-r8',
        harnessId: 'codex' as const,
        transport: 'codex-app-server' as const,
        snapshot: () => ({ id: 'fake-h-r8', harnessId: 'codex' as const, transport: 'codex-app-server' as const, title: 't', binaryPath: '/bin/codex', cwd: dir, state: 'idle' as const, approvalMode: 'interactive' as const, startedAt: now, turnCount: 0, maxTurns: 5 }),
        subscribe: () => () => {},
        prompt: async () => {
          turnIndex += 1;
          return {
            output: turnIndex === 1 ? spoofedUncapped : exactCapped,
            stopReason: 'end_turn',
            turnId: `t-${turnIndex}`,
          };
        },
        steer: () => ({ queued: false as const, reason: 'nope' }),
        interrupt: async () => true,
        stop: async () => {},
      }),
    } as unknown as HostedHarnessManager;
    const bridge = new HostedSessionHarnessBridge({
      sessionId: 'sess-r8-bridge',
      workspaceRoot: dir,
      conversation: bridgeConv,
      runtimeBus: bridgeBus,
      hostedHarnesses: fakeManager,
      initialHarness: 'codex',
      getPermissionMode: () => 'ask-me',
      permissionManager: { checkDetailed: async () => { throw new Error('unused'); } },
      requestApproval: async () => ({ approved: true }),
    });
    await bridge.runTurn('spoofed marker');
    await bridge.runTurn('already exact cap');
    const assistantMessages = bridgeConv.getMessagesForLLM().filter((m) => m.role === 'assistant');
    expect(assistantMessages).toHaveLength(2);
    expect(assistantMessages[0]?.content).toBe(`${'A'.repeat(64_000)}${marker}`);
    expect(assistantMessages[1]?.content).toBe(exactCapped);
    await bridge.dispose();
  });
});
