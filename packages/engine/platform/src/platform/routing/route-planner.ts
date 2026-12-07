import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { assertJudgmentInput } from '../gate/judgment-input.js';
import { JudgmentHeldError } from '../types/judgment-held.js';
/**
 * The route planner: given a piece of work, picks the model that does it from
 * the whole catalog, cross-checked with the accounts that are configured and
 * the providers that are healthy.
 *
 *   1. Read the work (request batteries, one request) and compose its tier.
 *   2. Keep the catalog models the configured, healthy providers serve that
 *      meet the work's hard requirements (tool calling, context, image input).
 *   3. For the wanted tier (then higher, then lower tiers when none fits),
 *      order the candidates by published facts, read the tier of a bounded
 *      shortlist (remembered per model) and keep the ones in that tier.
 *   4. Choose among them with routing.model-choice; the other fitting
 *      candidates become the failover routes.
 *
 * No rule names a vendor or a model: every judgment is about the work and
 * the model's published facts.
 *
 * With no decision model in use nothing is read: the work goes to the
 * session's selected model when it meets the work's hard requirements, else to
 * the first eligible model in the tier's published-facts order, and the
 * route's reason says no decision model chose it.
 */
import { NONE, type Candidate, type JsonValue, type Selection } from '@goodvibes/judgment';
import { judgmentPort } from '@goodvibes/engine/errors';
import type { ModelDefinition } from '../providers/registry-types.js';
import type { ResolvedModelPricing } from '../providers/model-pricing.js';
import type { ProviderStatus } from '../providers/provider-health.js';
import { modelChoice } from './batteries/model.js';
import { modelFactsState, type ModelFacts, type ModelTierStore } from './model-tiers.js';
import { CHOICE_SHORTLIST, FALLBACK_ROUTES, TIER_READ_ROUNDS, TIER_READ_SHORTLIST } from './policy.js';
import { readRequest, unassessedRequestReading, type RequestReading, type RoutingRequest } from './request-reading.js';
import { isClassicOperation } from '../runtime/decision-policy.js';
import { tierSearchOrder, type RouteTier } from './tiers.js';
import { withinSelectedFamily } from './route-scope.js';
import { sameProviderCatalog } from '../providers/provider-aliases.js';
import type { AgentModelPoolSettings } from '../config/agent-model-pool-settings.js';
import { filterModelsByPoolWithDiagnostics, findMatchingPoolEntry } from '../providers/model-pool.js';

/** What the planner reads from the provider registry. */
export interface RoutePlannerCatalog {
  listModels(): readonly ModelDefinition[];
  getConfiguredProviderIds(): readonly string[];
  getContextWindowForModel(model: ModelDefinition): number;
  resolveModelPricing(modelRef: string, providerId?: string, signInRoute?: string | null): ResolvedModelPricing;
}

export interface RoutePlannerDeps {
  readonly catalog: RoutePlannerCatalog;
  readonly tiers: ModelTierStore;
  /** Current provider health by provider id; providers that are unavailable or rejecting credentials are skipped. */
  readonly providerHealth?: (() => ReadonlyMap<string, { readonly status: ProviderStatus }>) | undefined;
  /** Published benchmark composite (0 to 1) for a model, when one is known. */
  readonly benchmarkFor?: ((model: ModelDefinition) => number | null | undefined) | undefined;
  /** Resolve benchmark identities for eligible models before their facts are ordered. Rejections stop routing. */
  readonly prepareBenchmarks?: ((models: readonly ModelDefinition[], signal?: AbortSignal) => Promise<void>) | undefined;
}

/** Hard requirements the work puts on a model: facts, checked in code. */
export interface RouteRequirements {
  /** The model must call tools; true for agent work. Default true. */
  readonly toolCalling?: boolean | undefined;
  /** The model must read images. */
  readonly imageInput?: boolean | undefined;
  /** The smallest context window that fits the work. */
  readonly minContextTokens?: number | undefined;
}

