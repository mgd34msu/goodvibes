/**
 * routes/harnesses.ts
 *
 * Handlers for `harnesses.list` and `harnesses.select`: read-only discovery of
 * installed ToS-safe hosted CLI harnesses (`claude`, `codex`, `agy`, `opencode`,
 * `claude-code-acp`) alongside GoodVibes Native, and per-session selection that
 * binds directly to real `HostedSessionManager` and `CompanionChatManager`
 * sessions with full ownership and in-flight turn enforcement.
 */
import type { GatewayMethodCatalog } from '../method-catalog.js';
import type { GatewayMethodHandler, GatewayMethodInvocation } from '../method-catalog-shared.js';
import {
  ANTIGRAVITY_PAUSED_MESSAGE,
  CrossProviderHarnessMismatchError,
  HOSTED_HARNESS_SELECTION_IDS,
  HostedHarnessPausedError,
  HostedHarnessProviderService,
  KNOWN_HOSTED_HARNESSES,
  discoverHostedHarnesses,
  isHarnessPaused,
  isManagedAuthHarnessId,
  type DiscoveredHostedHarness,
  type HostedHarnessId,
  type HostedHarnessSelectionId,
  type HostedHarnessTransport,
} from '../../harnesses/index.js';
import type { HostedSessionManager } from '../../hosted-sessions/manager.js';
import { summarizeError } from '../../utils/error-display.js';
import { GatewayVerbError } from './gateway-verb-error.js';
import { toGatewayVerbError } from './hosted-sessions.js';
import { readInvocationParams, requireStringValue } from './invocation-params.js';
import { admitOnSession, mayReadSessionMetadata } from './session-admission.js';

export interface HarnessCatalogEntry {
  readonly id: HostedHarnessSelectionId;
  readonly title: string;
  readonly transport: 'native' | HostedHarnessTransport;
  readonly available: boolean;
  readonly binaryPath?: string | undefined;
  readonly setupNote?: string | undefined;
}

/** Narrow structural view of `CompanionChatManager` needed by the harness routes. */
export interface HarnessCompanionChatService {
  getSession(sessionId: string): {
    readonly id: string;
    readonly status: string;
    readonly createdBy?: string | undefined;
    readonly harness?: HostedHarnessSelectionId | undefined;
  } | null;
  getHarness(sessionId: string): HostedHarnessSelectionId | null;
  setHarness(sessionId: string, harness: HostedHarnessSelectionId): Promise<unknown>;
  isTurnInFlight?(sessionId: string): boolean;
}

export interface HarnessGatewayDeps {
  /** Read-only discovery seam (defaults to `discoverHostedHarnesses`). */
  readonly discover?: (() => DiscoveredHostedHarness[]) | undefined;
  /** Optional live hosted-session manager; hosted session selections persist there. */
  readonly hostedSessions?: Pick<HostedSessionManager, 'get' | 'getHarness' | 'setHarness' | 'ownersOf'> | null | undefined;
  /** Optional live companion-chat manager; WebUI chat session selections persist and execute there. */
  readonly companionChat?: HarnessCompanionChatService | null | undefined;
  /** Configured default session harness (`provider.harness`), falling back to `'native'`. */
  readonly defaultHarness?: (() => HostedHarnessSelectionId) | undefined;
  /** Shared T3-parity provider service for auth flows, live quota limits, and dynamic model discovery. */
  readonly providerService?: HostedHarnessProviderService | undefined;
}

const HARNESS_DISPLAY_TITLES: Readonly<Record<HostedHarnessId, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity (agy)',
  muse: 'Muse Code',
  opencode: 'OpenCode',
  acp: 'ACP',
};

function isHarnessSelectionId(value: string): value is HostedHarnessSelectionId {
  return (HOSTED_HARNESS_SELECTION_IDS as readonly string[]).includes(value);
}

function requirePrincipal(invocation: GatewayMethodInvocation): void {
  if (!invocation.context.principalId) {
    throw new GatewayVerbError(
      'Sign in first: listing or selecting a hosted CLI harness needs a signed-in user or a paired device.',
      'UNAUTHENTICATED',
      401,
    );
  }
}

