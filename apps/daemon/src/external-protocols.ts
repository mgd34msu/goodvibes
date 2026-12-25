import { randomUUID } from 'node:crypto';
import { holdsOnlyStarted, type DriverId, type EventEnvelope, type ProjectRecord, type SessionRecord } from '@goodvibes/contracts';
import { RELAY_CODE_HEADER, STEP_UP_ASSERTION_HEADER } from './opt-in-ports.ts';
import { redactExportText, redactLocalText } from '@goodvibes/redaction';
import {
  authorizePrincipalSessionScope,
  buildDefaultExportRedactionContext,
  createSessionScopeLookup,
  isGuestPrincipal,
  isRelayedHttpRequest,
  isUserPrincipal,
  linkSessionLimit,
  relayStepUpVerifiedStorage,
  requestPrincipalStorage,
  toPrincipalKey,
  type ActiveSseClient,
  type AuthPrincipal,
  type DeviceAuthKind,
  type ResolvedRequestAuth,
} from './auth-principals.ts';
import { getPrincipalRedactionContext } from './principal-isolation.ts';
import type { DaemonContext } from './daemon-context.ts';
import type { HttpRequestContext } from './http/loopback-uid.ts';
import { BodyTooLargeError, readBoundedRequestText, type HttpRequestHelpers } from './http/shared.ts';
import { resolveTurnDriver } from './turn-driver.ts';

// ---------------------------------------------------------------------------
// External Protocol Surfaces:
// - OpenAI-compatible `POST /v1/chat/completions` (JSON + SSE `stream: true`)
// - Durable Async Runs `POST /v1/runs` & `GET /v1/runs/:id`
// - A2A `GET /.well-known/agent.json` & `POST /a2a` (`tasks/{send,get,cancel,sendSubscribe}`)
// ---------------------------------------------------------------------------

const MAX_PROTOCOL_BODY_BYTES = 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;
const MAX_TRACKED_RUNS = 500;
const MAX_PERSISTED_RUNS = 2_000;
const RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_OPENAI_SSE_PENDING_BYTES = 4 * 1024 * 1024;
export const MAX_OPENAI_SSE_PENDING_EVENTS = 512;

interface TrackedExternalRun {
  readonly id: string;
  readonly kind: 'run' | 'a2a';
  readonly sessionId: string;
  readonly principalKey: string;
  readonly model?: string | undefined;
  readonly createdAt: number;
  turnId?: string | undefined;
  status: 'queued' | 'running' | 'suspended' | 'completed' | 'failed' | 'canceled';
  output?: string | undefined;
  error?: string | undefined;
  unsub?: (() => void) | undefined;
  updatedAt: number;
}

interface TurnCompletionOutcome {
  readonly status: 'completed' | 'failed' | 'canceled';
  readonly content: string;
  readonly error?: string | undefined;
  readonly turnId?: string | undefined;
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (part && typeof part === 'object') {
        const rec = part as Record<string, unknown>;
        if (typeof rec['text'] === 'string') parts.push(rec['text']);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractA2aMessageText(message: unknown): string {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return '';
  const rec = message as Record<string, unknown>;
  if (typeof rec['text'] === 'string') return rec['text'];
  const parts = rec['parts'];
  if (Array.isArray(parts)) {
    const texts: string[] = [];
    for (const p of parts) {
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        const pr = p as Record<string, unknown>;
        if (typeof pr['text'] === 'string') texts.push(pr['text']);
      }
    }
    return texts.join('\n');
  }
  return '';
}

function mapRunStatusToA2aState(
  status: TrackedExternalRun['status'],
): 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'canceled' {
  switch (status) {
    case 'queued':
      return 'submitted';
    case 'running':
      return 'working';
    case 'suspended':
      return 'input-required';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'canceled';
  }
}

export class ExternalProtocolsHandler {
  private readonly rateBuckets = new Map<string, number[]>();
  private readonly runsById = new Map<string, TrackedExternalRun>();
  private readonly sessionScopeLookup: ReturnType<typeof createSessionScopeLookup>;

  constructor(private readonly daemon: DaemonContext) {
    this.sessionScopeLookup = createSessionScopeLookup(daemon.sink, daemon.fleet);
    this.reconcilePersistedRunsOnBoot();
  }

  private persistRun(run: TrackedExternalRun): void {
    if (this.daemon.sink.isClosed()) return;
    const secrets = this.daemon.secretValuesProvider();
    this.daemon.sink.upsertExternalProtocolRun({
      id: run.id,
      kind: run.kind,
      sessionId: run.sessionId,
      principalKey: run.principalKey,
      ...(run.model !== undefined ? { model: run.model } : {}),
      ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
      status: run.status,
      ...(run.output !== undefined ? { output: redactLocalText(run.output, secrets) } : {}),
      ...(run.error !== undefined ? { error: redactLocalText(run.error, secrets) } : {}),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    });
  }

  private getRunById(id: string): TrackedExternalRun | undefined {
    const cached = this.runsById.get(id);
    if (cached) return cached;
    const persisted = this.daemon.sink.getExternalProtocolRun(id);
    if (!persisted) return undefined;
    const hydrated: TrackedExternalRun = {
      id: persisted.id,
      kind: persisted.kind,
      sessionId: persisted.sessionId,
      principalKey: persisted.principalKey,
      ...(persisted.model !== undefined ? { model: persisted.model } : {}),
      ...(persisted.turnId !== undefined ? { turnId: persisted.turnId } : {}),
      status: persisted.status,
      ...(persisted.output !== undefined ? { output: persisted.output } : {}),
      ...(persisted.error !== undefined ? { error: persisted.error } : {}),
      createdAt: persisted.createdAt,
      updatedAt: persisted.updatedAt,
    };
    this.runsById.set(hydrated.id, hydrated);
    if (this.runsById.size > MAX_TRACKED_RUNS) {
      for (const [candidateId, candidate] of this.runsById.entries()) {
        if (candidateId === hydrated.id || candidate.unsub !== undefined) continue;
        this.runsById.delete(candidateId);
        if (this.runsById.size <= MAX_TRACKED_RUNS) break;
      }
    }
    return hydrated;
  }

