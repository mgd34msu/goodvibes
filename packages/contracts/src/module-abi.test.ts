import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineModule,
  MODULE_HTTP_AUTH_MODES,
  MODULE_HTTP_METHODS,
  MODULE_STORAGE_IDENTIFIER_PATTERN,
  ModuleHttpAuthModeSchema,
  ModuleHttpMethodSchema,
  OUTBOX_REPLAY_CLASSES,
  OutboxReplayClassSchema,
  type EventEnvelope,
  type ModuleContext,
  type ModuleHttpRequest,
  type ModuleHttpResponse,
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
});