export interface RoutePlanRequest extends RoutingRequest {
  /** Captured user selection: all agent routes and fallbacks stay on this provider and model family unless overridden by an owner-configured modelPool. */
  readonly selectedModel?: Pick<ModelDefinition, 'id' | 'provider' | 'registryKey' | 'displayName'> | undefined;
  /** Owner-configured cross-provider model pool (`agents.modelPool`); when enabled, subagent routes draw from this pool instead of locking to selectedModel's family. */
  readonly modelPool?: AgentModelPoolSettings | undefined;
  readonly beforeAttempt?: (() => void) | undefined;
  readonly onRetry?: ((progress: import('@goodvibes/judgment').JudgmentRetryProgress) => void) | undefined;
  readonly requires?: RouteRequirements | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PlannedRoute {
  /** The chosen model's registry key, `provider:model`. */
  readonly model: string;
  readonly provider: string;
  readonly modelId: string;
  /** Other fitting models of the same tier, best first, as registry keys: the failover chain. */
  readonly fallbackModels: readonly string[];
  /** Optional reasoning effort selected from the owner's model pool entry. */
  readonly reasoningEffort?: string | undefined;
  /** The tier the work needs. */
  readonly tier: RouteTier;
  /** The tier the chosen model belongs to; differs from `tier` only when no fitting model of that tier was available. */
  readonly chosenTier: RouteTier;
  /** The tier and the choice, in words, for the unit's route reason. */
  readonly reason: string;
  readonly request: RequestReading;
  /** The model-choice selection; absent when no decision model chose the route. */
  readonly pick?: Selection | undefined;
}

export class NoRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoRouteError';
  }
}

export interface RoutePlanner {
  /** Reads the work and picks its model route from the whole catalog. */
  planRoute(request: RoutePlanRequest): Promise<PlannedRoute>;
}

const UNUSABLE: ReadonlySet<ProviderStatus> = new Set(['unavailable', 'auth_error']);

function priceOf(catalog: RoutePlannerCatalog, model: ModelDefinition): ModelFacts['price'] {
  // Capability tiering classifies the model itself (flagship vs mid-range vs
  // economy), not how the user pays for it. Passing `signInRoute: null` reads
  // the model's published API list price even on a subscription sign-in, so the
  // same model receives identical capability-tier facts on subscription and API.
  const resolved = catalog.resolveModelPricing(model.registryKey, model.provider, null);
  if (resolved.status === 'priced') return { input: resolved.rates.inputPerMTok, output: resolved.rates.outputPerMTok };
  if (resolved.status === 'subscription') return 'subscription';
  return model.tier === 'free' ? 'free' : 'unpriced';
}

/** The published facts routing reads about one registry model. */
export function factsFor(deps: Pick<RoutePlannerDeps, 'catalog' | 'benchmarkFor'>, model: ModelDefinition): ModelFacts {
  return {
    registryKey: model.registryKey,
    id: model.id,
    name: model.displayName,
    provider: model.provider,
    contextWindow: deps.catalog.getContextWindowForModel(model),
    maxOutputTokens: model.tokenLimits?.maxOutputTokens,
    price: priceOf(deps.catalog, model),
    reasoning: model.capabilities.reasoning,
    inputModalities: model.capabilities.multimodal ? ['text', 'image'] : ['text'],
    benchmark: deps.benchmarkFor?.(model) ?? null,
  };
}

/** A metered input price for ordering; free and subscription count as zero, unpriced as unknown. */
function inputPrice(facts: ModelFacts): number | undefined {
  if (facts.price === 'free' || facts.price === 'subscription') return 0;
  if (facts.price === 'unpriced' || facts.price === undefined) return undefined;
  return facts.price.input;
}

const byBenchmarkDesc = (a: ModelFacts, b: ModelFacts): number => (b.benchmark ?? -1) - (a.benchmark ?? -1);
const byPriceAsc = (a: ModelFacts, b: ModelFacts): number => (inputPrice(a) ?? Infinity) - (inputPrice(b) ?? Infinity);
const byPriceDesc = (a: ModelFacts, b: ModelFacts): number => (inputPrice(b) ?? -1) - (inputPrice(a) ?? -1);

/**
 * The order candidates are read in for a tier, from published facts only:
 * the strongest published benchmark then the highest price for premium, the
 * strongest benchmark then the lowest price for standard, the lowest price
 * for economy. It only bounds which models are read; the readings decide.
 */