  private reconcilePersistedRunsOnBoot(): void {
    if (this.daemon.sink.isClosed()) return;
    const now = this.daemon.clockNow();
    this.daemon.sink.pruneExternalProtocolRuns({
      maxRows: MAX_PERSISTED_RUNS,
      maxAgeMs: RUN_RETENTION_MS,
      now,
    });
    const activeRows = this.daemon.sink.listExternalProtocolRuns({
      statuses: ['queued', 'running', 'suspended'],
      limit: MAX_TRACKED_RUNS,
    });
    for (const row of activeRows) {
      const run: TrackedExternalRun = {
        id: row.id,
        kind: row.kind,
        sessionId: row.sessionId,
        principalKey: row.principalKey,
        ...(row.model !== undefined ? { model: row.model } : {}),
        ...(row.turnId !== undefined ? { turnId: row.turnId } : {}),
        status: row.status,
        ...(row.output !== undefined ? { output: row.output } : {}),
        ...(row.error !== undefined ? { error: row.error } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      const session = this.daemon.sink.getSession(run.sessionId);
      if (!session || session.status === 'closed') {
        run.status = 'canceled';
        run.updatedAt = now;
        this.persistRun(run);
        continue;
      }
      const activeSusp = this.daemon.sink.getActiveSuspension(run.sessionId);
      if (activeSusp?.status === 'suspended') {
        run.status = 'suspended';
        run.updatedAt = now;
        this.runsById.set(run.id, run);
        this.attachRunLifecycleTracker(run);
        this.persistRun(run);
        continue;
      }
      // A previously queued/running/suspended run without an active suspension was interrupted
      // when the previous daemon process exited. If a matching assistant message already landed,
      // recover its output; otherwise fail cleanly so callers don't poll "running" forever.
      const detail = this.daemon.sink.getSessionDetail(run.sessionId);
      const matchingAssistant = detail?.messages
        .filter((m) => m.role === 'assistant' && !holdsOnlyStarted(m) && m.createdAt >= run.createdAt)
        .at(-1);
      if (matchingAssistant) {
        run.status = 'completed';
        run.output = matchingAssistant.content;
        run.updatedAt = now;
      } else {
        run.status = 'failed';
        run.error = 'Interrupted by daemon restart';
        run.updatedAt = now;
      }
      this.persistRun(run);
    }
  }

  private checkRateLimit(principalKey: string): { readonly ok: true } | { readonly ok: false; readonly retryAfterSec: number } {
    const now = this.daemon.clockNow();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const timestamps = (this.rateBuckets.get(principalKey) ?? []).filter((ts) => ts > cutoff);
    if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
      const oldest = timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
      this.rateBuckets.set(principalKey, timestamps);
      return { ok: false, retryAfterSec };
    }
    timestamps.push(now);
    this.rateBuckets.set(principalKey, timestamps);
    if (this.rateBuckets.size > 512) {
      for (const [k, v] of [...this.rateBuckets.entries()]) {
        if (v.every((ts) => ts <= cutoff)) this.rateBuckets.delete(k);
      }
    }
    return { ok: true };
  }

  dispose(): void {
    for (const run of this.runsById.values()) {
      try { run.unsub?.(); } catch { /* ignore */ }
      run.unsub = undefined;
    }
    this.runsById.clear();
  }

  private redactForExternal(text: string, principal: AuthPrincipal): string {
    const ctx = getPrincipalRedactionContext(
      principal,
      buildDefaultExportRedactionContext({
        secretValues: this.daemon.secretValuesProvider(),
        profileValues: this.daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
      }),
    );
    return redactExportText(text, ctx);
  }

  private canStartTurns(principal: AuthPrincipal): boolean {
    if (principal.kind === 'owner') return true;
    if (isGuestPrincipal(principal)) return principal.role === 'participate';
    if (isUserPrincipal(principal)) return principal.role !== 'viewer';
    const scopes = new Set(principal.scopes);
    return scopes.has('admin') || scopes.has('session:write') || scopes.has('*');
  }

  private canReadSession(principal: AuthPrincipal, sessionId: string): boolean {
    const denied = authorizePrincipalSessionScope(
      principal,
      'session.detail',
      { sessionId },
      this.sessionScopeLookup,
    );
    return denied === null;
  }

  private detachRunTracker(run: TrackedExternalRun): void {
    const fn = run.unsub;
    run.unsub = undefined;
    if (fn) {
      try { fn(); } catch { /* ignore */ }
    }
  }

  private trackRun(run: TrackedExternalRun): void {
    const prev = this.runsById.get(run.id);
    if (prev && prev !== run) {
      this.detachRunTracker(prev);
    }
    this.runsById.set(run.id, run);
    this.persistRun(run);
    this.daemon.sink.pruneExternalProtocolRuns({
      maxRows: MAX_PERSISTED_RUNS,
      maxAgeMs: RUN_RETENTION_MS,
      now: this.daemon.clockNow(),
    });
    if (this.runsById.size > MAX_TRACKED_RUNS) {
      const oldest = this.runsById.keys().next().value;
      if (oldest !== undefined) {
        const evicted = this.runsById.get(oldest);
        if (evicted) this.detachRunTracker(evicted);
        this.runsById.delete(oldest);
      }
    }
  }

  private resolveOrCreateSession(
    principal: AuthPrincipal,
    opts: {
      readonly sessionId?: string | undefined;
      readonly projectId?: string | undefined;
      readonly model?: string | undefined;
      readonly title: string;
      readonly driverId?: DriverId | undefined;
    },
  ): { readonly ok: true; readonly session: SessionRecord } | { readonly ok: false; readonly status: number; readonly message: string } {
    if (opts.sessionId) {
      const existing = this.daemon.sink.getSession(opts.sessionId);
      if (!existing) {
        return { ok: false, status: 404, message: `Session not found: ${opts.sessionId}` };
      }
      if (existing.status === 'closed') {
        return { ok: false, status: 409, message: `Session "${opts.sessionId}" is closed` };
      }
      if (!this.canReadSession(principal, existing.id)) {
        return { ok: false, status: 403, message: 'Forbidden: caller lacks scope for target session' };
      }
      return { ok: true, session: existing };
    }
    if (principal.sessionId) {
      const scoped = this.daemon.sink.getSession(principal.sessionId);
      if (!scoped || scoped.status === 'closed') {
        return { ok: false, status: 403, message: 'Scoped session is unavailable or closed' };
      }
      return { ok: true, session: scoped };
    }
    if (
      principal.kind === 'guest'
      || (principal.kind === 'user' && (principal.role === 'viewer' || principal.role === 'participant'))
    ) {
      return {
        ok: false,
        status: 403,
        message: 'Forbidden: caller role cannot create brand-new sessions; specify an existing allowed session_id',
      };
    }
    const project = this.projectForNewSession(principal, opts.projectId);
    if (!project) {
      return { ok: false, status: 400, message: 'No accessible registered project available to create session' };
    }
    const safeTitle = redactLocalText(opts.title, this.daemon.secretValuesProvider()).slice(0, 120);
    const created = this.daemon.engine.createSession({
      projectId: project.id,
      title: safeTitle,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.driverId ? { driverId: opts.driverId } : {}),
    });
    this.daemon.narrowSessionCeiling(created.id, undefined, linkSessionLimit(this.daemon.live.peerLinksStore, principal));
    return { ok: true, session: created };
  }

  private projectForNewSession(principal: AuthPrincipal, projectId: string | undefined): ProjectRecord | undefined {
    const projects = this.daemon.sink.listProjects();
    if (principal.kind === 'user' && principal.workspaceIds !== undefined) {
      const allowed = new Set(principal.workspaceIds);
      return projectId
        ? projects.find((p) => p.id === projectId && allowed.has(p.id))
        : projects.find((p) => allowed.has(p.id));
    }
    return projectId ? projects.find((p) => p.id === projectId) : projects[0];
  }

