import type {
  ChatRequest,
  ChatResponse,
  LLMProvider,
  ProviderMessage,
  ProviderModelSource,
  ProviderRuntimeMetadata,
} from './interface.js';
import type {
  DecisionRouterPrepareInput,
  PreparedDecisionRoute,
} from './decision-router.js';
import {
  chatWithDecisionRoute,
  isInsideRoutingScope,
  runInsideRoutingScope,
} from './decision-router.js';
import { resolveEffortForModelSurface } from './reasoning-effort-surface.js';
import type { ModelDefinition } from './registry-types.js';

export interface VirtualModelRouteContext {
  readonly virtualModelId: string;
  readonly messages: readonly ProviderMessage[];
  readonly turnNumber: number;
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
  /** Branch-scoped durable state restored from the conversation DAG's `route_state` entries. */
  readonly routeState: Readonly<Record<string, unknown>>;
  /** Persist updated branch-scoped route state on the active conversation tree branch. */
  readonly setRouteState: (next: Record<string, unknown>) => void;
  readonly availableModels: () => readonly ModelDefinition[];
  readonly signal?: AbortSignal | undefined;
}

export interface VirtualModelRouteDecision {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string | undefined;
  readonly reason?: string | undefined;
  /** Optional branch-scoped route state update to persist automatically. */
  readonly routeState?: Record<string, unknown> | undefined;
}

export interface VirtualModelDefinition {
  /** Model id exposed under the virtual provider (e.g. 'smart-router' -> 'virtual:smart-router'). */
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  /** Optional provider namespace; defaults to 'virtual'. */
  readonly providerName?: string | undefined;
  /** Resolve the concrete backend provider, model, and optional reasoning effort for this turn. */
  readonly route: (context: VirtualModelRouteContext) => VirtualModelRouteDecision | Promise<VirtualModelRouteDecision>;
}

export interface VirtualModelProviderHost {
  readonly resolveTarget: (target: { readonly provider: string; readonly model: string }) => {
    readonly provider: LLMProvider;
    readonly model: ModelDefinition;
  };
  readonly listModels: () => readonly ModelDefinition[];
  readonly readRouteState?: ((sessionId?: string) => Record<string, unknown>) | undefined;
  readonly writeRouteState?: ((virtualModelId: string, state: Record<string, unknown>, sessionId?: string) => void) | undefined;
}

/**
 * Host provider backing programmatic virtual models registered via
 * `ProviderRegistry.registerVirtualModel(...)` or `PluginAPI.registerVirtualModel(...)`.
 *
 * Shares the exact same `routingScope` AsyncLocalStorage recursion fence as
 * `DecisionRouterProvider` so a virtual model can never recurse into itself
 * or another virtual provider.
 */
export interface VirtualModelRouteStateHooks {
  readonly readRouteState?: ((sessionId?: string) => Record<string, unknown>) | undefined;
  readonly writeRouteState?: ((virtualModelId: string, state: Record<string, unknown>, sessionId?: string) => void) | undefined;
}

export class VirtualModelProvider implements LLMProvider {
  readonly name: string;
  readonly modelSource: ProviderModelSource = { kind: 'dated-static', asOf: '2026-12-03' };
  readonly credentialAuthority = 'anonymous' as const;

  private readonly definitions = new Map<string, VirtualModelDefinition>();
  private readonly routeStateHooks = new Map<string, VirtualModelRouteStateHooks>();
  private activeModelId: string | undefined;

  constructor(
    name: string,
    private readonly host: VirtualModelProviderHost,
  ) {
    this.name = name;
  }

  get models(): string[] {
    return [...this.definitions.keys()];
  }

  addDefinition(def: VirtualModelDefinition, hooks?: VirtualModelRouteStateHooks): () => boolean {
    const id = def.id.trim();
    if (!id) throw new Error('Virtual model definition requires a non-empty id.');
    this.definitions.set(id, def);
    if (hooks && (hooks.readRouteState || hooks.writeRouteState)) {
      this.routeStateHooks.set(id, hooks);
    } else {
      this.routeStateHooks.delete(id);
    }
    this.activeModelId ??= id;
    return () => {
      if (this.definitions.get(id) === def) {
        this.definitions.delete(id);
        this.routeStateHooks.delete(id);
        if (this.activeModelId === id) {
          this.activeModelId = this.definitions.keys().next().value;
        }
        return true;
      }
      return false;
    };
  }

  hasDefinition(id: string): boolean {
    return this.definitions.has(id);
  }

  isConfigured(): boolean {
    return this.definitions.size > 0;
  }