export function shortlistOrder(tier: RouteTier): (a: ModelFacts, b: ModelFacts) => number {
  if (tier === 'premium') return (a, b) => byBenchmarkDesc(a, b) || byPriceDesc(a, b) || a.registryKey.localeCompare(b.registryKey);
  if (tier === 'standard') return (a, b) => byBenchmarkDesc(a, b) || byPriceAsc(a, b) || a.registryKey.localeCompare(b.registryKey);
  return (a, b) => byPriceAsc(a, b) || a.registryKey.localeCompare(b.registryKey);
}

/** Catalog models a configured, healthy provider serves that meet the hard requirements. */
export function eligibleModels(deps: RoutePlannerDeps, requires: RouteRequirements = {}, selectedProvider?: string): ModelDefinition[] {
  const configured = new Set(deps.catalog.getConfiguredProviderIds());
  const health = deps.providerHealth?.();
  const needsTools = requires.toolCalling ?? true;
  return deps.catalog.listModels().filter((model) => {
    const provider = selectedProvider && sameProviderCatalog(model.provider, selectedProvider) ? selectedProvider : model.provider;
    if (!model.selectable || !configured.has(provider)) return false;
    const status = health?.get(provider)?.status;
    if (status !== undefined && UNUSABLE.has(status)) return false;
    if (needsTools && !model.capabilities.toolCalling) return false;
    if (requires.imageInput && !model.capabilities.multimodal) return false;
    if (requires.minContextTokens !== undefined && deps.catalog.getContextWindowForModel(model) < requires.minContextTokens) return false;
    return true;
  });
}

function choiceContext(request: RoutePlanRequest, reading: RequestReading): { [key: string]: JsonValue } {
  return {
    work: request.brief,
    purpose: request.purpose,
    tier: reading.tier,
    ...(reading.readings === undefined ? {} : {
      intent: reading.readings.intent.choice,
      domain: reading.readings.domain.choice,
      language: reading.readings.language.choice,
    }),
    ...(request.originalSource === undefined ? {} : { originalSource: { goal: request.originalSource.goal, criteria: [...request.originalSource.criteria] } }),
  };
}

export interface TierPool {
  readonly tier: RouteTier;
  readonly members: readonly ModelFacts[];
}

/**
 * The models of one tier: candidates ordered by the tier's published facts,
 * read a shortlist at a time (remembered per model) until the tier holds
 * enough candidates to choose among or the read rounds run out.
 */
export async function poolFor(deps: { readonly tiers: Pick<ModelTierStore, 'known' | 'readMany'> }, candidates: readonly ModelFacts[], tier: RouteTier, request: RoutePlanRequest): Promise<TierPool> {
  const sorted = [...candidates].sort(shortlistOrder(tier));
  const inTier = (facts: ModelFacts): boolean => deps.tiers.known(facts)?.tier === tier;
  const readOptions = { site: 'routing.route-planner.model-tier', ...(request.signal ? { signal: request.signal } : {}), ...(request.beforeAttempt ? { beforeAttempt: request.beforeAttempt } : {}), ...(request.onRetry ? { onRetry: request.onRetry } : {}) };
  for (let round = 0; round < TIER_READ_ROUNDS && sorted.filter(inTier).length < CHOICE_SHORTLIST; round++) {
    const shortlist = sorted.filter((facts) => deps.tiers.known(facts) === undefined).slice(0, TIER_READ_SHORTLIST);
    if (shortlist.length === 0) break;
    await deps.tiers.readMany(shortlist, readOptions);
    if (shortlist.some((facts) => deps.tiers.known(facts)?.tier === undefined)) throw new JudgmentHeldError();
  }
  return { tier, members: sorted.filter(inTier) };
}

function describe(reading: RequestReading, pool: TierPool, pick: Selection, chosen: string, eligible: number): string {
  const r = reading.readings;
  const parts = [
    `tier ${reading.tier} (${reading.tierBecause})`,
    ...(r === undefined ? [] : [`intent ${r.intent.choice}, domain ${r.domain.choice}, language ${r.language.choice}, difficulty ${r.difficulty.score.toFixed(1)}/3, risk ${r.risk.score.toFixed(1)}/3`]),
  ];
  if (pool.tier !== reading.tier) parts.push(`no fitting ${reading.tier} model is configured, so the ${pool.tier} tier was used`);
  parts.push(`chose ${chosen} from ${pool.members.length} ${pool.tier} candidates of ${eligible} eligible models (pick ${pick.pick.confidence.toFixed(2)}, ${pick.outcome})`);
  return parts.join('; ');
}

