import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineModule,
  EventEnvelopeSchema,
  getEventDomain,
  MODULE_HTTP_AUTH_MODES,
  MODULE_HTTP_METHODS,
  MODULE_HTTP_SCOPE_PATTERN,
  MODULE_STORAGE_IDENTIFIER_PATTERN,
  ModuleHttpAuthModeSchema,
  ModuleHttpMethodSchema,
  OUTBOX_REPLAY_CLASSES,
  OutboxReplayClassSchema,
  RPC_AUTH_ACCESS_LEVELS,
  RPC_SESSION_SCOPE_MODES,
  RPC_STEP_UP_MODES,
  RpcAuthAccessSchema,
  RpcSessionScopeModeSchema,
  RpcStepUpModeSchema,
  SessionEventSchema,
  type EventEnvelope,
  type ModuleContext,
  type ModuleHttpRequest,
  type ModuleHttpResponse,
  type ModuleHttpRouteRegistration,
  type RpcAuthPolicy,
  type RpcMethodRegistration,
  type SessionEvent,
} from './index.ts';

describe('@goodvibes/contracts ModuleContext ABI', () => {
  test('validates HTTP method, HTTP auth mode, and outbox replay class schemas', () => {
    for (const method of MODULE_HTTP_METHODS) {
      expect(ModuleHttpMethodSchema.safeParse(method).success).toBe(true);
    }
    expect(ModuleHttpMethodSchema.safeParse('TRACE').success).toBe(false);

    for (const auth of MODULE_HTTP_AUTH_MODES) {
      expect(ModuleHttpAuthModeSchema.safeParse(auth).success).toBe(true);
    }
    expect(ModuleHttpAuthModeSchema.safeParse('admin').success).toBe(false);

    for (const replayClass of OUTBOX_REPLAY_CLASSES) {
      expect(OutboxReplayClassSchema.safeParse(replayClass).success).toBe(true);
    }
    expect(OutboxReplayClassSchema.safeParse('at_most_once').success).toBe(false);
  });

  test('MODULE_STORAGE_IDENTIFIER_PATTERN enforces strict lowercase SQL-safe identifiers', () => {
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('a')).toBe(true);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('events_v2')).toBe(true);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('a'.repeat(48))).toBe(true);

    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('')).toBe(false);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('a'.repeat(49))).toBe(false);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('1table')).toBe(false);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('_table')).toBe(false);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('Events')).toBe(false);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('my-table')).toBe(false);
    expect(MODULE_STORAGE_IDENTIFIER_PATTERN.test('events; DROP TABLE events;--')).toBe(false);
  });

  test('remains 100% backward compatible with minimal legacy ModuleContext stubs', async () => {
    const legacyCtx: ModuleContext = {
      registerRpc: () => {},
      publishEvent: (event: SessionEvent, sessionId?: string): EventEnvelope => ({
        seq: 1,
        eventId: 'ev_1',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      }),
    };

    const mod = defineModule({
      manifest: {
        id: 'mod-compat-check',
        name: 'Compat Check',
        version: '1.0.0',
        kind: 'plugin',
        description: 'Ensures legacy contexts compile and execute cleanly',
        capabilities: ['rpc'],
      },
      setup(ctx) {
        ctx.registerRpc({
          method: 'compat.ping',
          riskClass: 'read',
          description: 'Ping',
          inputSchema: z.object({}),
          handler: () => ({ pong: true }),
        });
        expect(ctx.subscribeEvents).toBeUndefined();
        expect(ctx.registerOutboxHandler).toBeUndefined();
        expect(ctx.registerHttpRoute).toBeUndefined();
        expect(ctx.getStorageNamespace).toBeUndefined();
      },
    });

    await mod.setup(legacyCtx);

    const req: ModuleHttpRequest = {
      method: 'POST',
      path: '/api/mod-compat/webhook',
      headers: { 'content-type': 'application/json' },
      body: { ok: true },
    };
    const res: ModuleHttpResponse = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { received: req.path },
    };
    expect(res.status).toBe(200);
  });

  test('validates turn.delta_ack schema and routes it to the turn domain', () => {
    const validTextAck = {
      type: 'turn.delta_ack',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      assistantMessageId: 'msg_1',
      deltaKind: 'text',
      offset: 0,
      length: 512,
    } as const;
    const validThinkingAck = {
      type: 'turn.delta_ack',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      assistantMessageId: 'msg_1',
      deltaKind: 'thinking',
      offset: 10,
      length: 64,
    } as const;

    const parsedText = SessionEventSchema.safeParse(validTextAck);
    expect(parsedText.success).toBe(true);
    if (parsedText.success) {
      expect(getEventDomain(parsedText.data)).toBe('turn');
    }

    const parsedThinking = SessionEventSchema.safeParse(validThinkingAck);
    expect(parsedThinking.success).toBe(true);
    if (parsedThinking.success) {
      expect(getEventDomain(parsedThinking.data)).toBe('turn');
    }

    expect(
      EventEnvelopeSchema.safeParse({
        seq: 42,
        eventId: 'ev_ack_42',
        ts: Date.now(),
        sessionId: 'sess_1',
        event: validTextAck,
      }).success,
    ).toBe(true);

    expect(
      SessionEventSchema.safeParse({
        ...validTextAck,
        deltaKind: 'audio',
      }).success,
    ).toBe(false);
    expect(
      SessionEventSchema.safeParse({
        ...validTextAck,
        offset: -1,
      }).success,
    ).toBe(false);
  });

  test('validates RpcAuthPolicy enums/types and ModuleHttpRouteRegistration requiredScopes contract', () => {
    for (const level of RPC_AUTH_ACCESS_LEVELS) {
      expect(RpcAuthAccessSchema.safeParse(level).success).toBe(true);
    }
    expect(RpcAuthAccessSchema.safeParse('public').success).toBe(false);

    for (const mode of RPC_SESSION_SCOPE_MODES) {
      expect(RpcSessionScopeModeSchema.safeParse(mode).success).toBe(true);
    }
    expect(RpcSessionScopeModeSchema.safeParse('optional').success).toBe(false);

    for (const stepUp of RPC_STEP_UP_MODES) {
      expect(RpcStepUpModeSchema.safeParse(stepUp).success).toBe(true);
    }
    expect(RpcStepUpModeSchema.safeParse('sometimes').success).toBe(false);

    const policy: RpcAuthPolicy = {
      access: 'scoped',
      requiredScopes: ['session:write'],
      peerAllowed: false,
      sessionScoped: 'required',
      stepUp: 'relay',
    };
    const rpcReg: RpcMethodRegistration<{ readonly id: string }, { readonly ok: boolean }> = {
      method: 'compat.mutate',
      riskClass: 'write',
      exposure: 'ui',
      authPolicy: policy,
      description: 'Typed RPC with authPolicy',
      inputSchema: z.object({ id: z.string() }),
      handler: () => ({ ok: true }),
    };
    expect(rpcReg.authPolicy?.access).toBe('scoped');
    expect(rpcReg.authPolicy?.requiredScopes).toEqual(['session:write']);

    expect(MODULE_HTTP_SCOPE_PATTERN.test('session:read')).toBe(true);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('session:write')).toBe(true);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('admin')).toBe(true);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('mod_custom:op-1')).toBe(true);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('a'.repeat(64))).toBe(true);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('')).toBe(false);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('*')).toBe(false);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('ADMIN')).toBe(false);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('1scope')).toBe(false);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('session read')).toBe(false);
    expect(MODULE_HTTP_SCOPE_PATTERN.test('a'.repeat(65))).toBe(false);

    const routeReg: ModuleHttpRouteRegistration = {
      method: 'POST',
      path: '/api/compat/action',
      auth: 'device',
      requiredScopes: ['session:write'],
      handler: () => ({ status: 200 }),
    };
    expect(routeReg.requiredScopes).toEqual(['session:write']);
  });
});