type ResolvedHarnessSession =
  | {
      readonly kind: 'hosted';
      readonly owners: readonly string[];
    }
  | {
      readonly kind: 'companion';
      readonly status: string;
      readonly harness: HostedHarnessSelectionId | undefined;
      readonly owners: readonly string[];
    };

function resolveTargetSession(
  deps: HarnessGatewayDeps,
  sessionId: string,
): ResolvedHarnessSession | null {
  const hosted = deps.hostedSessions?.get(sessionId) ?? null;
  if (hosted && deps.hostedSessions) {
    return {
      kind: 'hosted',
      owners: deps.hostedSessions.ownersOf(sessionId),
    };
  }
  const companion = deps.companionChat?.getSession(sessionId) ?? null;
  if (companion && deps.companionChat) {
    return {
      kind: 'companion',
      status: companion.status,
      harness: companion.harness,
      owners: companion.createdBy ? [companion.createdBy] : [],
    };
  }
  return null;
}

function mapCompanionHarnessError(error: unknown): never {
  if (error instanceof GatewayVerbError) throw error;
  if (error instanceof HostedHarnessPausedError) {
    throw new GatewayVerbError(error.message, 'HARNESS_DISABLED', 403, 'harness');
  }
  if (error instanceof CrossProviderHarnessMismatchError) {
    throw new GatewayVerbError(error.message, 'CROSS_PROVIDER_HARNESS_MISMATCH', 400, 'harness');
  }
  if (error !== null && typeof error === 'object') {
    const candidate = error as { readonly code?: unknown; readonly status?: unknown; readonly message?: unknown; readonly refusal?: { readonly code?: unknown; readonly status?: unknown; readonly reason?: unknown } };
    const refusalCode = candidate.refusal?.code;
    const refusalStatus = candidate.refusal?.status;
    if (typeof refusalCode === 'string' && typeof refusalStatus === 'number') {
      const msg = typeof candidate.refusal?.reason === 'string'
        ? candidate.refusal.reason
        : (error instanceof Error ? error.message : 'Harness selection refused.');
      throw new GatewayVerbError(msg, refusalCode, refusalStatus, 'sessionId');
    }
    if (typeof candidate.code === 'string' && typeof candidate.status === 'number') {
      const msg = typeof candidate.message === 'string'
        ? candidate.message
        : (error instanceof Error ? error.message : 'Harness selection refused.');
      throw new GatewayVerbError(msg, candidate.code, candidate.status, 'sessionId');
    }
  }
  throw error;
}

/**
 * Build the complete 6-entry harness catalog (`native`, `claude-code`, `codex`,
 * `antigravity`, `opencode`, `acp`) with availability and resolved binary paths.
 */
export function buildHarnessCatalogEntries(
  discovered: readonly DiscoveredHostedHarness[],
): HarnessCatalogEntry[] {
  const byId = new Map<HostedHarnessId, DiscoveredHostedHarness>();
  for (const item of discovered) {
    byId.set(item.id, item);
  }

  const entries: HarnessCatalogEntry[] = [
    {
      id: 'native',
      title: 'GoodVibes Native',
      transport: 'native',
      available: true,
    },
  ];

  for (const spec of KNOWN_HOSTED_HARNESSES) {
    if (isHarnessPaused(spec.id)) continue;
    const found = byId.get(spec.id);
    const title = HARNESS_DISPLAY_TITLES[spec.id];
    if (found && found.available) {
      entries.push({
        id: spec.id,
        title,
        transport: found.transport,
        available: true,
        binaryPath: found.binaryPath,
        ...(found.setupNote !== undefined ? { setupNote: found.setupNote } : {}),
      });
    } else {
      const binaryName = spec.candidates[0]?.binary ?? spec.id;
      entries.push({
        id: spec.id,
        title,
        transport: spec.transport,
        available: false,
        setupNote: `Install "${binaryName}" in PATH to enable ${title}.`,
      });
    }
  }

  return entries;
}