  describeRuntime(): ProviderRuntimeMetadata {
    const count = this.definitions.size;
    const detail = count > 0
      ? `${count} programmatic virtual model${count === 1 ? '' : 's'} registered. Target providers keep their own auth requirements.`
      : 'No virtual models are currently registered.';
    return {
      auth: {
        mode: 'anonymous',
        configured: count > 0,
        detail,
        routes: [{
          route: 'anonymous',
          label: 'Programmatic virtual router',
          configured: count > 0,
          usable: count > 0,
          freshness: count > 0 ? 'healthy' : 'unconfigured',
          detail,
        }],
      },
      setup: {
        description: 'Programmatic virtual models registered by host code or plugins that route each turn to a configured provider and model with branch-scoped state.',
      },
      models: { models: this.models },
    };
  }

  async prepareRoute(
    input: DecisionRouterPrepareInput & { readonly modelId?: string | undefined },
  ): Promise<PreparedDecisionRoute> {
    if (isInsideRoutingScope()) {
      throw new Error('Nested virtual model routes are forbidden.');
    }
    input.signal?.throwIfAborted();
    input.assertCurrent?.();

    const requestedId = input.modelId?.trim() || this.activeModelId || this.models[0];
    const def = requestedId ? this.definitions.get(requestedId) : undefined;
    if (!def) {
      throw new Error(`Virtual model "${requestedId ?? '(none)'}" is not registered on provider "${this.name}".`);
    }

    const sessionId = input.context?.sessionId;
    const turnId = input.context?.turnId;
    const canonicalId = def.id.trim();
    const modelHooks = this.routeStateHooks.get(canonicalId);
    const readState = modelHooks?.readRouteState ?? this.host.readRouteState;
    const writeState = modelHooks?.writeRouteState ?? this.host.writeRouteState;
    let routeState: Record<string, unknown> = readState?.(sessionId) ?? {};
    let stateMutated = false;

    const userTurns = input.messages.filter((m) => m.role === 'user').length;
    const decision = await runInsideRoutingScope(() => def.route({
      virtualModelId: canonicalId,
      messages: input.messages,
      turnNumber: Math.max(1, userTurns),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      routeState: Object.freeze({ ...routeState }),
      setRouteState: (next) => {
        routeState = { ...next };
        stateMutated = true;
      },
      availableModels: () => this.host.listModels(),
      ...(input.signal ? { signal: input.signal } : {}),
    }));

    input.signal?.throwIfAborted();
    input.assertCurrent?.();

    if (decision.routeState) {
      routeState = { ...decision.routeState };
      stateMutated = true;
    }

    const resolved = this.host.resolveTarget({
      provider: decision.provider,
      model: decision.model,
    });
    if (
      resolved.provider instanceof VirtualModelProvider
      || resolved.provider.name === 'decision-router'
      || typeof resolved.provider.prepareRoute === 'function'
    ) {
      throw new Error(`Virtual model "${canonicalId}" cannot route to another virtual model ("${decision.provider}:${decision.model}").`);
    }

    const effort = resolveEffortForModelSurface(decision.reasoningEffort, resolved.model);

    if (stateMutated) {
      writeState?.(canonicalId, routeState, sessionId);
    }

    const assertCurrent = (): void => {
      input.signal?.throwIfAborted();
      input.assertCurrent?.();
    };

    return {
      provider: resolved.provider,
      model: resolved.model,
      effort,
      info: {
        category: canonicalId,
        resolvedCategory: decision.reason ?? canonicalId,
        provider: resolved.provider.name,
        model: resolved.model.id,
        ...(decision.reasoningEffort ? { requestedEffort: decision.reasoningEffort } : {}),
        ...(effort.value ? { effort: effort.value } : {}),
        ...(effort.note ? { effortNote: effort.note } : {}),
        expandedContext: false,
        decisionIds: [],
        decisionModels: [],
      },
      assertCurrent,
    };
  }

  async chat(params: ChatRequest): Promise<ChatResponse> {
    if (isInsideRoutingScope()) {
      throw new Error('Nested virtual model routes are forbidden.');
    }
    const owner = new AbortController();
    const signal = params.signal ? AbortSignal.any([params.signal, owner.signal]) : owner.signal;
    try {
      const prepared = await this.prepareRoute({
        modelId: params.model,
        messages: params.messages,
        signal,
        ...(params.routingContext !== undefined ? { context: params.routingContext } : {}),
        ...(params.beforeAttempt !== undefined ? { beforeAttempt: params.beforeAttempt } : {}),
      });
      prepared.assertCurrent();
      return await chatWithDecisionRoute(prepared, {
        ...params,
        signal,
        model: prepared.model.id,
        reasoningEffort: prepared.effort.value,
        reasoningEffortSpec: prepared.effort.spec,
        beforeAttempt: async () => {
          prepared.assertCurrent();
          await params.beforeAttempt?.();
          prepared.assertCurrent();
        },
      });
    } finally {
      owner.abort();
    }
  }
}
