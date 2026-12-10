/**
 * Assign planners and units using Jev within the user's captured provider and
 * model family. The same boundary covers every fallback; the session's own
 * model selection is never changed. Wait for catalog discovery before routing.
 */
import type { PlannedRoute, RoutePlanRequest } from '../routing/route-planner.js';
import type { AgentModelPoolSettings } from '../config/agent-model-pool-settings.js';
import type { HostedHarnessSelectionId } from '../harnesses/types.js';
import { resolveModelForHostedHarness } from '../agents/harness-agent-runner.js';
import type { ContractRouteSelector, ContractRouteSubject, UnitRoute } from './types.js';

/** What the selector reads from the route planner's answer. */
export type ContractPlannedRoute = Pick<PlannedRoute, 'model' | 'provider' | 'fallbackModels' | 'reason' | 'reasoningEffort'>;

/** The route planner as the selector uses it (`createRoutePlanner` in `routing/route-planner.ts`). */
export interface ContractRoutePlanner {
  planRoute(request: RoutePlanRequest): Promise<ContractPlannedRoute>;
}

type RouteRequest = Parameters<ContractRouteSelector>[0];

/**
 * The purpose the route planner is told. An integration unit is integration
 * work whichever agent does it (its first agent, a fresh agent after a stall,
 * or one of its attempts), so the routing policy's floor for integration holds
 * for each of them.
 */
function routingPurpose(request: RouteRequest): string {
  return request.unit?.role === 'integration' ? 'integration' : request.purpose;
}

/** What the route planner reads for each purpose: the work itself, in the contract's own words. */
function briefFor(request: RouteRequest): string {
  const { contract, unit } = request;
  if (request.purpose === 'planner') {
    return `Plan this work into units with acceptance criteria, reading the repository with read-only tools.\n\nThe request:\n${contract.ask}`;
  }
  if (unit === undefined) return contract.goal.length > 0 ? contract.goal : contract.ask;
  return [`${unit.title}: ${unit.goal}`, unit.brief].filter((part) => part.length > 0).join('\n\n');
}

/**
 * The request in the owner's words. A native contract's source was checked
 * against its roots by `nativeContractRoute` before the pick and is frozen, so
 * it is read here as it is.
 */
function originalSource(contract: ContractRouteSubject): { readonly goal: string; readonly criteria: readonly string[] } {
  const source = contract.nativeSource;
  return source === undefined
    ? { goal: contract.ask, criteria: contract.criteria.map((criterion) => criterion.text) }
    : { goal: source.goal, criteria: source.criteria };
}

export interface ContractSelectorOptions {
  /** Only for older contracts that predate captured user selections. */
  readonly getSelectedModel?: (() => Pick<import('../providers/registry-types.js').ModelDefinition, 'id' | 'provider' | 'registryKey' | 'displayName'>) | undefined;
  /** Resolves when the catalog the route planner reads has settled (the provider registry's startup model discovery); awaited before every pick. */
  readonly catalogSettled?: (() => Promise<void>) | undefined;
  /** Optional reader for the owner-configured cross-provider subagent model pool (`agents.modelPool`). */
  readonly getModelPool?: (() => AgentModelPoolSettings | undefined) | undefined;
  /** Optional reader for the effective worker harness for a target model/provider (`provider.harnesses` / legacy `agents.harness` / `provider.harness`). */
  readonly getWorkerHarness?: ((target?: { readonly provider?: string | undefined; readonly model?: string | undefined }) => HostedHarnessSelectionId) | undefined;
}

export function createRoutePlannerContractSelector(planner: ContractRoutePlanner, options: ContractSelectorOptions = {}): ContractRouteSelector {
  return async (request) => {
    request.signal?.throwIfAborted();
    let selectedModel = request.contract.selectedModel;
    if (selectedModel === undefined) {
      try {
        selectedModel = options.getSelectedModel?.();
      } catch {
        selectedModel = undefined;
      }
    }
    const modelPool = options.getModelPool?.();
    const hasMultiProviderPool = Boolean(modelPool?.enabled && modelPool.entries.length > 0);
    // When a multi-provider modelPool is enabled, let the route planner choose
    // each unit's provider/model first so AgentOrchestrator can route each unit
    // concurrently to its own provider's harness (e.g. OpenAI->Native,
    // Anthropic->Claude Code, Google->Antigravity).
    if (
      !hasMultiProviderPool
      && request.contract.nativeSource === undefined
      && request.contract.originalSource === undefined
      && request.contract.inputSnapshot === undefined
    ) {
      const workerHarness = options.getWorkerHarness?.(
        selectedModel
          ? { provider: selectedModel.provider, model: selectedModel.registryKey }
          : undefined,
      ) ?? 'native';
      if (workerHarness !== 'native') {
        const compatModel = selectedModel
          ? resolveModelForHostedHarness(workerHarness, {
              provider: selectedModel.provider,
              model: selectedModel.registryKey,
            })
          : undefined;
        return {
          provider: workerHarness,
          model: `${workerHarness}:${compatModel ?? 'default'}`,
          harness: workerHarness,
          reason: `Routed to hosted CLI harness ${workerHarness}.`,
        };
      }
    }
    await options.catalogSettled?.();
    request.signal?.throwIfAborted();
    const planned = await planner.planRoute({ purpose: routingPurpose(request), brief: briefFor(request),
      selectedModel: request.contract.selectedModel ?? options.getSelectedModel?.(),
      ...(modelPool ? { modelPool } : {}),
      originalSource: originalSource(request.contract),
      requires: { toolCalling: true }, signal: request.signal, beforeAttempt: request.beforeAttempt, onRetry: request.onRetry });
    const route: UnitRoute = {
      model: planned.model,
      provider: planned.provider,
      ...(planned.fallbackModels.length === 0 ? {} : { fallbackModels: [...planned.fallbackModels] }),
      ...(planned.reasoningEffort ? { reasoningEffort: planned.reasoningEffort } : {}),
      reason: planned.reason,
      // With no fallbacks of the route's own, a provider failure follows the owner's
      // provider.fallbackModels, as every turn does (providers/failover.ts).
      ...(planned.fallbackModels.length ? { routing: { providerFailurePolicy: 'ordered-fallbacks' as const } } : {}),
    };
    return route;
  };
}