/**
 * The route without a decision model: the session's selected model when the
 * catalog lists it as eligible for this work (tool calling, context, image
 * input, a healthy configured provider), else, with no selection, the first
 * eligible model in the tier's published-facts order with the next ones as
 * failover. No request is made; the reason says no decision model chose it.
 */
async function routeWithoutDecisionModel(deps: RoutePlannerDeps, request: RoutePlanRequest): Promise<PlannedRoute> {
  const reading = unassessedRequestReading(request);
  const hasPool = Boolean(request.modelPool?.enabled && request.modelPool.entries.length > 0);
  const rawAvailable = eligibleModels(deps, request.requires, hasPool ? undefined : request.selectedModel?.provider);
  const poolFilter = hasPool
    ? filterModelsByPoolWithDiagnostics(rawAvailable, request.modelPool!, {
        resolveModelPricing: (modelRef, providerId) => deps.catalog.resolveModelPricing(modelRef, providerId),
      })
    : null;
  const available = poolFilter ? poolFilter.models : rawAvailable;
  const selected = request.selectedModel;
  if (selected && !hasPool) {
    const model = available.find((candidate) => candidate.registryKey === selected.registryKey)
      ?? available.find((candidate) => sameProviderCatalog(candidate.provider, selected.provider) && candidate.id === selected.id);
    if (!model) {
      throw new NoRouteError(`The session's model ${selected.displayName} is not available for this work (a configured, healthy provider with tool calling, the context window and image input it needs), and no decision model is in use to choose another in its family.`);
    }
    return {
      model: model.registryKey, provider: selected.provider, modelId: model.id, fallbackModels: [],
      tier: reading.tier, chosenTier: reading.tier, request: reading,
      reason: `No decision model is in use: the work was not read and goes to the session's model ${model.registryKey}.`,
    };
  }
  if (available.length === 0) {
    if (poolFilter?.diagnostic) {
      throw new NoRouteError(poolFilter.diagnostic);
    }
    throw new NoRouteError('No configured, healthy provider serves a model that meets this work\'s requirements (tool calling, context window, image input).');
  }
  await deps.prepareBenchmarks?.(available, request.signal);
  request.signal?.throwIfAborted();
  const ordered = available.map((model) => ({ model, facts: factsFor(deps, model) }))
    .sort((a, b) => shortlistOrder(reading.tier)(a.facts, b.facts));
  const [first, ...rest] = ordered;
  const poolEntry = hasPool
    ? findMatchingPoolEntry(request.modelPool, first!.model.provider, first!.model.id)
    : undefined;
  return {
    model: first!.model.registryKey, provider: first!.model.provider, modelId: first!.model.id,
    fallbackModels: rest.slice(0, FALLBACK_ROUTES).map(({ model }) => model.registryKey),
    ...(poolEntry?.defaultEffort ? { reasoningEffort: poolEntry.defaultEffort } : {}),
    tier: reading.tier, chosenTier: reading.tier, request: reading,
    reason: `No decision model is in use: the work was not read; ${first!.model.registryKey} is the first of ${available.length} eligible models in the ${reading.tier} order of published facts (benchmark and price), unranked by fit.`,
  };
}