  /**
   * `/v1/chat/completions` offers GoodVibes' own agent only. Returns why a message cannot be taken
   * when the turn it would start runs in another program, before any session is created or changed.
   * A session the caller cannot use is left to `resolveOrCreateSession` to refuse.
   */
  private async refuseExternalProgramTurn(
    principal: AuthPrincipal,
    opts: {
      readonly sessionId?: string | undefined;
      readonly projectId?: string | undefined;
      readonly model?: string | undefined;
      readonly prompt: string;
    },
  ): Promise<string | undefined> {
    const targetId = opts.sessionId ?? principal.sessionId;
    let turn: { readonly sessionDriverId: DriverId; readonly model?: string | undefined; readonly sessionId: string; readonly cwd: string };
    if (targetId) {
      const session = this.daemon.sink.getSession(targetId);
      if (!session || session.status === 'closed') return undefined;
      if (opts.sessionId && !this.canReadSession(principal, session.id)) return undefined;
      turn = {
        sessionDriverId: session.driverId,
        model: session.model,
        sessionId: session.id,
        cwd: this.daemon.resolveSessionCwd(session.id) ?? this.daemon.dataDir,
      };
    } else {
      const project = this.projectForNewSession(principal, opts.projectId);
      if (!project) return undefined;
      turn = { sessionDriverId: 'native', model: opts.model, sessionId: '', cwd: project.path };
    }
    try {
      const { driver, model } = await resolveTurnDriver(this.daemon, { ...turn, prompt: opts.prompt });
      if (driver.id === 'native') return undefined;
      return `This address answers with GoodVibes' own agent. ${model ?? 'This session'} runs in ${driver.displayName}, which GoodVibes uses only in its own sessions. Choose another model, or start a session in GoodVibes.`;
    } catch (err) {
      return redactLocalText(err instanceof Error ? err.message : String(err), this.daemon.secretValuesProvider());
    }
  }

  private async verifyPostAwaitContinuity(
    req: Request,
    initialAuth: ResolvedRequestAuth,
    helpers: HttpRequestHelpers,
  ): Promise<{ readonly ok: true; readonly auth: ResolvedRequestAuth } | { readonly ok: false; readonly response: Response }> {
    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    if (this.daemon.live.daemonStopped || this.daemon.sink.isClosed()) {
      return { ok: false, response: helpers.withCors(new Response('Service Unavailable', { status: 503 })) };
    }
    const rechecked = await this.daemon.auth.resolveRequestAuthAsync(req);
    if (!this.daemon.auth.isSameAuthContinuity(initialAuth, rechecked)) {
      return { ok: false, response: helpers.withCors(new Response('Unauthorized', { status: 401 })) };
    }
    const badRelay = this.daemon.auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
    if (badRelay) {
      return { ok: false, response: helpers.withCors(badRelay) };
    }
    return { ok: true, auth: rechecked };
  }

