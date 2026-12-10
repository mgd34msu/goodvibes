import { bindContractInputAuthority } from '../../contract/input-authority.js';
import { decisionModelPolicyState } from '@goodvibes/engine/errors';
import type { ConfigManager } from '../../config/manager.js';
import { captureAgentModelPoolSettings } from '../../config/agent-model-pool-settings.js';
import { validateModelPoolSelection } from '../../providers/model-pool.js';
import { spendingName } from '../../runtime/cost/model-usage.js';
import { splitModelRegistryKey } from '../../providers/registry-helpers.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import { sameProviderCatalog } from '../../providers/provider-aliases.js';
import { resolveModelForHostedHarness, resolveWorkerHarness } from '../../agents/harness-agent-runner.js';
import { HostedHarnessPausedError, isHarnessPaused } from '../../harnesses/routing.js';
import { AgentSpawnInputError, requireProviderQualifiedModel, normalizeProviderQualifiedModelList } from './model-routing.js';
import {
  bindContractActionSignal,
  bindContractActionSource,
  bindContractPlanConsumer,
  type AgentConstructionBinding,
  type ContractOwnerBinding,
  type ContractUnitBinding,
} from './contract-binding.js';
import type { ProcessOrigin } from '../../runtime/fleet/types.js';
import type { AgentRecord } from './record.js';
import type { AgentInput } from './schema.js';

export interface EffectiveToolsResolution {
  readonly tools: string[];
  readonly capabilityCeilingTools?: string[] | undefined;
}

export function deriveEffectiveAgentTools(
  input: AgentInput,
  defaultTools: string[],
  agents: ReadonlyMap<string, AgentRecord>,
): EffectiveToolsResolution {
  const requestedTools = input.restrictTools
    ? [...(input.tools ?? [])]
    : input.tools
      ? [...new Set([...defaultTools, ...input.tools])]
      : [...defaultTools];

  if (!input.parentAgentId) {
    return { tools: requestedTools };
  }

  const parentRecord = agents.get(input.parentAgentId);
  if (!parentRecord) {
    throw new Error(`Unknown parent agent: '${input.parentAgentId}'`);
  }

  if (parentRecord.contractRole === 'owner' && input.outsideContract) {
    return {
      tools: requestedTools,
      capabilityCeilingTools: requestedTools,
    };
  }

  const parentCeiling = parentRecord.capabilityCeilingTools ?? parentRecord.tools;
  const tools = requestedTools.filter((tool) => parentCeiling.includes(tool));
  if (tools.length === 0) {
    throw new Error(`Spawned child agent would exceed parent capability ceiling from '${input.parentAgentId}'`);
  }

  return {
    tools,
    capabilityCeilingTools: [...parentCeiling],
  };
}

export interface SpawnModelRoutingResolution {
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly harness?: import('../../harnesses/index.js').HostedHarnessSelectionId | undefined;
  readonly resolvedPoolEffort: AgentInput['reasoningEffort'];
  readonly effectiveFallbackModels: string[] | undefined;
}