function createHarnessesListHandler(deps: HarnessGatewayDeps): GatewayMethodHandler {
  const discover = deps.discover ?? ((): DiscoveredHostedHarness[] => discoverHostedHarnesses());
  return async (invocation) => {
    requirePrincipal(invocation);
    const params = readInvocationParams(invocation);
    const rawSessionId = params['sessionId'];
    if (rawSessionId !== undefined && rawSessionId !== null && typeof rawSessionId !== 'string') {
      throw new GatewayVerbError('Invalid sessionId: expected a string', 'INVALID_ARGUMENT', 400, 'sessionId');
    }
    const sessionId = typeof rawSessionId === 'string' && rawSessionId.trim().length > 0
      ? rawSessionId.trim()
      : undefined;

    const configuredDefault = deps.defaultHarness?.() ?? 'native';
    let activeHarness: HostedHarnessSelectionId = configuredDefault;
    if (sessionId) {
      const target = resolveTargetSession(deps, sessionId);
      if (!target) {
        throw new GatewayVerbError(
          `Session ${sessionId} was not found.`,
          'SESSION_NOT_FOUND',
          404,
          'sessionId',
        );
      }
      if (!mayReadSessionMetadata(invocation, target.owners)) {
        throw new GatewayVerbError(
          `Session ${sessionId} was not created by this credential or shared with it, so its harness selection cannot be read.`,
          'SESSION_NOT_OWNED',
          403,
          'sessionId',
        );
      }
      if (target.kind === 'hosted') {
        activeHarness = deps.hostedSessions!.getHarness(sessionId) ?? configuredDefault;
      } else {
        activeHarness = deps.companionChat?.getHarness(sessionId) ?? target.harness ?? configuredDefault;
      }
    }

    const discovered = discover();
    const harnesses = buildHarnessCatalogEntries(discovered);
    const effectiveActiveHarness: HostedHarnessSelectionId = isHarnessPaused(activeHarness)
      ? 'native'
      : activeHarness;

    return {
      harnesses,
      activeHarness: effectiveActiveHarness,
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  };
}

function createHarnessesSelectHandler(deps: HarnessGatewayDeps): GatewayMethodHandler {
  const discover = deps.discover ?? ((): DiscoveredHostedHarness[] => discoverHostedHarnesses());
  return async (invocation) => {
    requirePrincipal(invocation);
    const params = readInvocationParams(invocation);
    const sessionId = requireStringValue(params['sessionId'], 'sessionId');
    const rawHarness = requireStringValue(params['harness'], 'harness').toLowerCase();
    if (!isHarnessSelectionId(rawHarness)) {
      throw new GatewayVerbError(
        `Invalid harness "${rawHarness}". Choose one of: ${HOSTED_HARNESS_SELECTION_IDS.filter((id) => !isHarnessPaused(id)).join(', ')}.`,
        'INVALID_ARGUMENT',
        400,
        'harness',
      );
    }
    if (isHarnessPaused(rawHarness)) {
      throw new GatewayVerbError(
        ANTIGRAVITY_PAUSED_MESSAGE,
        'HARNESS_DISABLED',
        403,
        'harness',
      );
    }

    const target = resolveTargetSession(deps, sessionId);
    if (!target) {
      throw new GatewayVerbError(
        `Session ${sessionId} was not found.`,
        'SESSION_NOT_FOUND',
        404,
        'sessionId',
      );
    }

    // Enforce real per-session ownership (`session.steer` has subject: 'own').
    admitOnSession(invocation, ['session.steer'], target.owners);

    let binaryPath: string | undefined;
    if (rawHarness !== 'native') {
      const found = discover().find((entry) => entry.id === rawHarness && entry.available);
      if (!found) {
        throw new GatewayVerbError(
          `Hosted CLI harness "${rawHarness}" is not installed in PATH or known install directories.`,
          'HARNESS_NOT_AVAILABLE',
          404,
          'harness',
        );
      }
      binaryPath = found.binaryPath;
    }

    if (target.kind === 'hosted' && deps.hostedSessions) {
      const previousHarness = deps.hostedSessions.getHarness(sessionId) ?? (deps.defaultHarness?.() ?? 'native');
      try {
        await deps.hostedSessions.setHarness(sessionId, rawHarness);
      } catch (error) {
        toGatewayVerbError(error);
      }
      return {
        sessionId,
        harness: rawHarness,
        previousHarness,
        available: true,
        ...(binaryPath !== undefined ? { binaryPath } : {}),
      };
    }

    if (target.kind === 'companion' && deps.companionChat) {
      const previousHarness = deps.companionChat.getHarness(sessionId)
        ?? target.harness
        ?? (deps.defaultHarness?.() ?? 'native');
      if (deps.companionChat.isTurnInFlight?.(sessionId)) {
        throw new GatewayVerbError(
          'Cannot change execution harness while a reply is in flight. Wait for the turn to finish or cancel it first.',
          'SESSION_BUSY',
          409,
          'sessionId',
        );
      }
      try {
        await deps.companionChat.setHarness(sessionId, rawHarness);
      } catch (error) {
        mapCompanionHarnessError(error);
      }
      return {
        sessionId,
        harness: rawHarness,
        previousHarness,
        available: true,
        ...(binaryPath !== undefined ? { binaryPath } : {}),
      };
    }

    throw new GatewayVerbError(
      `Session ${sessionId} was not found.`,
      'SESSION_NOT_FOUND',
      404,
      'sessionId',
    );
  };
}

function isHostedHarnessId(value: string): value is HostedHarnessId {
  return (
    value === 'claude-code'
    || value === 'codex'
    || value === 'antigravity'
    || value === 'muse'
    || value === 'opencode'
    || value === 'acp'
  );
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new GatewayVerbError(`Invalid ${field}: expected a string`, 'INVALID_ARGUMENT', 400, field);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new GatewayVerbError(`Invalid ${field}: expected a boolean`, 'INVALID_ARGUMENT', 400, field);
  }
  return value;
}

