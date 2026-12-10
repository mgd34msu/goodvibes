import type { Actor } from '@goodvibes/engine/daemon-api/http-policy';
import type { ArchetypeLoader } from '../../agents/archetypes.js';
import type { AgentMessageBus } from '../../agents/message-bus.js';
import type { ConfigManager } from '../../config/manager.js';
import { currentExecutionModeOwner, detachedFromInvocation, type ExecutionModeOwner } from '../../gate/execution-context.js';
import { currentInvocationClientOrigin } from '../../control-plane/origin-liveness.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import type { RuntimeEventBus } from '../../runtime/events/index.js';
import { evaluateOrchestrationSpawn } from '../../runtime/orchestration/spawn-policy.js';
import { currentTurn, type TurnContext } from '../../security/turn-boundary.js';
import { turnInputParty } from '../../security/turn-input-party.js';
import { describeErrorInFull, summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { AgentCapacityError } from './capacity-error.js';
import { classicAgentInput } from './classic-policy.js';
import {
  splitContractBinding,
  startContractOwner,
  type AgentConstructionBinding,
  type ContractUnitBinding,
} from './contract-binding.js';
import { startDelegatedAgentWork } from './manager-delegated-work.js';
import {
  emitManagerAgentSpawning,
  emitManagerSpawnGuardTriggered,
  failRejectedAgentRun,
  publishManagerAgentFailed,
} from './manager-events.js';
import { buildSpawnedAgentRecord, deriveEffectiveAgentTools, resolveSpawnModelRouting } from './manager-spawn-preparation.js';
import {
  AGENT_TEMPLATES,
  reserveSharedFleet,
  type AgentContractRunner,
  type AgentExecutionReservation,
  type AgentExecutor,
  type OwnedSpawnContext,
} from './manager-types.js';
import { moveAgentRun, type AgentRecord } from './record.js';
import type { AgentInput } from './schema.js';
import type { AgentWorkDelegation } from './work-delegation.js';

export interface ExecuteAgentSpawnDeps {
  readonly agents: Map<string, AgentRecord>;
  readonly executionModeOwners: WeakMap<AgentRecord, ExecutionModeOwner>;
  readonly triggerSurfaces: WeakMap<AgentRecord, { readonly surface: string; readonly actor?: Actor | undefined }>;
  readonly otherPartySpawns: WeakMap<AgentRecord, string>;
  readonly otherPartyMakers: WeakMap<AgentRecord, string>;
  readonly ownerPartySpawns: WeakSet<AgentRecord>;
  readonly spawnTurns: WeakMap<AgentRecord, TurnContext>;
  readonly executionBoundaries: Map<string, NonNullable<ContractUnitBinding['withCurrentExecution']>>;
  readonly archetypeLoader: Pick<ArchetypeLoader, 'loadArchetype'>;
  readonly messageBus: Pick<AgentMessageBus, 'registerAgent'>;
  readonly configManager: Pick<ConfigManager, 'get'> | null;
  readonly providerRegistry: Pick<ProviderRegistry, 'listModels'> | null;
  readonly contractRunner: AgentContractRunner | null;
  readonly workDelegation: AgentWorkDelegation | null;
  readonly executor: AgentExecutor | null;
  readonly getRuntimeBus: () => RuntimeEventBus | null;
  readonly hasAdditionalFleetOwnership: boolean;
  readonly delegatesToDaemon: () => boolean;
  readonly guardContractLeafSpawn: (requesterAgentId: string | undefined) => void;
  readonly fleetCount: () => number;
  readonly hasLiveExecution: (agentId: string) => boolean;
  readonly pruneTerminalRecords: () => void;
  readonly reserveExecution: (agentId: string) => AgentExecutionReservation;
  readonly setOwnedCancellationController: (agentId: string, controller: AbortController) => void;
  readonly contractSessionId: (contractId: string) => string | undefined;
  readonly contractSpendingSource: (contractId: string) => string | undefined;
  readonly runUnderTriggerSurface: <T>(record: AgentRecord, run: () => T) => T;
}

export function executeAgentSpawn(
  rawInput: AgentInput,
  spawnBinding: AgentConstructionBinding | undefined,
  owned: OwnedSpawnContext | undefined,
  deps: ExecuteAgentSpawnDeps,
): AgentRecord {
  let input = spawnBinding === undefined ? classicAgentInput(rawInput) : rawInput;
  const executionModeOwner = currentExecutionModeOwner();
  const triggerTurn = currentTurn();
  const triggerSurface = triggerTurn?.surface;
  const { unit: binding, owner: ownerBinding } = splitContractBinding(spawnBinding);
  const task = input.task;
  if (!task || typeof task !== 'string' || task.trim() === '') {
    throw new Error('spawn() requires a non-empty task string');
  }
  if (!deps.configManager) {
    throw new Error('AgentManager requires configManager');
  }
  deps.guardContractLeafSpawn(input.parentAgentId);
  const template = input.template ?? 'general';

  const archetype = deps.archetypeLoader.loadArchetype(template);
  const templateDef = AGENT_TEMPLATES[template]! ?? AGENT_TEMPLATES.general;
  const defaultTools = archetype ? archetype.tools : templateDef.defaultTools;
  const toolResolution = deriveEffectiveAgentTools(input, defaultTools, deps.agents);

  if (!input.model && archetype?.model) {
    input = { ...input, model: archetype.model };
  }
  if (!input.provider && archetype?.provider) {
    input = { ...input, provider: archetype.provider };
  }

  const parentRecord = input.parentAgentId ? deps.agents.get(input.parentAgentId) : undefined;
  if (input.parentAgentId && !parentRecord) {
    throw new Error(`Unknown parent agent: '${input.parentAgentId}'`);
  }
  const orchestrationDepth = parentRecord ? parentRecord.orchestrationDepth + 1 : 0;
  const activeAgents = deps.fleetCount();
  const isContractOwnerChild = Boolean(parentRecord?.contractRole === 'owner' && input.outsideContract);
  const spawnDecision = evaluateOrchestrationSpawn({
    configManager: deps.configManager,
    mode: input.parentAgentId && !isContractOwnerChild ? 'recursive-child' : 'manual-batch',
    activeAgents,
    requestedDepth: orchestrationDepth,
    ...(isContractOwnerChild ? { overrides: { recursionEnabled: true } } : {}),
  });
  if (!spawnDecision.allowed) {
    emitManagerSpawnGuardTriggered(deps.getRuntimeBus(), {
      agentId: input.parentAgentId ?? 'root',
      traceAgentId: input.parentAgentId ?? 'root',
      contextAgentId: input.parentAgentId,
      contractId: parentRecord?.contractId,
      depth: orchestrationDepth,
      activeAgents,
      reason: spawnDecision.reason ?? 'spawn policy rejected the child worker',
    });
    if (spawnDecision.boundCap?.key === 'fleet.maxSize') throw new AgentCapacityError(spawnDecision.reason ?? 'Fleet capacity reached');
    throw new Error(spawnDecision.reason ?? 'Spawn policy rejected the child worker');
  }

  const allowHostedHarness = !(
    spawnBinding
    && (('inputReadAuthority' in spawnBinding && spawnBinding.inputReadAuthority !== undefined)
      || ('autonomousSource' in spawnBinding && spawnBinding.autonomousSource !== undefined))
  );
  const modelRouting = resolveSpawnModelRouting(input, deps.configManager, deps.providerRegistry, {
    allowHostedHarness,
  });
  const startsContract = !input.outsideContract && !binding && !ownerBinding;
  if (startsContract && !deps.contractRunner && !deps.workDelegation) {
    throw new Error('No contract runner is composed: a spawn that is not outside every contract starts a contract, and this AgentManager has no contract runner to start it.');
  }

  const id = ownerBinding?.restoredOwnerId ?? `agent-${crypto.randomUUID().slice(0, 8)}`;
  const assertOwnerIdentity = (): void => {
    const existing = deps.agents.get(id);
    if (existing && (existing.contractId !== ownerBinding?.contractId || existing.contractRole !== 'owner'
      || existing.status === 'running' || existing.status === 'pending' || deps.hasLiveExecution(id))) {
      throw new Error(`Cannot restore contract owner over an existing agent: '${id}'`);
    }
  };
  assertOwnerIdentity();

  const record = buildSpawnedAgentRecord({
    id,
    input,
    task,
    template,
    toolResolution,
    modelRouting,
    orchestrationDepth,
    parentRecord,
    binding,
    ownerBinding,
    spawnBinding,
    startsContract,
    contractSessionId: deps.contractSessionId,
    contractSpendingSource: deps.contractSpendingSource,
    clientOrigin: currentInvocationClientOrigin(),
  });

  const reserve = () => {
    assertOwnerIdentity();
    if (deps.hasAdditionalFleetOwnership) {
      // Routing and supplied registry readers above can re-enter a sibling
      // manager. Recheck at the synchronous reservation boundary, with no
      // await or published callback between this check and pending insertion.
      const admission = evaluateOrchestrationSpawn({
        configManager: deps.configManager!,
        mode: 'manual-batch',
        activeAgents: deps.fleetCount(),
        requestedDepth: orchestrationDepth,
      });
      if (!admission.allowed) {
        if (admission.boundCap?.key === 'fleet.maxSize') throw new AgentCapacityError(admission.reason ?? 'Shared fleet capacity reached');
        throw new Error(admission.reason ?? 'Shared fleet admission refused');
      }
    }
    if (executionModeOwner) deps.executionModeOwners.set(record, executionModeOwner);
    if (triggerSurface !== undefined) deps.triggerSurfaces.set(record, { surface: triggerSurface, ...(triggerTurn?.actor !== undefined ? { actor: triggerTurn.actor } : {}) });
    if (triggerTurn) deps.spawnTurns.set(record, triggerTurn);
    // An agent a turn on someone else's input started acts on that input too (security/turn-input-party.ts).
    const spawnParty = turnInputParty();
    if (spawnParty.party === 'other') {
      deps.otherPartySpawns.set(record, spawnParty.who);
      if (spawnParty.madeFor) deps.otherPartyMakers.set(record, spawnParty.madeFor);
    } else deps.ownerPartySpawns.add(record);
    deps.pruneTerminalRecords();
    deps.agents.set(id, record);
    return deps.reserveExecution(id);
  };
  // Reserve before publishing the record or invoking any re-entrant callback.
  const { begin, controller, slot } = deps.hasAdditionalFleetOwnership ? reserveSharedFleet(reserve) : reserve();
  deps.setOwnedCancellationController(id, controller);
  if (binding?.withCurrentExecution !== undefined) deps.executionBoundaries.set(id, binding.withCurrentExecution);
  owned?.reserved(record, slot);
  try {
    deps.messageBus.registerAgent({
      agentId: id,
      template,
      parentAgentId: input.parentAgentId,
      cohort: input.cohort,
      contractId: record.contractId,
    });
    emitManagerAgentSpawning(deps.getRuntimeBus(), record, ownerBinding);
    if (ownerBinding) {
      begin(ownerBinding.settled);
      return startContractOwner(record, ownerBinding, deps.getRuntimeBus());
    }

    if (startsContract) {
      try {
        const starting = owned ? owned.startContract(record, controller.signal)
          // A terminal program's spawn (a team's, a recipe's agents): handed to the daemon as a piece of work.
          : deps.delegatesToDaemon() ? startDelegatedAgentWork(record, controller.signal, {
              workDelegation: deps.workDelegation!,
              runtimeBus: deps.getRuntimeBus(),
              otherParty: deps.otherPartySpawns.get(record),
            })
            : deps.contractRunner!.startForOwner(record, { signal: controller.signal });
        const notStarted = deps.delegatesToDaemon() ? 'It was not handed to the daemon as a piece of work' : 'The contract could not start';
        begin(Promise.resolve(starting).then(started => started.settled).catch(error => {
          // Publish the failed/cancelled record only after startup and its
          // cleanup drained, just as standalone executor settlement does.
          if (moveAgentRun(record, 'failed')) publishManagerAgentFailed(deps.getRuntimeBus(), record, `${notStarted}: ${describeErrorInFull(error)}`);
        }));
      } catch (error) {
        if (moveAgentRun(record, 'failed')) publishManagerAgentFailed(deps.getRuntimeBus(), record, `${deps.delegatesToDaemon() ? 'It was not handed to the daemon as a piece of work' : 'The contract could not start'}: ${describeErrorInFull(error)}`);
        throw error;
      }
      return record;
    }

    if (deps.executor && record.status !== 'cancelled') {
      const executor = deps.executor;
      const execute = () => {
        if (controller.signal.aborted || record.status === 'cancelled') return Promise.resolve();
        const owner = deps.executionModeOwners.get(record);
        return deps.runUnderTriggerSurface(record, () => detachedFromInvocation(owner, () => executor.runAgent(record)));
      };
      const boundary = deps.executionBoundaries.get(id);
      begin((boundary === undefined ? execute() : Promise.resolve().then(() => boundary(execute))).catch((error) => {
        // A late rejection must not relabel a cancelled run, and a run that
        // already failed keeps its first, more specific error; neither is lost silently.
        failRejectedAgentRun(deps.getRuntimeBus(), record, error, 'Agent run rejected after it had settled');
      }));
    } else if (moveAgentRun(record, 'failed')) {
      publishManagerAgentFailed(deps.getRuntimeBus(), record, 'Agent executor is not configured');
      begin();
    } else {
      begin();
    }

    return record;
  } catch (error) {
    begin();
    // A spawn that failed after reservation must not stay pending: a pending record holds a fleet slot for good.
    if (moveAgentRun(record, 'failed')) {
      try { publishManagerAgentFailed(deps.getRuntimeBus(), record, `The agent could not start: ${describeErrorInFull(error)}`); }
      catch (publishError) { logger.warn('AgentManager: could not publish a failed spawn', { agentId: id, error: summarizeError(publishError) }); }
    }
    throw error;
  }
}