export function resolveSpawnModelRouting(
  input: AgentInput,
  configManager: Pick<ConfigManager, 'get'> | null,
  providerRegistry: (Pick<ProviderRegistry, 'listModels'> & {
    readonly resolveModelPricing?: ProviderRegistry['resolveModelPricing'] | undefined;
    readonly getCurrentModel?: ProviderRegistry['getCurrentModel'] | undefined;
  }) | null,
  options?: { readonly allowHostedHarness?: boolean | undefined },
): SpawnModelRoutingResolution {
  const allowHostedHarness = options?.allowHostedHarness ?? true;
  const modelPool = captureAgentModelPoolSettings(configManager?.get('agents.modelPool'));
  const hasPool = modelPool.enabled && modelPool.entries.length > 0;
  let currentModel: ReturnType<ProviderRegistry['getCurrentModel']> | undefined;
  try {
    currentModel = providerRegistry?.getCurrentModel?.();
  } catch {
    currentModel = undefined;
  }

  // Zero-API-provider / non-pool hosted CLI shortcut: resolve against explicit
  // input (or currentModel when no input model was supplied) BEFORE requiring a
  // populated ProviderRegistry catalog, while still enforcing cross-provider guards.
  if (allowHostedHarness && !hasPool) {
    const targetProvider = input.provider?.trim() || (!input.model?.trim() ? currentModel?.provider : undefined);
    const targetModel = input.model?.trim() || (!input.provider?.trim() ? currentModel?.registryKey : undefined);
    const workerHarness = resolveWorkerHarness(
      {
        harness: input.harness,
        ...(targetProvider !== undefined ? { provider: targetProvider } : {}),
        ...(targetModel !== undefined ? { model: targetModel } : {}),
      },
      configManager,
    );
    if (workerHarness !== 'native') {
      const compatModel = resolveModelForHostedHarness(workerHarness, {
        provider: targetProvider,
        model: targetModel,
      });
      return {
        provider: workerHarness,
        model: compatModel !== undefined ? `${workerHarness}:${compatModel}` : undefined,
        harness: workerHarness,
        resolvedPoolEffort: input.reasoningEffort,
        effectiveFallbackModels: undefined,
      };
    }
  }
  const modelCandidates = providerRegistry?.listModels();
  let provider = input.provider?.trim() || undefined;
  let model = requireProviderQualifiedModel(input.model, 'Agent model overrides', modelCandidates, provider);
  if (!model && provider) {
    throw new AgentSpawnInputError('Agent provider routing requires a provider-qualified model when provider is supplied.');
  }
  if (model && provider && !sameProviderCatalog(splitModelRegistryKey(model).providerId, provider)) {
    throw new AgentSpawnInputError(`Agent model override '${model}' conflicts with provider '${provider}'.`);
  }
  const poolCostDeps = {
    ...(providerRegistry?.resolveModelPricing
      ? { resolveModelPricing: (modelRef: string, providerId?: string) => providerRegistry.resolveModelPricing!(modelRef, providerId) }
      : {}),
    ...(modelCandidates ? { models: modelCandidates } : {}),
  };
  let resolvedPoolEffort = input.reasoningEffort;
  if (hasPool) {
    if (model) {
      const poolProvider = provider ?? splitModelRegistryKey(model).providerId;
      const poolValidation = validateModelPoolSelection(
        modelPool,
        {
          provider: poolProvider,
          model,
          reasoningEffort: input.reasoningEffort,
        },
        poolCostDeps,
      );
      if (!poolValidation.allowed) {
        throw new AgentSpawnInputError(poolValidation.reason ?? 'Requested subagent model or effort is not in agents.modelPool.');
      }
      resolvedPoolEffort = poolValidation.reasoningEffort ?? resolvedPoolEffort;
    } else {
      const currentValidation = currentModel
        ? validateModelPoolSelection(
            modelPool,
            {
              provider: currentModel.provider,
              model: currentModel.registryKey,
              reasoningEffort: input.reasoningEffort,
            },
            poolCostDeps,
          )
        : null;
      if (currentValidation?.allowed) {
        resolvedPoolEffort = currentValidation.reasoningEffort ?? resolvedPoolEffort;
      } else {
        const poolValidation = validateModelPoolSelection(
          modelPool,
          { reasoningEffort: input.reasoningEffort },
          poolCostDeps,
        );
        if (!poolValidation.allowed) {
          throw new AgentSpawnInputError(poolValidation.reason ?? 'Requested subagent model or effort is not in agents.modelPool.');
        }
        if (poolValidation.provider && poolValidation.model) {
          provider = poolValidation.provider;
          model = `${poolValidation.provider}:${poolValidation.model}`;
        }
        resolvedPoolEffort = poolValidation.reasoningEffort ?? resolvedPoolEffort;
      }
    }
    // After agents.modelPool has validated/selected the provider & model,
    // route that provider through its configured hosted CLI harness if mapped.
    if (allowHostedHarness) {
      const pooledProvider = provider ?? (model ? splitModelRegistryKey(model).providerId : currentModel?.provider);
      const pooledModel = model ?? currentModel?.registryKey;
      const pooledHarness = resolveWorkerHarness(
        {
          harness: input.harness,
          ...(pooledProvider !== undefined ? { provider: pooledProvider } : {}),
          ...(pooledModel !== undefined ? { model: pooledModel } : {}),
        },
        configManager,
      );
      if (pooledHarness !== 'native') {
        const compatModel = resolveModelForHostedHarness(pooledHarness, {
          provider: pooledProvider,
          model: pooledModel,
        });
        return {
          provider: pooledHarness,
          model: compatModel !== undefined ? `${pooledHarness}:${compatModel}` : undefined,
          harness: pooledHarness,
          resolvedPoolEffort,
          effectiveFallbackModels: undefined,
        };
      }
    }
  }
  const fallbackModels = normalizeProviderQualifiedModelList(input.fallbackModels, 'Agent fallback models', modelCandidates);
  const routingFallbackModels = normalizeProviderQualifiedModelList(input.routing?.fallbackModels, 'Agent routing fallback models', modelCandidates);
  const effectiveFallbackModels = input.routing?.providerFailurePolicy === 'fail'
    ? undefined
    : routingFallbackModels ?? fallbackModels;
  if (
    input.routing?.providerFailurePolicy === 'ordered-fallbacks'
    && !effectiveFallbackModels?.length
  ) {
    throw new AgentSpawnInputError('Agent ordered fallback routing requires at least one provider-qualified fallback model.');
  }
  if (input.routing?.providerFailurePolicy === 'fail' && (routingFallbackModels?.length || fallbackModels?.length)) {
    throw new AgentSpawnInputError('Agent fail routing cannot include fallback models; use ordered-fallbacks to enable model failover.');
  }
  if (hasPool && effectiveFallbackModels?.length) {
    for (const fb of effectiveFallbackModels) {
      const fbValidation = validateModelPoolSelection(modelPool, { model: fb }, poolCostDeps);
      if (!fbValidation.allowed) {
        throw new AgentSpawnInputError(
          fbValidation.reason ?? `Fallback model "${fb}" is not permitted by agents.modelPool.`,
        );
      }
    }
  }
  return {
    provider,
    model,
    resolvedPoolEffort,
    effectiveFallbackModels,
  };
}