function requireHostedHarnessIdParam(params: Record<string, unknown>): HostedHarnessId {
  const raw = requireStringValue(params['harness'], 'harness').toLowerCase();
  if (!isHostedHarnessId(raw)) {
    throw new GatewayVerbError(
      `Invalid harness "${raw}". Choose one of: claude-code, codex, muse, opencode, acp.`,
      'INVALID_ARGUMENT',
      400,
      'harness',
    );
  }
  return raw;
}

function requireManagedAuthHarnessIdParam(params: Record<string, unknown>): 'claude-code' | 'antigravity' {
  const raw = requireStringValue(params['harness'], 'harness').toLowerCase();
  if (isHarnessPaused(raw)) {
    throw new GatewayVerbError(
      ANTIGRAVITY_PAUSED_MESSAGE,
      'HARNESS_DISABLED',
      403,
      'harness',
    );
  }
  if (!isManagedAuthHarnessId(raw)) {
    throw new GatewayVerbError(
      `In-app sign-in is only supported for "claude-code" (got "${raw}").`,
      'INVALID_ARGUMENT',
      400,
      'harness',
    );
  }
  return raw;
}

function mapProviderServiceError(error: unknown): never {
  if (error instanceof GatewayVerbError) throw error;
  if (error instanceof HostedHarnessPausedError) {
    throw new GatewayVerbError(error.message, 'HARNESS_DISABLED', 403, 'harness');
  }
  const message = summarizeError(error);
  if (/not installed/i.test(message)) {
    throw new GatewayVerbError(message, 'HARNESS_NOT_AVAILABLE', 404, 'harness');
  }
  throw new GatewayVerbError(message, 'INVALID_ARGUMENT', 400);
}