export function createRoutePlanner(deps: RoutePlannerDeps): RoutePlanner {
  return {
    async planRoute(request) {
      request.signal?.throwIfAborted();
      if (isClassicOperation()) return routeWithoutDecisionModel(deps, request);
      const signalOption = { ...(request.signal ? { signal: request.signal } : {}), ...(request.beforeAttempt ? { beforeAttempt: request.beforeAttempt } : {}), ...(request.onRetry ? { onRetry: request.onRetry } : {}) };
      const reading = await readRequest(request, { site: 'routing.route-planner.request', ...signalOption });
      const hasPool = Boolean(request.modelPool?.enabled && request.modelPool.entries.length > 0);
      const available = eligibleModels(deps, request.requires, hasPool ? undefined : request.selectedModel?.provider);
      const poolFilter = hasPool
        ? filterModelsByPoolWithDiagnostics(available, request.modelPool!, {
            resolveModelPricing: (modelRef, providerId) => deps.catalog.resolveModelPricing(modelRef, providerId),
          })
        : null;
      const eligible = poolFilter
        ? poolFilter.models
        : request.selectedModel
          ? await withinSelectedFamily(available, request.selectedModel, signalOption)
          : available;
      if (eligible.length === 0) {
        if (poolFilter?.diagnostic) {
          throw new NoRouteError(poolFilter.diagnostic);
        }
        throw new NoRouteError('No configured, healthy provider serves a model that meets this work\'s requirements (tool calling, context window, image input).');
      }
      await deps.prepareBenchmarks?.(eligible, request.signal);
      request.signal?.throwIfAborted();
      const facts = eligible.map((model) => factsFor(deps, model));
      const byKey = new Map(eligible.map((model) => [model.registryKey, model]));
      for (const tier of tierSearchOrder(reading.tier)) {
        const pool = await poolFor(deps, facts, tier, request);
        if (pool.members.length === 0) continue;
        const shortlist = pool.members;
        const candidates: Candidate[] = shortlist.map((member) => ({ id: member.registryKey, content: { ...modelFactsState(member), tier } }));
        assertJudgmentInput({ context: choiceContext(request, reading), candidates });
        const port = judgmentPort('routing.route-planner.choice'), modelVersion = port.model;
        const current = () => { request.signal?.throwIfAborted(); assertSynchronousJudgmentGuard(() => request.beforeAttempt?.()); if (judgmentPort('routing.route-planner.choice') !== port || port.model !== modelVersion) throw new JudgmentHeldError(); };
        let poolCandidates = candidates;
        let pick: Selection | undefined;
        const fits: Record<string, import('@goodvibes/judgment').YesNoReading> = {};
        while (poolCandidates.length) {
          const winners: Candidate[] = [];
          for (let offset = 0; offset < poolCandidates.length; offset += 64) {
            const group = poolCandidates.slice(offset, offset + 64);
            current();
            const selection = await modelChoice.select(port, choiceContext(request, reading), group, { ...signalOption, site: 'routing.route-planner.choice', beforeAttempt: current });
            current();
            // The catalog already establishes that these models can execute.
            // Compose both Jev readings into a ranking, not an approval gate.
            const support = (id: string): number => (selection.pick.probabilities[id] ?? 0) * (selection.fits[id]?.probability ?? 0);
            const winner = [...group].sort((a, b) => support(b.id) - support(a.id))[0]!;
            Object.assign(fits, selection.fits); pick = { ...selection, chosen: winner.id };
            winners.push(winner);
            selection.recordAction(`advance:${winner.id}; ranked by choice probability times fit probability`);
          }
          if (poolCandidates.length <= 64) break;
          poolCandidates = winners;
        }
        if (!pick?.chosen || pick.chosen === NONE) continue;
        pick = { ...pick, fits };
        const model = byKey.get(pick.chosen!)!;
        const fallbackModels = shortlist
          .map((member) => member.registryKey)
          .filter((key) => key !== pick.chosen)
          .sort((a, b) => pick.fits[b]!.probability - pick.fits[a]!.probability)
          .slice(0, FALLBACK_ROUTES);
        pick.recordAction(`route:${pick.chosen}`);
        reading.recordAction(`tier:${reading.tier}`);
        const poolEntry = hasPool
          ? findMatchingPoolEntry(request.modelPool, model.provider, model.id)
          : undefined;
        return {
          model: model.registryKey,
          provider: model.provider,
          modelId: model.id,
          fallbackModels,
          ...(poolEntry?.defaultEffort ? { reasoningEffort: poolEntry.defaultEffort } : {}),
          tier: reading.tier,
          chosenTier: tier,
          reason: describe(reading, pool, pick, model.registryKey, eligible.length),
          request: reading,
          pick,
        };
      }
      throw new NoRouteError(`No configured model fits this work: none of the ${eligible.length} eligible models read as able to do it in any tier.`);
    },
  };
}