export interface BuildSpawnedAgentRecordParams {
  readonly id: string;
  readonly input: AgentInput;
  readonly task: string;
  readonly template: string;
  readonly toolResolution: EffectiveToolsResolution;
  readonly modelRouting: SpawnModelRoutingResolution;
  readonly orchestrationDepth: number;
  readonly parentRecord: AgentRecord | undefined;
  readonly binding: ContractUnitBinding | undefined;
  readonly ownerBinding: ContractOwnerBinding | undefined;
  readonly spawnBinding: AgentConstructionBinding | undefined;
  readonly startsContract: boolean;
  readonly contractSessionId: (contractId: string) => string | undefined;
  readonly contractSpendingSource: (contractId: string) => string | undefined;
  readonly clientOrigin?: ProcessOrigin | undefined;
}

export function buildSpawnedAgentRecord(params: BuildSpawnedAgentRecordParams): AgentRecord {
  const {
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
    contractSessionId,
    contractSpendingSource,
    clientOrigin: ambientClientOrigin,
  } = params;
  const executionProtocol = input.executionProtocol ?? 'gather-plan-apply';
  const reviewMode = input.reviewMode ?? (input.outsideContract && !binding ? 'none' : 'contract');
  const communicationLane = input.communicationLane
    ?? (input.parentAgentId ? 'parent-only' : input.cohort ? 'cohort' : 'direct');
  const orchestrationGraphId = input.orchestrationGraphId
    ?? parentRecord?.orchestrationGraphId
    ?? (input.cohort ? `cohort:${input.cohort}` : undefined);
  const orchestrationNodeId = orchestrationGraphId ? (input.orchestrationNodeId ?? id) : undefined;
  const parentNodeId = input.parentNodeId ?? parentRecord?.orchestrationNodeId;
  // The session that started this agent: the spawner's, else its parent's, else (a contract unit) its contract owner's.
  const sessionId = input.sessionId ?? parentRecord?.sessionId ?? (binding ? contractSessionId(binding.contractId) : undefined);
  // What its spending is for (Money, Spending): the host's word, else the agent that started it, else the work it is a
  // step of; a piece of work's own record is named by what was asked.
  const spendingSource = input.spendingSource ?? parentRecord?.spendingSource
    ?? (binding ? contractSpendingSource(binding.contractId) : undefined)
    ?? (ownerBinding || startsContract ? `work "${spendingName(task)}"` : undefined);
  const clientOrigin = ownerBinding?.clientOrigin ?? binding?.clientOrigin ?? parentRecord?.clientOrigin ?? ambientClientOrigin;

  const forbidHostedHarness = Boolean(
    spawnBinding
    && (('inputReadAuthority' in spawnBinding && spawnBinding.inputReadAuthority !== undefined)
      || ('autonomousSource' in spawnBinding && spawnBinding.autonomousSource !== undefined)),
  );
  if (isHarnessPaused(input.harness)) {
    throw new HostedHarnessPausedError('antigravity');
  }
  const effectiveHarness = forbidHostedHarness ? undefined : (input.harness ?? modelRouting.harness);
  const record: AgentRecord = {
    ...(decisionModelPolicyState().operation === 'no-decision-model' ? { decisionPolicy: decisionModelPolicyState() } : {}),
    id,
    task,
    template,
    model: modelRouting.model,
    provider: modelRouting.provider,
    ...(effectiveHarness ? { harness: effectiveHarness } : {}),
    fallbackModels: modelRouting.effectiveFallbackModels,
    routing: input.routing
      ? {
          ...input.routing,
          ...(modelRouting.effectiveFallbackModels ? { fallbackModels: modelRouting.effectiveFallbackModels } : {}),
        }
      : undefined,
    executionIntent: input.executionIntent,
    reasoningEffort: modelRouting.resolvedPoolEffort,
    context: input.context,
    tools: toolResolution.tools,
    ...(input.captureAuthority ? { captureAuthority: input.captureAuthority } : {}),
    orchestrationDepth,
    executionProtocol,
    reviewMode,
    communicationLane,
    systemPromptAddendum: input.systemPromptAddendum,
    proposedUnits: input.proposedUnits,
    status: 'pending',
    startedAt: Date.now(),
    toolCallCount: 0,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      llmCallCount: 0,
      turnCount: 0,
      reasoningSummaryCount: 0,
    },
    outsideContract: input.outsideContract,
    ...(input.replyStyle ? { replyStyle: input.replyStyle } : {}),
    workingDirectory: input.workingDirectory,
    cohort: input.cohort,
    ...(orchestrationGraphId ? {
      orchestrationGraphId,
      orchestrationNodeId,
    } : {}),
    ...(input.parentAgentId ? { parentAgentId: input.parentAgentId } : {}),
    ...(parentNodeId ? { parentNodeId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(clientOrigin ? { clientOrigin } : {}),
    ...(spendingSource ? { spendingSource } : {}),
    ...(binding ? { contractId: binding.contractId, contractRole: 'unit' as const, contractUnitId: binding.contractUnitId } : {}),
    ...(ownerBinding ? { contractId: ownerBinding.contractId, contractRole: 'owner' as const } : {}),
    ...(binding?.routeReason ? { routeReason: binding.routeReason } : {}),
    ...(toolResolution.capabilityCeilingTools ? { capabilityCeilingTools: toolResolution.capabilityCeilingTools } : {}),
    ...(input.successCriteria ? { successCriteria: [...input.successCriteria] } : {}),
    ...(input.requiredEvidence ? { requiredEvidence: [...input.requiredEvidence] } : {}),
    ...(input.writeScope ? { writeScope: [...input.writeScope] } : {}),
  };

  if (spawnBinding && 'proposalConsumer' in spawnBinding && spawnBinding.proposalConsumer === 'contract-plan') bindContractPlanConsumer(record);
  if (spawnBinding && 'inputReadAuthority' in spawnBinding) bindContractInputAuthority(record, spawnBinding.inputReadAuthority);
  bindContractActionSignal(record, spawnBinding && 'autonomousSignal' in spawnBinding ? spawnBinding.autonomousSignal : undefined);
  bindContractActionSource(
    record,
    spawnBinding && 'autonomousSource' in spawnBinding ? spawnBinding.autonomousSource : undefined,
    spawnBinding && 'autonomousPort' in spawnBinding ? spawnBinding.autonomousPort : undefined,
  );
  return record;
}