/** Attach `harnesses.*` handlers to their catalog descriptors. */
export function registerHarnessGatewayMethods(
  catalog: GatewayMethodCatalog,
  deps: HarnessGatewayDeps = {},
): void {
  // Lazily construct a fallback providerService only if an auth/usage/models verb is
  // actually invoked without an injected service, so registration alone never allocates
  // an undisposed instance.
  let lazyProviderService: HostedHarnessProviderService | undefined = deps.providerService;
  const getProviderService = (): HostedHarnessProviderService => {
    if (!lazyProviderService) {
      lazyProviderService = new HostedHarnessProviderService();
    }
    return lazyProviderService;
  };
  const handlers: Readonly<Record<string, GatewayMethodHandler>> = {
    'harnesses.list': createHarnessesListHandler(deps),
    'harnesses.select': createHarnessesSelectHandler(deps),
    'harnesses.auth.status': async (invocation) => {
      requirePrincipal(invocation);
      const params = readInvocationParams(invocation);
      const harness = requireHostedHarnessIdParam(params);
      const profileId = readOptionalString(params['profileId'], 'profileId');
      try {
        return await getProviderService().getAuthStatus(harness, {
          ...(profileId !== undefined ? { profileId } : {}),
        });
      } catch (error) {
        mapProviderServiceError(error);
      }
    },
    'harnesses.auth.start': async (invocation) => {
      requirePrincipal(invocation);
      const params = readInvocationParams(invocation);
      const harness = requireManagedAuthHarnessIdParam(params);
      const methodId = readOptionalString(params['methodId'], 'methodId');
      const profileId = readOptionalString(params['profileId'], 'profileId');
      const sameMachine = readOptionalBoolean(params['sameMachine'], 'sameMachine');
      try {
        return await getProviderService().startAuth(harness, {
          ...(methodId !== undefined ? { methodId } : {}),
          ...(profileId !== undefined ? { profileId } : {}),
          ...(sameMachine !== undefined ? { sameMachine } : {}),
        });
      } catch (error) {
        mapProviderServiceError(error);
      }
    },
    'harnesses.auth.submitCode': async (invocation) => {
      requirePrincipal(invocation);
      const params = readInvocationParams(invocation);
      const harness = requireManagedAuthHarnessIdParam(params);
      const flowId = requireStringValue(params['flowId'], 'flowId');
      const code = requireStringValue(params['code'], 'code');
      const profileId = readOptionalString(params['profileId'], 'profileId');
      try {
        return await getProviderService().submitAuthCode(harness, flowId, code, {
          ...(profileId !== undefined ? { profileId } : {}),
        });
      } catch (error) {
        mapProviderServiceError(error);
      }
    },
    'harnesses.auth.cancel': async (invocation) => {
      requirePrincipal(invocation);
      const params = readInvocationParams(invocation);
      const harness = requireManagedAuthHarnessIdParam(params);
      const flowId = readOptionalString(params['flowId'], 'flowId');
      const profileId = readOptionalString(params['profileId'], 'profileId');
      try {
        return await getProviderService().cancelAuth(harness, {
          ...(flowId !== undefined ? { flowId } : {}),
          ...(profileId !== undefined ? { profileId } : {}),
        });
      } catch (error) {
        mapProviderServiceError(error);
      }
    },
    'harnesses.auth.logout': async (invocation) => {
      requirePrincipal(invocation);
      const params = readInvocationParams(invocation);
      const harness = requireManagedAuthHarnessIdParam(params);
      const profileId = readOptionalString(params['profileId'], 'profileId');
      try {
        return await getProviderService().logout(harness, {
          ...(profileId !== undefined ? { profileId } : {}),
        });
      } catch (error) {
        mapProviderServiceError(error);
      }
    },
    'harnesses.usage': async (invocation) => {
      requirePrincipal(invocation);
      const params = readInvocationParams(invocation);
      const harness = requireHostedHarnessIdParam(params);
      const profileId = readOptionalString(params['profileId'], 'profileId');
      const forceRefresh = readOptionalBoolean(params['forceRefresh'], 'forceRefresh');
      try {
        return await getProviderService().getUsageLimits(harness, {
          ...(profileId !== undefined ? { profileId } : {}),
          ...(forceRefresh !== undefined ? { forceRefresh } : {}),
        });
      } catch (error) {
        mapProviderServiceError(error);
      }
    },
    'harnesses.models': async (invocation) => {
      requirePrincipal(invocation);
      const params = readInvocationParams(invocation);
      const harness = requireHostedHarnessIdParam(params);
      const profileId = readOptionalString(params['profileId'], 'profileId');
      const forceRefresh = readOptionalBoolean(params['forceRefresh'], 'forceRefresh');
      try {
        const models = await getProviderService().listModels(harness, {
          ...(profileId !== undefined ? { profileId } : {}),
          ...(forceRefresh !== undefined ? { forceRefresh } : {}),
        });
        return {
          harnessId: harness,
          profileId: profileId ?? 'default',
          models,
        };
      } catch (error) {
        mapProviderServiceError(error);
      }
    },
  };
  for (const [methodId, handler] of Object.entries(handlers)) {
    const descriptor = catalog.get(methodId);
    if (descriptor) {
      catalog.register(descriptor, handler, { replace: true });
    }
  }
}