  private async authenticateAndRateLimit(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
    opts?: { readonly allowSameOriginGet?: boolean | undefined; readonly requireMutatingStepUp?: boolean | undefined },
  ): Promise<
    | { readonly ok: true; readonly authRes: ResolvedRequestAuth; readonly principal: AuthPrincipal; readonly principalKey: string }
    | { readonly ok: false; readonly response: Response }
  > {
    let liveAuth = await this.daemon.auth.resolveRequestAuthAsync(req);
    if (!liveAuth) {
      return { ok: false, response: helpers.withCors(new Response('Unauthorized', { status: 401 })) };
    }
    if (!helpers.isAllowedForRequest(liveAuth.viaCookie, opts?.allowSameOriginGet === true)) {
      return {
        ok: false,
        response: helpers.withCors(
          Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }),
        ),
      };
    }
    const badRelay = this.daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) {
      return { ok: false, response: helpers.withCors(badRelay) };
    }
    const principalKey = toPrincipalKey(liveAuth.principal);
    const rl = this.checkRateLimit(principalKey);
    if (!rl.ok) {
      return {
        ok: false,
        response: helpers.withCors(
          Response.json(
            { ok: false, code: 'RATE_LIMITED', message: 'Rate limit exceeded for external protocol endpoint' },
            { status: 429, headers: { 'retry-after': String(rl.retryAfterSec) } },
          ),
        ),
      };
    }
    if (opts?.requireMutatingStepUp) {
      const reqTransport = helpers.classifyRequestTransport(liveAuth);
      const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
      if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
        const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
          ?? req.headers.get('x-goodvibes-step-up-assertion')
          ?? undefined;
        const stepUpBlock = await helpers.evaluateHttpRouteStepUp({
          principal: liveAuth.principal,
          bindingMethod: req.method,
          bindingPath: helpers.url.pathname,
          assertionHeader,
          validatedOrigin: helpers.allowedCorsOrigin,
          boundPort: httpCtx.boundPort,
        });
        if (stepUpBlock) {
          return { ok: false, response: helpers.withCors(Response.json(stepUpBlock, { status: stepUpBlock.status })) };
        }
        const postStepUp = await this.verifyPostAwaitContinuity(req, liveAuth, helpers);
        if (!postStepUp.ok) {
          return { ok: false, response: postStepUp.response };
        }
        liveAuth = postStepUp.auth;
      }
    }
    return { ok: true, authRes: liveAuth, principal: liveAuth.principal, principalKey: toPrincipalKey(liveAuth.principal) };
  }

  private async readJsonBody(
    req: Request,
    helpers: HttpRequestHelpers,
    initialAuth?: ResolvedRequestAuth | undefined,
  ): Promise<{ readonly ok: true; readonly body: Record<string, unknown>; readonly authRes?: ResolvedRequestAuth | undefined } | { readonly ok: false; readonly response: Response }> {
    let raw: string;
    try {
      raw = await readBoundedRequestText(req, MAX_PROTOCOL_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return {
          ok: false,
          response: helpers.withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Body exceeds limit' }, { status: 413, headers: { connection: 'close' } })),
        };
      }
      if (req.signal.aborted) {
        return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
      }
      return {
        ok: false,
        response: helpers.withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read body' }, { status: 400 })),
      };
    }
    let liveAuth = initialAuth;
    if (initialAuth) {
      const postBody = await this.verifyPostAwaitContinuity(req, initialAuth, helpers);
      if (!postBody.ok) return { ok: false, response: postBody.response };
      liveAuth = postBody.auth;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        response: helpers.withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 })),
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        response: helpers.withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'Body must be a JSON object' }, { status: 400 })),
      };
    }
    return { ok: true, body: parsed as Record<string, unknown>, ...(liveAuth ? { authRes: liveAuth } : {}) };
  }

  private createManagedAuthHandle(input: {
    readonly req: Request;
    readonly liveAuth: ResolvedRequestAuth;
    readonly isInactive: () => boolean;
    readonly onRevoke: () => void;
    readonly authorizePrincipal?: ((principal: AuthPrincipal) => boolean) | undefined;
  }): {
    readonly clientHandle: ActiveSseClient;
    readonly revalidate: () => AuthPrincipal | null;
  } {
    const { req, liveAuth, isInactive, onRevoke, authorizePrincipal } = input;
    const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
    let currentPrincipal: AuthPrincipal = liveAuth.principal;

    const revalidate = (): AuthPrincipal | null => {
      if (isInactive()) return null;
      if (!this.daemon.auth.isCookieSessionAlive(liveAuth.cookieId)) {
        onRevoke();
        return null;
      }
      const liveNow = this.daemon.auth.revalidateStoredPrincipal({
        rawToken: liveAuth.rawToken,
        principal: currentPrincipal,
        authSource: liveAuth.authSource,
      });
      if (!liveNow) {
        onRevoke();
        return null;
      }
      if (presentedRelayCode && !this.daemon.auth.isPresentedRelayCodeActive(presentedRelayCode)) {
        onRevoke();
        return null;
      }
      if (authorizePrincipal && !authorizePrincipal(liveNow)) {
        onRevoke();
        return null;
      }
      currentPrincipal = liveNow;
      clientHandle.principal = liveNow;
      return liveNow;
    };

    const isPeer = currentPrincipal.kind === 'device' && currentPrincipal.peerCeiling !== undefined;
    const clientHandle: ActiveSseClient = {
      ...(currentPrincipal.kind === 'device'
        ? { deviceId: currentPrincipal.deviceId, authKind: (isPeer ? 'peer' : 'device') as DeviceAuthKind }
        : {}),
      principalKey: toPrincipalKey(currentPrincipal),
      ...(liveAuth.cookieId ? { cookieId: liveAuth.cookieId } : {}),
      ...(presentedRelayCode ? { relayCode: presentedRelayCode } : {}),
      principal: currentPrincipal,
      revalidatePrincipal: revalidate,
      close: () => {
        onRevoke();
      },
    };
    return { clientHandle, revalidate };
  }

  private createManagedSseResponse(input: {
    readonly req: Request;
    readonly helpers: HttpRequestHelpers;
    readonly liveAuth: ResolvedRequestAuth;
    readonly authorizePrincipal?: ((principal: AuthPrincipal) => boolean) | undefined;
    readonly maxPendingBytes?: number | undefined;
    readonly maxPendingEvents?: number | undefined;
    readonly run: (ctx: {
      readonly signal: AbortSignal;
      readonly revalidate: () => AuthPrincipal | null;
      readonly sendJson: (payload: Record<string, unknown>) => boolean;
      readonly closeNormal: (trailingLine?: string) => void;
    }) => void;
  }): Response {
    const { req, helpers, liveAuth, authorizePrincipal, run } = input;
    const maxPendingBytes = input.maxPendingBytes ?? MAX_OPENAI_SSE_PENDING_BYTES;
    const maxPendingEvents = input.maxPendingEvents ?? MAX_OPENAI_SSE_PENDING_EVENTS;
    const encoder = new TextEncoder();
    let abortAndClose: () => void = () => {};
    let flushPending: () => void = () => {};

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          let closed = false;
          let normalClosing = false;
          const pendingChunks: Uint8Array[] = [];
          let pendingBytes = 0;
          const streamAbort = new AbortController();
          const combinedSignal = AbortSignal.any([req.signal, streamAbort.signal]);

          const cleanup = (): void => {
            if (closed) return;
            closed = true;
            pendingChunks.length = 0;
            pendingBytes = 0;
            this.daemon.auth.activeSseClients.delete(clientHandle);
            req.signal.removeEventListener('abort', onReqAbort);
          };

          abortAndClose = (): void => {
            const wasClosed = closed;
            cleanup();
            if (!streamAbort.signal.aborted) {
              streamAbort.abort();
            }
            if (!wasClosed) {
              try { controller.close(); } catch { /* already closed */ }
            }
          };

          const onReqAbort = (): void => {
            abortAndClose();
          };

          flushPending = (): void => {
            if (closed) return;
            while (
              pendingChunks.length > 0
              && (controller.desiredSize === null || controller.desiredSize > 0)
            ) {
              const next = pendingChunks.shift()!;
              pendingBytes = Math.max(0, pendingBytes - next.byteLength);
              try {
                controller.enqueue(next);
              } catch {
                abortAndClose();
                return;
              }
            }
            if (normalClosing && pendingChunks.length === 0) {
              cleanup();
              try { controller.close(); } catch { /* already closed */ }
            }
          };

          const enqueueChunk = (chunk: Uint8Array): boolean => {
            if (closed) return false;
            flushPending();
            if (closed) return false;
            if (chunk.byteLength > maxPendingBytes) {
              abortAndClose();
              return false;
            }
            if (pendingChunks.length === 0 && (controller.desiredSize === null || controller.desiredSize > 0)) {
              try {
                controller.enqueue(chunk);
                return true;
              } catch {
                abortAndClose();
                return false;
              }
            }
            // Enforce strict per-stream pending event count and byte caps; close and abort
            // stalled readers on overflow so slow SSE consumers cannot exhaust daemon memory.
            if (
              pendingChunks.length >= maxPendingEvents
              || pendingBytes + chunk.byteLength > maxPendingBytes
            ) {
              abortAndClose();
              return false;
            }
            pendingChunks.push(chunk);
            pendingBytes += chunk.byteLength;
            return true;
          };

          const { clientHandle, revalidate } = this.createManagedAuthHandle({
            req,
            liveAuth,
            isInactive: () => closed || req.signal.aborted || streamAbort.signal.aborted,
            onRevoke: abortAndClose,
            authorizePrincipal,
          });

          const sendJson = (payload: Record<string, unknown>): boolean => {
            if (closed || normalClosing) return false;
            return enqueueChunk(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          };

          const closeNormal = (trailingLine?: string): void => {
            if (closed || normalClosing) return;
            if (trailingLine !== undefined) {
              if (!revalidate()) return;
              if (!enqueueChunk(encoder.encode(trailingLine))) {
                return;
              }
            }
            normalClosing = true;
            flushPending();
          };

          if (req.signal.aborted) {
            cleanup();
            try { controller.close(); } catch { /* already closed */ }
            return;
          }

          this.daemon.auth.activeSseClients.add(clientHandle);
          req.signal.addEventListener('abort', onReqAbort, { once: true });

          if (!revalidate()) {
            return;
          }

          run({
            signal: combinedSignal,
            revalidate,
            sendJson,
            closeNormal,
          });
        },
        pull: () => {
          flushPending();
        },
        cancel: () => {
          abortAndClose();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 1 }),
    );

    return helpers.withCors(
      new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      }),
    );
  }

  private async executeTurnWithManagedAuth(input: {
    readonly req: Request;
    readonly helpers: HttpRequestHelpers;
    readonly liveAuth: ResolvedRequestAuth;
    readonly sessionId: string;
    readonly prompt: string;
  }): Promise<
    | { readonly ok: true; readonly outcome: TurnCompletionOutcome; readonly principal: AuthPrincipal }
    | { readonly ok: false; readonly response: Response }
  > {
    const { req, helpers, liveAuth, sessionId, prompt } = input;
    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    const authAbort = new AbortController();
    const combinedSignal = AbortSignal.any([req.signal, authAbort.signal]);
    let revoked = false;
    let scopeLost = false;
    let cleaned = false;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      this.daemon.auth.activeSseClients.delete(clientHandle);
      req.signal.removeEventListener('abort', cleanup);
    };

    const revokeAndAbort = (): void => {
      revoked = true;
      cleanup();
      if (!authAbort.signal.aborted) {
        authAbort.abort();
      }
    };

    const { clientHandle, revalidate } = this.createManagedAuthHandle({
      req,
      liveAuth,
      isInactive: () => revoked || authAbort.signal.aborted,
      onRevoke: revokeAndAbort,
      authorizePrincipal: (p) => {
        const ok = this.canStartTurns(p) && this.canReadSession(p, sessionId);
        if (!ok) scopeLost = true;
        return ok;
      },
    });

    const unauthorizedResponse = (): Response =>
      helpers.withCors(
        Response.json(
          { ok: false, code: 'UNAUTHORIZED', message: 'Authentication revoked or expired during turn execution' },
          { status: 401, headers: { 'cache-control': 'no-store' } },
        ),
      );
    const forbiddenResponse = (): Response =>
      helpers.withCors(
        Response.json(
          { ok: false, code: 'FORBIDDEN', message: 'Caller no longer has scope for target session' },
          { status: 403, headers: { 'cache-control': 'no-store' } },
        ),
      );

    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    this.daemon.auth.activeSseClients.add(clientHandle);
    req.signal.addEventListener('abort', cleanup, { once: true });

    let outcome: TurnCompletionOutcome;
    try {
      const prePrincipal = revalidate();
      if (!prePrincipal) return { ok: false, response: scopeLost ? forbiddenResponse() : unauthorizedResponse() };
      outcome = await this.executeTurnAndAwait(sessionId, prompt, combinedSignal);
    } finally {
      cleanup();
    }

    if (revoked) return { ok: false, response: scopeLost ? forbiddenResponse() : unauthorizedResponse() };
    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    const postPrincipal = revalidate();
    if (!postPrincipal) return { ok: false, response: scopeLost ? forbiddenResponse() : unauthorizedResponse() };
    return { ok: true, outcome, principal: postPrincipal };
  }

  private executeTurnAndAwait(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    onDelta?: (delta: string) => void,
  ): Promise<TurnCompletionOutcome> {
    return new Promise<TurnCompletionOutcome>((resolvePromise) => {
      let settled = false;
      let targetTurnId: string | undefined;
      let accumulated = '';
      let unsub: (() => void) | undefined;

      const finish = (outcome: TurnCompletionOutcome): void => {
        if (settled) return;
        settled = true;
        unsub?.();
        signal.removeEventListener('abort', onAbort);
        resolvePromise(outcome);
      };

      const onAbort = (): void => {
        try { this.daemon.programActivities.stop(sessionId); } catch { /* ignore */ }
        finish({ status: 'canceled', content: accumulated, turnId: targetTurnId });
      };
      if (signal.aborted) {
        finish({ status: 'canceled', content: '' });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      const onEvent = (env: EventEnvelope): void => {
        const ev = env.event;
        if (ev.type === 'session.deleted' && (ev.sessionId === sessionId || env.sessionId === sessionId)) {
          finish({ status: 'canceled', content: accumulated, error: 'Session deleted', turnId: targetTurnId });
          return;
        }
        if (env.sessionId !== sessionId) return;
        if (ev.type === 'turn.delta') {
          if (!targetTurnId || ev.turnId === targetTurnId) {
            accumulated += ev.delta;
            onDelta?.(ev.delta);
          }
        } else if (ev.type === 'turn.completed') {
          if (!targetTurnId || ev.turnId === targetTurnId) {
            finish({ status: 'completed', content: ev.content || accumulated, turnId: ev.turnId });
          }
        } else if (ev.type === 'turn.failed') {
          if (!targetTurnId || ev.turnId === targetTurnId) {
            finish({ status: 'failed', content: accumulated, error: ev.error, turnId: ev.turnId });
          }
        } else if (ev.type === 'turn.cancelled') {
          if (!targetTurnId || ev.turnId === targetTurnId) {
            finish({ status: 'canceled', content: ev.partialContent || accumulated, turnId: ev.turnId });
          }
        }
      };

      unsub = this.daemon.sink.subscribe(onEvent);
      try {
        const safePrompt = redactLocalText(prompt, this.daemon.secretValuesProvider());
        const res = this.daemon.engine.sendMessage(sessionId, safePrompt, { explicitOwnerTurn: true });
        targetTurnId = res.turnId;
      } catch (err) {
        finish({
          status: 'failed',
          content: '',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  private attachRunLifecycleTracker(run: TrackedExternalRun): void {
    this.detachRunTracker(run);
    const unsub = this.daemon.sink.subscribe((env) => {
      const ev = env.event;
      if (ev.type === 'session.deleted' && ev.sessionId === run.sessionId) {
        if (run.status === 'queued' || run.status === 'running' || run.status === 'suspended') {
          run.status = 'canceled';
          run.updatedAt = this.daemon.clockNow();
          this.persistRun(run);
        }
        this.detachRunTracker(run);
        return;
      }
      if (env.sessionId !== run.sessionId) return;
      if (ev.type === 'turn.started' && (!run.turnId || ev.turnId === run.turnId)) {
        run.turnId = ev.turnId;
        run.status = 'running';
        run.updatedAt = this.daemon.clockNow();
        this.persistRun(run);
      } else if (ev.type === 'turn.suspended') {
        run.status = 'suspended';
        run.updatedAt = this.daemon.clockNow();
        this.persistRun(run);
      } else if (ev.type === 'turn.resumed') {
        run.status = 'running';
        run.updatedAt = this.daemon.clockNow();
        this.persistRun(run);
      } else if (ev.type === 'turn.completed' && (!run.turnId || ev.turnId === run.turnId)) {
        run.status = 'completed';
        run.output = ev.content;
        run.updatedAt = this.daemon.clockNow();
        this.persistRun(run);
        this.detachRunTracker(run);
      } else if (ev.type === 'turn.failed' && (!run.turnId || ev.turnId === run.turnId)) {
        run.status = 'failed';
        run.error = ev.error;
        run.updatedAt = this.daemon.clockNow();
        this.persistRun(run);
        this.detachRunTracker(run);
      } else if (ev.type === 'turn.cancelled' && (!run.turnId || ev.turnId === run.turnId)) {
        run.status = 'canceled';
        run.output = ev.partialContent;
        run.updatedAt = this.daemon.clockNow();
        this.persistRun(run);
        this.detachRunTracker(run);
      }
    });
    run.unsub = unsub;
  }

  // -------------------------------------------------------------------------
  // `POST /v1/chat/completions`
  // -------------------------------------------------------------------------

  async handleChatCompletions(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } }));
    }
    const auth = await this.authenticateAndRateLimit(req, httpCtx, helpers, { requireMutatingStepUp: true });
    if (!auth.ok) return auth.response;
    if (!this.canStartTurns(auth.principal)) {
      return helpers.withCors(
        Response.json({ ok: false, code: 'FORBIDDEN', message: 'Caller lacks write scope for /v1/chat/completions' }, { status: 403 }),
      );
    }
    const parsed = await this.readJsonBody(req, helpers, auth.authRes);
    if (!parsed.ok) return parsed.response;
    const liveAuth = parsed.authRes ?? auth.authRes;
    const livePrincipal = liveAuth.principal;
    if (!this.canStartTurns(livePrincipal)) {
      return helpers.withCors(
        Response.json({ ok: false, code: 'FORBIDDEN', message: 'Caller lacks write scope for /v1/chat/completions' }, { status: 403 }),
      );
    }
    return requestPrincipalStorage.run(livePrincipal, async () => {
    const body = parsed.body;
    const rawMessages = body['messages'];
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      return helpers.withCors(
        Response.json({ error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' } }, { status: 400 }),
      );
    }
    const model = typeof body['model'] === 'string' && body['model'].trim() ? body['model'].trim() : undefined;
    const streamRequested = body['stream'] === true;
    const sessionIdParam = typeof body['session_id'] === 'string' && body['session_id'].trim() ? body['session_id'].trim() : undefined;
    const projectIdParam = typeof body['project_id'] === 'string' && body['project_id'].trim() ? body['project_id'].trim() : undefined;

    const lines: string[] = [];
    for (const msg of rawMessages) {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
      const mRec = msg as Record<string, unknown>;
      const role = typeof mRec['role'] === 'string' ? mRec['role'] : 'user';
      const text = extractTextFromMessageContent(mRec['content']).trim();
      if (!text) continue;
      if (rawMessages.length === 1 && role === 'user') {
        lines.push(text);
      } else {
        lines.push(`[${role}] ${text}`);
      }
    }
    const prompt = lines.join('\n').trim();
    if (!prompt) {
      return helpers.withCors(
        Response.json({ error: { message: 'messages contained no text content', type: 'invalid_request_error' } }, { status: 400 }),
      );
    }

    const refusal = await this.refuseExternalProgramTurn(livePrincipal, {
      sessionId: sessionIdParam,
      projectId: projectIdParam,
      model,
      prompt,
    });
    if (refusal !== undefined) {
      return helpers.withCors(
        Response.json({ error: { message: refusal, type: 'invalid_request_error' } }, { status: 400 }),
      );
    }

    const sessionRes = this.resolveOrCreateSession(livePrincipal, {
      sessionId: sessionIdParam,
      projectId: projectIdParam,
      model,
      title: `API Chat: ${prompt.slice(0, 48)}`,
      driverId: 'native',
    });
    if (!sessionRes.ok) {
      return helpers.withCors(
        Response.json({ error: { message: sessionRes.message, type: 'invalid_request_error' } }, { status: sessionRes.status }),
      );
    }
    const session = sessionRes.session;
    const completionId = `chatcmpl_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const createdSec = Math.floor(this.daemon.clockNow() / 1000);
    const effectiveModel = model ?? session.model ?? 'goodvibes-default';

    if (streamRequested) {
      return this.createManagedSseResponse({
        req,
        helpers,
        liveAuth,
        authorizePrincipal: (p) => this.canStartTurns(p) && this.canReadSession(p, session.id),
        run: ({ signal, revalidate, sendJson, closeNormal }) => {
          sendJson({
            id: completionId,
            object: 'chat.completion.chunk',
            created: createdSec,
            model: effectiveModel,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          });

          let streamedAnyDelta = false;
          void this.executeTurnAndAwait(
            session.id,
            prompt,
            signal,
            (delta) => {
              const activePrincipal = revalidate();
              if (!activePrincipal) return;
              streamedAnyDelta = true;
              const safeDelta = this.redactForExternal(delta, activePrincipal);
              if (safeDelta.length > 0) {
                sendJson({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: createdSec,
                  model: effectiveModel,
                  choices: [{ index: 0, delta: { content: safeDelta }, finish_reason: null }],
                });
              }
            },
          ).then((outcome) => {
            const activePrincipal = revalidate();
            if (!activePrincipal) return;
            if (!streamedAnyDelta && outcome.content) {
              const safeContent = this.redactForExternal(outcome.content, activePrincipal);
              sendJson({
                id: completionId,
                object: 'chat.completion.chunk',
                created: createdSec,
                model: effectiveModel,
                choices: [{ index: 0, delta: { content: safeContent }, finish_reason: null }],
              });
            }
            sendJson({
              id: completionId,
              object: 'chat.completion.chunk',
              created: createdSec,
              model: effectiveModel,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: outcome.status === 'completed' ? 'stop' : 'length',
                },
              ],
            });
            closeNormal('data: [DONE]\n\n');
          });
        },
      });
    }

    const managed = await this.executeTurnWithManagedAuth({
      req,
      helpers,
      liveAuth,
      sessionId: session.id,
      prompt,
    });
    if (!managed.ok) return managed.response;
    const { outcome, principal: activePrincipal } = managed;
    if (outcome.status === 'failed') {
      return helpers.withCors(
        Response.json(
          {
            error: {
              message: this.redactForExternal(outcome.error ?? 'Turn execution failed', activePrincipal),
              type: 'server_error',
            },
          },
          { status: 500 },
        ),
      );
    }
    const safeContent = this.redactForExternal(outcome.content, activePrincipal);
    return helpers.withCors(
      Response.json(
        {
          id: completionId,
          object: 'chat.completion',
          created: createdSec,
          model: effectiveModel,
          session_id: session.id,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: safeContent },
              finish_reason: outcome.status === 'completed' ? 'stop' : 'length',
            },
          ],
          usage: {
            prompt_tokens: Math.ceil(prompt.length / 4),
            completion_tokens: Math.ceil(safeContent.length / 4),
            total_tokens: Math.ceil((prompt.length + safeContent.length) / 4),
          },
        },
        { status: 200, headers: { 'cache-control': 'no-store' } },
      ),
    );
    });
  }

  // -------------------------------------------------------------------------
  // `POST /v1/runs` & `GET /v1/runs/:id`
  // -------------------------------------------------------------------------

  async handleRuns(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    const pathname = helpers.url.pathname;
    const isMutatingRun = pathname === '/v1/runs' && req.method === 'POST';
    const isGetRun = pathname.startsWith('/v1/runs/') && req.method === 'GET';
    const auth = await this.authenticateAndRateLimit(req, httpCtx, helpers, {
      allowSameOriginGet: isGetRun,
      requireMutatingStepUp: isMutatingRun,
    });
    if (!auth.ok) return auth.response;

    if (isMutatingRun) {
      if (!this.canStartTurns(auth.principal)) {
        return helpers.withCors(
          Response.json({ ok: false, code: 'FORBIDDEN', message: 'Caller lacks write scope for /v1/runs' }, { status: 403 }),
        );
      }
      const parsed = await this.readJsonBody(req, helpers, auth.authRes);
      if (!parsed.ok) return parsed.response;
      const livePrincipal = parsed.authRes?.principal ?? auth.principal;
      const livePrincipalKey = toPrincipalKey(livePrincipal);
      if (!this.canStartTurns(livePrincipal)) {
        return helpers.withCors(
          Response.json({ ok: false, code: 'FORBIDDEN', message: 'Caller lacks write scope for /v1/runs' }, { status: 403 }),
        );
      }
      return requestPrincipalStorage.run(livePrincipal, async () => {
      const body = parsed.body;
      const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
      const model = typeof body['model'] === 'string' && body['model'].trim() ? body['model'].trim() : undefined;
      const sessionIdParam = typeof body['session_id'] === 'string' && body['session_id'].trim() ? body['session_id'].trim() : undefined;
      const projectIdParam = typeof body['project_id'] === 'string' && body['project_id'].trim() ? body['project_id'].trim() : undefined;
      const suspendUntil = typeof body['suspend_until'] === 'number' && Number.isFinite(body['suspend_until'])
        ? Math.floor(body['suspend_until'])
        : undefined;
      const waitForSignal = typeof body['wait_for_signal'] === 'string' && body['wait_for_signal'].trim()
        ? body['wait_for_signal'].trim()
        : undefined;

      if (!prompt && suspendUntil === undefined && !waitForSignal) {
        return helpers.withCors(
          Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'prompt (or suspend_until / wait_for_signal) is required' }, { status: 400 }),
        );
      }

      const sessionRes = this.resolveOrCreateSession(livePrincipal, {
        sessionId: sessionIdParam,
        projectId: projectIdParam,
        model,
        title: `Run: ${(prompt || waitForSignal || 'scheduled').slice(0, 48)}`,
      });
      if (!sessionRes.ok) {
        return helpers.withCors(
          Response.json({ ok: false, code: 'INVALID_PARAMS', message: sessionRes.message }, { status: sessionRes.status }),
        );
      }
      const session = sessionRes.session;
      const now = this.daemon.clockNow();
      const run: TrackedExternalRun = {
        id: `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        kind: 'run',
        sessionId: session.id,
        principalKey: livePrincipalKey,
        model: model ?? session.model,
        createdAt: now,
        status: 'queued',
        updatedAt: now,
      };
      this.trackRun(run);
      this.attachRunLifecycleTracker(run);

      const safePrompt = redactLocalText(prompt, this.daemon.secretValuesProvider());
      if (suspendUntil !== undefined || waitForSignal !== undefined) {
        const susp = this.daemon.execution?.suspendSessionTurn({
          sessionId: session.id,
          reason: waitForSignal ? `Waiting for signal "${waitForSignal}"` : 'Durable scheduled wakeup',
          ...(suspendUntil !== undefined ? { wakeAt: suspendUntil } : {}),
          ...(waitForSignal ? { signalName: waitForSignal } : {}),
          ...(safePrompt ? { payload: { resumePrompt: safePrompt } } : {}),
        });
        run.status = 'suspended';
        run.updatedAt = this.daemon.clockNow();
        this.persistRun(run);
        return helpers.withCors(
          Response.json(
            {
              id: run.id,
              object: 'run',
              session_id: run.sessionId,
              status: run.status,
              ...(susp ? { suspension_id: susp.id } : {}),
              created_at: run.createdAt,
            },
            { status: 202, headers: { 'cache-control': 'no-store' } },
          ),
        );
      }

      const sendRes = this.daemon.engine.sendMessage(session.id, safePrompt, { explicitOwnerTurn: true });
      run.turnId = sendRes.turnId;
      run.status = sendRes.queued ? 'queued' : 'running';
      run.updatedAt = this.daemon.clockNow();
      this.persistRun(run);
      return helpers.withCors(
        Response.json(
          {
            id: run.id,
            object: 'run',
            session_id: run.sessionId,
            ...(run.turnId ? { turn_id: run.turnId } : {}),
            status: run.status,
            created_at: run.createdAt,
          },
          { status: 202, headers: { 'cache-control': 'no-store' } },
        ),
      );
      });
    }

    return requestPrincipalStorage.run(auth.principal, async () => {
    if (pathname.startsWith('/v1/runs/') && req.method === 'GET') {
      let runId: string;
      try {
        runId = decodeURIComponent(pathname.slice('/v1/runs/'.length)).trim();
      } catch {
        return helpers.withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'Malformed run id' }, { status: 400 }));
      }
      const run = this.getRunById(runId);
      if (!run) {
        return helpers.withCors(Response.json({ ok: false, code: 'NOT_FOUND', message: `Run not found: ${runId}` }, { status: 404 }));
      }
      if (!this.canReadSession(auth.principal, run.sessionId)) {
        return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: 'Forbidden: caller lacks scope for run session' }, { status: 403 }));
      }
      const activeSusp = this.daemon.sink.getActiveSuspension(run.sessionId);
      const safeOutput = run.output !== undefined ? this.redactForExternal(run.output, auth.principal) : undefined;
      const safeError = run.error !== undefined ? this.redactForExternal(run.error, auth.principal) : undefined;
      return helpers.withCors(
        Response.json(
          {
            id: run.id,
            object: 'run',
            session_id: run.sessionId,
            ...(run.turnId ? { turn_id: run.turnId } : {}),
            status: activeSusp?.status === 'suspended' ? 'suspended' : run.status,
            ...(safeOutput !== undefined ? { output: safeOutput } : {}),
            ...(safeError !== undefined ? { error: safeError } : {}),
            ...(activeSusp ? { suspension: { id: activeSusp.id, status: activeSusp.status, wakeAt: activeSusp.wakeAt, signalName: activeSusp.signalName } } : {}),
            created_at: run.createdAt,
            updated_at: run.updatedAt,
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, POST' } }));
    });
  }

  // -------------------------------------------------------------------------
  // A2A `GET /.well-known/agent.json` & `POST /a2a`
  // -------------------------------------------------------------------------

  handleAgentCard(
    req: Request,
    _httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Response {
    if (req.method !== 'GET') {
      return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET' } }));
    }
    if (req.headers.has('origin') && !helpers.isAllowedForRequest(false)) {
      return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    const baseOrigin = `${helpers.url.protocol}//${helpers.url.host}`;
    // Strictly free of host filesystem paths, bearer/device tokens, and owner PII
    const card = {
      name: 'GoodVibes Agent',
      description: 'Autonomous coding and operations agent exposing A2A JSON-RPC task execution.',
      url: `${baseOrigin}/a2a`,
      version: this.daemon.version,
      capabilities: {
        streaming: true,
        pushNotifications: false,
        stateTransitionHistory: true,
      },
      authentication: {
        schemes: ['bearer'],
      },
      defaultInputModes: ['text'],
      defaultOutputModes: ['text'],
      skills: [
        {
          id: 'general-engineering',
          name: 'Engineering & Operations',
          description: 'Execute policy-governed software engineering and operational tasks.',
          inputModes: ['text'],
          outputModes: ['text'],
        },
      ],
    };
    return helpers.withCors(
      Response.json(card, {
        status: 200,
        headers: {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      }),
    );
  }

  async handleA2aRpc(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } }));
    }
    const auth = await this.authenticateAndRateLimit(req, httpCtx, helpers, { requireMutatingStepUp: true });
    if (!auth.ok) return auth.response;
    const parsed = await this.readJsonBody(req, helpers, auth.authRes);
    if (!parsed.ok) return parsed.response;
    const liveAuth = parsed.authRes ?? auth.authRes;
    const livePrincipal = liveAuth.principal;
    const livePrincipalKey = toPrincipalKey(livePrincipal);

    return requestPrincipalStorage.run(livePrincipal, async () => {

    const rpcBody = parsed.body;
    const rpcId = (typeof rpcBody['id'] === 'string' || typeof rpcBody['id'] === 'number')
      ? rpcBody['id']
      : null;
    const method = typeof rpcBody['method'] === 'string' ? rpcBody['method'].trim() : '';
    const params = rpcBody['params'] && typeof rpcBody['params'] === 'object' && !Array.isArray(rpcBody['params'])
      ? (rpcBody['params'] as Record<string, unknown>)
      : {};

    const a2aError = (code: number, message: string, httpStatus = 200): Response =>
      helpers.withCors(
        Response.json(
          { jsonrpc: '2.0', id: rpcId, error: { code, message } },
          { status: httpStatus, headers: { 'cache-control': 'no-store' } },
        ),
      );

    if (method === 'tasks/get') {
      const taskId = typeof params['id'] === 'string' ? params['id'].trim() : '';
      if (!taskId) return a2aError(-32602, 'tasks/get requires string params.id');
      const task = this.getRunById(taskId);
      if (!task || task.kind !== 'a2a') return a2aError(-32004, `Task not found: ${taskId}`);
      if ((livePrincipal.sessionId && task.sessionId !== livePrincipal.sessionId) || !this.canReadSession(livePrincipal, task.sessionId)) {
        return a2aError(-32003, 'Forbidden: caller lacks scope for task session', 403);
      }
      const safeOut = task.output !== undefined ? this.redactForExternal(task.output, livePrincipal) : undefined;
      return helpers.withCors(
        Response.json(
          {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              id: task.id,
              sessionId: task.sessionId,
              status: {
                state: mapRunStatusToA2aState(task.status),
                timestamp: new Date(task.updatedAt).toISOString(),
                ...(safeOut !== undefined
                  ? { message: { role: 'agent', parts: [{ type: 'text', text: safeOut }] } }
                  : {}),
              },
            },
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    if (method === 'tasks/cancel') {
      if (!this.canStartTurns(livePrincipal)) {
        return a2aError(-32003, 'Forbidden: caller lacks write scope to cancel A2A tasks', 403);
      }
      const taskId = typeof params['id'] === 'string' ? params['id'].trim() : '';
      if (!taskId) return a2aError(-32602, 'tasks/cancel requires string params.id');
      const task = this.getRunById(taskId);
      if (!task || task.kind !== 'a2a') return a2aError(-32004, `Task not found: ${taskId}`);
      if ((livePrincipal.sessionId && task.sessionId !== livePrincipal.sessionId) || !this.canReadSession(livePrincipal, task.sessionId)) {
        return a2aError(-32003, 'Forbidden: caller lacks scope for task session', 403);
      }
      try {
        this.daemon.programActivities.stop(task.sessionId);
      } catch {
        // Turn may already be idle/completed
      }
      const activeSusp = this.daemon.sink.getActiveSuspension(task.sessionId);
      if (activeSusp) {
        this.daemon.sink.resumeSuspension(activeSusp.id, { resumedAt: this.daemon.clockNow(), resumedBy: 'manual' });
      }
      this.detachRunTracker(task);
      task.status = 'canceled';
      task.updatedAt = this.daemon.clockNow();
      this.persistRun(task);
      return helpers.withCors(
        Response.json(
          {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              id: task.id,
              sessionId: task.sessionId,
              status: {
                state: 'canceled',
                timestamp: new Date(task.updatedAt).toISOString(),
              },
            },
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    if (method === 'tasks/send' || method === 'tasks/sendSubscribe') {
      if (!this.canStartTurns(livePrincipal)) {
        return a2aError(-32003, 'Forbidden: caller lacks write scope for A2A tasks', 403);
      }
      const prompt = extractA2aMessageText(params['message']).trim();
      if (!prompt) {
        return a2aError(-32602, `${method} requires params.message with non-empty text part`);
      }
      const taskId = typeof params['id'] === 'string' && params['id'].trim()
        ? params['id'].trim()
        : `a2a_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const existingTask = this.getRunById(taskId);
      if (existingTask && !this.canReadSession(livePrincipal, existingTask.sessionId)) {
        return a2aError(-32003, `Task ID "${taskId}" is already used in a session this caller cannot open`, 409);
      }
      const sessionIdParam = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
        ? params['sessionId'].trim()
        : undefined;
      const meta = params['metadata'] && typeof params['metadata'] === 'object' && !Array.isArray(params['metadata'])
        ? (params['metadata'] as Record<string, unknown>)
        : {};
      const projectIdParam = typeof meta['projectId'] === 'string' ? meta['projectId'].trim() : undefined;
      const modelParam = typeof meta['model'] === 'string' ? meta['model'].trim() : undefined;

      const sessionRes = this.resolveOrCreateSession(livePrincipal, {
        sessionId: sessionIdParam,
        projectId: projectIdParam,
        model: modelParam,
        title: `A2A Task: ${prompt.slice(0, 48)}`,
      });
      if (!sessionRes.ok) {
        return a2aError(-32000, sessionRes.message, sessionRes.status);
      }
      const session = sessionRes.session;
      const now = this.daemon.clockNow();
      const task: TrackedExternalRun = {
        id: taskId,
        kind: 'a2a',
        sessionId: session.id,
        principalKey: livePrincipalKey,
        createdAt: now,
        status: 'running',
        updatedAt: now,
      };
      this.trackRun(task);

      if (method === 'tasks/sendSubscribe') {
        return this.createManagedSseResponse({
          req,
          helpers,
          liveAuth,
          authorizePrincipal: (p) => this.canStartTurns(p) && this.canReadSession(p, session.id),
          run: ({ signal, revalidate, sendJson, closeNormal }) => {
            sendJson({
              jsonrpc: '2.0',
              id: rpcId,
              result: {
                id: task.id,
                sessionId: task.sessionId,
                status: { state: 'working', timestamp: new Date(this.daemon.clockNow()).toISOString() },
                final: false,
              },
            });

            void this.executeTurnAndAwait(
              session.id,
              prompt,
              signal,
              (delta) => {
                const activePrincipal = revalidate();
                if (!activePrincipal) return;
                const safeDelta = this.redactForExternal(delta, activePrincipal);
                if (!safeDelta) return;
                sendJson({
                  jsonrpc: '2.0',
                  id: rpcId,
                  result: {
                    id: task.id,
                    artifact: {
                      parts: [{ type: 'text', text: safeDelta }],
                      append: true,
                    },
                  },
                });
              },
            ).then((outcome) => {
              const activePrincipal = revalidate();
              if (!activePrincipal) {
                task.status = 'canceled';
                task.output = undefined;
                task.error = undefined;
                task.updatedAt = this.daemon.clockNow();
                this.persistRun(task);
                return;
              }
              task.status = outcome.status;
              task.output = outcome.content;
              task.error = outcome.error;
              task.updatedAt = this.daemon.clockNow();
              this.persistRun(task);
              const safeFinal = this.redactForExternal(outcome.content, activePrincipal);
              sendJson({
                jsonrpc: '2.0',
                id: rpcId,
                result: {
                  id: task.id,
                  sessionId: task.sessionId,
                  status: {
                    state: mapRunStatusToA2aState(task.status),
                    timestamp: new Date(task.updatedAt).toISOString(),
                    message: { role: 'agent', parts: [{ type: 'text', text: safeFinal }] },
                  },
                  final: true,
                },
              });
              closeNormal();
            });
          },
        });
      }

      const managed = await this.executeTurnWithManagedAuth({
        req,
        helpers,
        liveAuth,
        sessionId: session.id,
        prompt,
      });
      if (!managed.ok) {
        task.status = 'canceled';
        task.output = undefined;
        task.error = undefined;
        task.updatedAt = this.daemon.clockNow();
        this.persistRun(task);
        return managed.response;
      }
      const { outcome, principal: activePrincipal } = managed;
      task.status = outcome.status;
      task.output = outcome.content;
      task.error = outcome.error;
      task.updatedAt = this.daemon.clockNow();
      this.persistRun(task);
      const safeOut = this.redactForExternal(outcome.content, activePrincipal);
      return helpers.withCors(
        Response.json(
          {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              id: task.id,
              sessionId: task.sessionId,
              status: {
                state: mapRunStatusToA2aState(task.status),
                timestamp: new Date(task.updatedAt).toISOString(),
                message: { role: 'agent', parts: [{ type: 'text', text: safeOut }] },
              },
              artifacts: [
                {
                  parts: [{ type: 'text', text: safeOut }],
                },
              ],
            },
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    return a2aError(-32601, `Unknown A2A method "${method}"`);
    });
  }
}
