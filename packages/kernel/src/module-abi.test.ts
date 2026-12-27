import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineModule,
  type EventEnvelope,
  type ModuleContext,
  type ModuleHttpMethod,
  type ModuleOutboxHandler,
  type ModuleOutboxHandlerOptions,
  type ModuleStorageNamespace,
  type ModuleToolRegistration,
} from '@goodvibes/contracts';
import { EventSink } from './event-sink.ts';
import {
  buildModuleStorageNamespace,
  ModuleRegistry,
  type ModuleHttpRouteBridge,
  type ModuleOutboxBridge,
  type ModuleToolBridge,
  type RegisteredHttpRoute,
} from './module-registry.ts';

function makeManifest(id: string) {
  return {
    id,
    name: `Module ${id}`,
    version: '1.0.0',
    kind: 'plugin' as const,
    description: `Test module ${id}`,
    capabilities: ['abi-test'] as const,
  };
}

function makeTool(name: string): ModuleToolRegistration {
  return {
    name,
    description: `Tool ${name}`,
    riskClass: 'read',
    inputSchema: z.object({}),
    execute: async () => ({ output: 'ok' }),
  };
}

function seedProjectAndSessions(sink: EventSink): void {
  const now = Date.now();
  sink.commit([
    {
      event: {
        type: 'project.upserted',
        project: { id: 'proj-1', name: 'Test Project', path: '/tmp/test', createdAt: now, updatedAt: now },
      },
    },
    {
      event: {
        type: 'session.created',
        session: {
          id: 'sess-1',
          projectId: 'proj-1',
          title: 'Session 1',
          driverId: 'native',
          status: 'idle',
          activeTurnId: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      sessionId: 'sess-1',
    },
    {
      event: {
        type: 'session.created',
        session: {
          id: 'sess-2',
          projectId: 'proj-1',
          title: 'Session 2',
          driverId: 'native',
          status: 'idle',
          activeTurnId: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      sessionId: 'sess-2',
    },
  ]);
}

describe('ModuleRegistry expanded ModuleContext ABI', () => {
  test('subscribeEvents filters by domain and sessionId, supports manual unsub, and tears down on unregister', async () => {
    const sink = new EventSink(':memory:');
    try {
      seedProjectAndSessions(sink);
      const registry = new ModuleRegistry(sink);

      const allEvents: EventEnvelope[] = [];
      const turnEvents: EventEnvelope[] = [];
      const sess1ToolsEvents: EventEnvelope[] = [];
      const manualEvents: EventEnvelope[] = [];
      let manualUnsub: (() => void) | undefined;

      await registry.register(
        defineModule({
          manifest: makeManifest('mod-events'),
          setup(ctx) {
            ctx.subscribeEvents?.((env) => allEvents.push(env));
            ctx.subscribeEvents?.((env) => turnEvents.push(env), { domains: ['turn'] });
            ctx.subscribeEvents?.((env) => sess1ToolsEvents.push(env), {
              domains: ['tools'],
              sessionId: 'sess-1',
            });
            manualUnsub = ctx.subscribeEvents?.((env) => manualEvents.push(env));
          },
        }),
      );

      const now = Date.now();
      sink.commit([
        {
          event: {
            type: 'settings.updated',
            permissionMode: 'jev-decides',
            defaultDriver: 'native',
            providerDrivers: {},
          },
        },
        {
          event: {
            type: 'turn.started',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            userMessageId: 'u1',
            assistantMessageId: 'a1',
            driverId: 'native',
          },
          sessionId: 'sess-1',
        },
        {
          event: {
            type: 'turn.tool_call',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            tool: { callId: 'c1', toolName: 'read_file', status: 'running', label: 'Read', startedAt: now },
          },
          sessionId: 'sess-1',
        },
        {
          event: {
            type: 'turn.tool_call',
            sessionId: 'sess-2',
            turnId: 'turn-2',
            tool: { callId: 'c2', toolName: 'read_file', status: 'running', label: 'Read', startedAt: now },
          },
          sessionId: 'sess-2',
        },
      ]);

      expect(allEvents.length).toBe(4);
      expect(turnEvents.map((e) => e.event.type)).toEqual(['turn.started']);
      expect(sess1ToolsEvents.length).toBe(1);
      expect(sess1ToolsEvents[0]?.sessionId).toBe('sess-1');
      expect(sess1ToolsEvents[0]?.event.type).toBe('turn.tool_call');
      expect(manualEvents.length).toBe(4);

      // Manual unsubscribe stops only that listener (idempotent if called twice)
      manualUnsub?.();
      manualUnsub?.();
      sink.commit([
        {
          event: {
            type: 'turn.completed',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            assistantMessageId: 'a1',
            content: 'done',
          },
          sessionId: 'sess-1',
        },
      ]);
      expect(allEvents.length).toBe(5);
      expect(turnEvents.length).toBe(2);
      expect(manualEvents.length).toBe(4);

      // Unregister automatically unsubscribes all remaining listeners
      const removed = await registry.unregister('mod-events');
      expect(removed).toBe(true);

      sink.commit([
        {
          event: {
            type: 'turn.tool_result',
            sessionId: 'sess-1',
            turnId: 'turn-1',
            callId: 'c1',
            status: 'done',
            finishedAt: Date.now(),
          },
          sessionId: 'sess-1',
        },
      ]);

      expect(allEvents.length).toBe(5);
      expect(turnEvents.length).toBe(2);
      expect(sess1ToolsEvents.length).toBe(1);
    } finally {
      sink.close();
    }
  });

  test('subscribeEvents automatically rolls back all listeners when setup throws', async () => {
    const sink = new EventSink(':memory:');
    try {
      const registry = new ModuleRegistry(sink);
      const received: EventEnvelope[] = [];

      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod-failing-events'),
            setup(ctx) {
              ctx.subscribeEvents?.((env) => received.push(env));
              ctx.subscribeEvents?.((env) => received.push(env), { domains: ['settings'] });
              throw new Error('setup exploded after subscribing');
            },
          }),
        ),
      ).rejects.toThrow('setup exploded after subscribing');

      expect(registry.has('mod-failing-events')).toBe(false);

      sink.commit([
        {
          event: {
            type: 'settings.updated',
            permissionMode: 'ask',
            defaultDriver: 'native',
            providerDrivers: {},
          },
        },
      ]);
      expect(received).toEqual([]);
    } finally {
      sink.close();
    }
  });

  test('registerOutboxHandler supports dispatch, bridge forwarding, duplicate rejection, and rollback/teardown', async () => {
    const sink = new EventSink(':memory:');
    try {
      const bridged = new Map<string, { handler: ModuleOutboxHandler; opts?: ModuleOutboxHandlerOptions | undefined }>();
      const outboxBridge: ModuleOutboxBridge = {
        hasHandler: (kind) => bridged.has(kind),
        registerHandler: (kind, handler, opts) => {
          bridged.set(kind, { handler, opts });
        },
        unregisterHandler: (kind) => {
          bridged.delete(kind);
        },
      };

      const registry = new ModuleRegistry(sink, undefined, outboxBridge);
      const handledPayloads: unknown[] = [];

      await registry.register(
        defineModule({
          manifest: makeManifest('mod-email'),
          setup(ctx) {
            ctx.registerOutboxHandler?.(
              'mod.email.send',
              async (payload) => {
                handledPayloads.push(payload);
              },
              { replayClass: 'replay_safe' },
            );
            ctx.registerOutboxHandler?.(
              'mod.email.imap_poke',
              async () => {},
              { replayClass: 'process_bound' },
            );
            ctx.registerOutboxHandler?.(
              'mod.email.default_class',
              async () => {},
            );
          },
        }),
      );

      expect(registry.listOutboxKinds()).toEqual(['mod.email.send', 'mod.email.imap_poke', 'mod.email.default_class']);
      expect(registry.getOutboxHandler('mod.email.send')?.replayClass).toBe('replay_safe');
      expect(registry.getOutboxHandler('mod.email.send')?.moduleId).toBe('mod-email');
      expect(registry.getOutboxHandler('mod.email.imap_poke')?.replayClass).toBe('process_bound');
      expect(registry.getOutboxHandler('mod.email.default_class')?.replayClass).toBe('process_bound');
      expect(bridged.has('mod.email.send')).toBe(true);
      expect(bridged.get('mod.email.imap_poke')?.opts?.replayClass).toBe('process_bound');
      expect(bridged.get('mod.email.default_class')?.opts?.replayClass).toBe('process_bound');

      const dispatched = await registry.dispatchOutbox('mod.email.send', { to: 'alice@example.com' });
      expect(dispatched).toBe(true);
      expect(handledPayloads).toEqual([{ to: 'alice@example.com' }]);
      expect(await registry.dispatchOutbox('mod.unknown.kind', {})).toBe(false);

      // Duplicate kind from another module is rejected AND rolls back earlier handlers of that failing module
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod-email-dup'),
            setup(ctx) {
              ctx.registerOutboxHandler?.('mod.email.temp_before_dup', async () => {});
              ctx.registerOutboxHandler?.('mod.email.send', async () => {});
            },
          }),
        ),
      ).rejects.toThrow('Duplicate outbox handler kind: mod.email.send');

      expect(registry.has('mod-email-dup')).toBe(false);
      expect(registry.getOutboxHandler('mod.email.temp_before_dup')).toBeUndefined();
      expect(bridged.has('mod.email.temp_before_dup')).toBe(false);
      // Original owner's handler remains intact
      expect(registry.getOutboxHandler('mod.email.send')?.moduleId).toBe('mod-email');

      // Empty kind is rejected
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod-empty-kind'),
            setup(ctx) {
              ctx.registerOutboxHandler?.('   ', async () => {});
            },
          }),
        ),
      ).rejects.toThrow('Outbox handler kind must be non-empty');

      // Unregister cleans up both internal registry and outboxBridge
      await registry.unregister('mod-email');
      expect(registry.listOutboxKinds()).toEqual([]);
      expect(registry.getOutboxHandler('mod.email.send')).toBeUndefined();
      expect(bridged.size).toBe(0);
    } finally {
      sink.close();
    }
  });

  test('registerHttpRoute refuses reserved core paths, collisions, and traversal, and matches + tears down cleanly', async () => {
    const sink = new EventSink(':memory:');
    try {
      const bridgedRoutes = new Map<string, RegisteredHttpRoute>();
      const httpBridge: ModuleHttpRouteBridge = {
        hasRoute: (method: ModuleHttpMethod, path: string) => bridgedRoutes.has(`${method} ${path}`),
        registerRoute: (route) => {
          bridgedRoutes.set(`${route.method} ${route.path}`, route);
        },
        unregisterRoute: (method, path) => {
          bridgedRoutes.delete(`${method} ${path}`);
        },
      };

      const registry = new ModuleRegistry(sink, { httpRouteBridge: httpBridge });

      const reservedAttempts = [
        '/health',
        '/health/',
        '//health',
        '/HEALTH',
        '/ws',
        '/api/rpc',
        '/api/events',
        '/api/local-session',
        '/api/pair',
        '/api/pair/',
        '/api/pair/redeem',
        '/api/pair/start/v2',
        '/api/pair/:step',
        '/api/webhooks/github',
        '/api/preview/tunnel',
        '/api/preview/pipes',
        '/api/ws-ticket',
        '/api/logout',
        '/api/browser-session',
        '/mcp',
        '/mcp/sse',
        '/mcp/messages',
        '/api/mcp',
        '/api/mcp/sse',
        '/api/mcp/messages',
        '/:catchall',
        '/api/:endpoint',
      ];

      for (let i = 0; i < reservedAttempts.length; i += 1) {
        const badPath = reservedAttempts[i]!;
        await expect(
          registry.register(
            defineModule({
              manifest: makeManifest(`mod-reserved-${i}`),
              setup(ctx) {
                ctx.registerHttpRoute?.({
                  method: 'GET',
                  path: badPath,
                  handler: () => ({ status: 200 }),
                });
              },
            }),
          ),
        ).rejects.toThrow('Cannot register reserved core HTTP path');
      }

      // Rejects traversal / query / malformed paths
      for (const malformed of ['no-leading-slash', '/api/mod/../health', '/api/mod/ping?a=1', '/api/mod/%2e%2e', '/api/mod/:id/:id']) {
        await expect(
          registry.register(
            defineModule({
              manifest: makeManifest('mod-malformed-route'),
              setup(ctx) {
                ctx.registerHttpRoute?.({
                  method: 'GET',
                  path: malformed,
                  handler: () => ({ status: 200 }),
                });
              },
            }),
          ),
        ).rejects.toThrow();
      }

      // Register valid static + parameterized routes across methods
      await registry.register(
        defineModule({
          manifest: makeManifest('mod-webhooks'),
          setup(ctx) {
            ctx.registerHttpRoute?.({
              method: 'POST',
              path: '/api/mod-webhooks/github/',
              auth: 'public',
              description: 'GitHub webhook receiver',
              handler: (req) => ({ status: 202, body: { received: req.body } }),
            });
            ctx.registerHttpRoute?.({
              method: 'GET',
              path: '/api/mod-webhooks/channels/:channelId',
              handler: (req) => ({ status: 200, body: { channelId: req.params?.['channelId'] } }),
            });
            // Same path with a different HTTP method is permitted
            ctx.registerHttpRoute?.({
              method: 'DELETE',
              path: '/api/mod-webhooks/channels/:channelId',
              auth: 'device',
              requiredScopes: ['session:write'],
              handler: () => ({ status: 204 }),
            });
          },
        }),
      );

      expect(registry.listHttpRoutes()).toEqual([
        {
          moduleId: 'mod-webhooks',
          method: 'POST',
          path: '/api/mod-webhooks/github',
          auth: 'public',
          requiredScopes: [],
          description: 'GitHub webhook receiver',
        },
        {
          moduleId: 'mod-webhooks',
          method: 'GET',
          path: '/api/mod-webhooks/channels/:channelId',
          auth: 'owner',
          requiredScopes: [],
        },
        {
          moduleId: 'mod-webhooks',
          method: 'DELETE',
          path: '/api/mod-webhooks/channels/:channelId',
          auth: 'device',
          requiredScopes: ['session:write'],
        },
      ]);
      expect(bridgedRoutes.size).toBe(3);

      // Static route matches with normalized trailing slash and query string stripped
      const staticMatch = registry.matchHttpRoute('post', '/api/mod-webhooks/github/?delivery=1');
      expect(staticMatch).toBeDefined();
      expect(staticMatch?.moduleId).toBe('mod-webhooks');
      expect(staticMatch?.auth).toBe('public');
      expect(staticMatch?.params).toEqual({});
      const staticRes = await staticMatch!.handler({
        method: 'POST',
        path: '/api/mod-webhooks/github',
        body: { event: 'push' },
      });
      expect(staticRes).toEqual({ status: 202, body: { received: { event: 'push' } } });

      // Parameterized route extracts decoded params and defaults auth to 'owner'
      const paramMatch = registry.matchHttpRoute('GET', '/api/mod-webhooks/channels/chan%2042');
      expect(paramMatch).toBeDefined();
      expect(paramMatch?.auth).toBe('owner');
      expect(paramMatch?.params).toEqual({ channelId: 'chan 42' });
      const paramRes = await paramMatch!.handler({
        method: 'GET',
        path: '/api/mod-webhooks/channels/chan%2042',
        params: paramMatch!.params,
      });
      expect(paramRes).toEqual({ status: 200, body: { channelId: 'chan 42' } });

      // Traversal on lookup never matches
      expect(registry.matchHttpRoute('GET', '/api/mod-webhooks/channels/..')).toBeUndefined();
      expect(registry.matchHttpRoute('GET', '/api/mod-webhooks/channels/%2e%2e')).toBeUndefined();
      expect(registry.matchHttpRoute('GET', '/api/mod-webhooks/channels/a%2fb')).toBeUndefined();

      // Duplicate route collision (same normalized path or colliding param template) is refused and rolls back
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod-webhooks-collision'),
            setup(ctx) {
              ctx.registerHttpRoute?.({
                method: 'GET',
                path: '/api/mod-webhooks/temp',
                handler: () => ({ status: 200 }),
              });
              ctx.registerHttpRoute?.({
                method: 'GET',
                path: '/api/mod-webhooks/channels/:otherName',
                handler: () => ({ status: 200 }),
              });
            },
          }),
        ),
      ).rejects.toThrow('Duplicate HTTP route');

      expect(registry.matchHttpRoute('GET', '/api/mod-webhooks/temp')).toBeUndefined();
      expect(bridgedRoutes.has('GET /api/mod-webhooks/temp')).toBe(false);

      // Unregister cleans up all routes and bridge entries
      await registry.unregister('mod-webhooks');
      expect(registry.listHttpRoutes()).toEqual([]);
      expect(registry.matchHttpRoute('POST', '/api/mod-webhooks/github')).toBeUndefined();
      expect(bridgedRoutes.size).toBe(0);
    } finally {
      sink.close();
    }
  });

  test('getStorageNamespace returns deterministic mod_<sanitized>_ prefix and blocks SQL injection & cross-module collisions', async () => {
    const sink = new EventSink(':memory:');
    try {
      const registry = new ModuleRegistry(sink);
      let nsCalendar: ModuleStorageNamespace | undefined;

      await registry.register(
        defineModule({
          manifest: makeManifest('mod-calendar'),
          setup(ctx) {
            nsCalendar = ctx.getStorageNamespace?.();
          },
        }),
      );

      expect(nsCalendar).toBeDefined();
      expect(nsCalendar?.moduleId).toBe('mod-calendar');
      expect(nsCalendar?.tablePrefix).toBe('mod_calendar_');
      expect(nsCalendar?.tableName('events')).toBe('mod_calendar_events');
      expect(nsCalendar?.tableName('sync_cursors_2')).toBe('mod_calendar_sync_cursors_2');
      expect(nsCalendar?.tableName('a'.repeat(48))).toBe(`mod_calendar_${'a'.repeat(48)}`);

      // Direct namespace helper: no duplicate mod_ prefix for mod-* / mod_*, prepends mod_ for non-prefixed IDs
      expect(buildModuleStorageNamespace('mod-memory').tablePrefix).toBe('mod_memory_');
      expect(buildModuleStorageNamespace('mod_memory').tablePrefix).toBe('mod_memory_');
      expect(buildModuleStorageNamespace('forge-github').tablePrefix).toBe('mod_forge_github_');
      expect(buildModuleStorageNamespace('forge-github').tableName('issues')).toBe('mod_forge_github_issues');

      // Refuses SQL injection, uppercase, leading digits/underscores, hyphens, empty, and overlong suffixes
      const badSuffixes = [
        '',
        'Events',
        '1events',
        '_events',
        'my-table',
        'a.b',
        'events; DROP TABLE events;--',
        'events" OR "1"="1',
        "events' UNION SELECT 1--",
        'events space',
        'a'.repeat(49),
      ];
      for (const bad of badSuffixes) {
        expect(() => nsCalendar!.tableName(bad)).toThrow();
      }

      // Cross-module storage prefix collision ('mod-calendar' vs 'mod_calendar') is refused
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod_calendar'),
            setup(ctx) {
              ctx.getStorageNamespace?.();
            },
          }),
        ),
      ).rejects.toThrow('Duplicate storage namespace prefix');

      // Malicious module IDs with SQL injection characters are refused
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('bad; DROP TABLE events;--'),
            setup(ctx) {
              ctx.getStorageNamespace?.();
            },
          }),
        ),
      ).rejects.toThrow('Invalid module ID for storage namespace');

      // Leading-digit module ID is refused when requesting storage namespace
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('123-mod'),
            setup(ctx) {
              ctx.getStorageNamespace?.();
            },
          }),
        ),
      ).rejects.toThrow('Invalid sanitized module storage ID');

      // After unregister, the prefix is released and can be cleanly claimed again
      await registry.unregister('mod-calendar');
      await registry.register(
        defineModule({
          manifest: makeManifest('mod_calendar'),
          setup(ctx) {
            const ns = ctx.getStorageNamespace?.();
            expect(ns?.tablePrefix).toBe('mod_calendar_');
          },
        }),
      );
      expect(registry.has('mod_calendar')).toBe(true);

      // Non-mod-prefixed module gets a single mod_ prefix
      let nsForge: ModuleStorageNamespace | undefined;
      await registry.register(
        defineModule({
          manifest: makeManifest('forge-github'),
          setup(ctx) {
            nsForge = ctx.getStorageNamespace?.();
          },
        }),
      );
      expect(nsForge?.tablePrefix).toBe('mod_forge_github_');
      expect(nsForge?.tableName('pulls')).toBe('mod_forge_github_pulls');
    } finally {
      sink.close();
    }
  });

  test('unregister cleans up RPCs, tools, event listeners, outbox handlers, and HTTP routes even when dispose() throws', async () => {
    const sink = new EventSink(':memory:');
    try {
      const tools = new Map<string, ModuleToolRegistration>();
      const outbox = new Map<string, ModuleOutboxHandler>();
      const routes = new Map<string, RegisteredHttpRoute>();

      const toolBridge: ModuleToolBridge = {
        hasTool: (name) => tools.has(name),
        registerTool: (tool) => { tools.set(tool.name, tool); },
        unregisterTool: (name) => { tools.delete(name); },
      };
      const outboxBridge: ModuleOutboxBridge = {
        hasHandler: (kind) => outbox.has(kind),
        registerHandler: (kind, handler) => { outbox.set(kind, handler); },
        unregisterHandler: (kind) => { outbox.delete(kind); },
      };
      const httpBridge: ModuleHttpRouteBridge = {
        hasRoute: (method, path) => routes.has(`${method} ${path}`),
        registerRoute: (route) => { routes.set(`${route.method} ${route.path}`, route); },
        unregisterRoute: (method, path) => { routes.delete(`${method} ${path}`); },
      };

      const registry = new ModuleRegistry(sink, toolBridge, outboxBridge, httpBridge);
      let eventCount = 0;
      let capturedCtx: ModuleContext | undefined;

      await registry.register(
        defineModule({
          manifest: makeManifest('mod-all-primitives'),
          setup(ctx) {
            capturedCtx = ctx;
            ctx.registerRpc({
              method: 'all.ping',
              riskClass: 'read',
              description: 'Ping',
              inputSchema: z.object({}),
              handler: () => ({ ok: true }),
            });
            ctx.registerTool?.(makeTool('all_tool'));
            ctx.subscribeEvents?.(() => {
              eventCount += 1;
            });
            ctx.registerOutboxHandler?.('all.effect', async () => {});
            ctx.registerHttpRoute?.({
              method: 'GET',
              path: '/api/all/status',
              handler: () => ({ status: 200, body: { ok: true } }),
            });
            ctx.getStorageNamespace?.();
          },
          dispose() {
            throw new Error('dispose exploded intentionally');
          },
        }),
      );

      expect(registry.has('mod-all-primitives')).toBe(true);
      expect(registry.listMethods().map((m) => m.method)).toEqual(['all.ping']);
      expect(tools.has('all_tool')).toBe(true);
      expect(outbox.has('all.effect')).toBe(true);
      expect(routes.has('GET /api/all/status')).toBe(true);

      await expect(registry.unregister('mod-all-primitives')).rejects.toThrow('dispose exploded intentionally');

      // Every single resource category MUST be fully cleaned up despite dispose() throwing
      expect(registry.has('mod-all-primitives')).toBe(false);
      expect(registry.listMethods()).toEqual([]);
      expect(tools.size).toBe(0);
      expect(registry.listOutboxKinds()).toEqual([]);
      expect(outbox.size).toBe(0);
      expect(registry.listHttpRoutes()).toEqual([]);
      expect(registry.matchHttpRoute('GET', '/api/all/status')).toBeUndefined();
      expect(routes.size).toBe(0);

      // Event listener was torn down
      sink.commit([
        {
          event: {
            type: 'settings.updated',
            permissionMode: 'ask',
            defaultDriver: 'native',
            providerDrivers: {},
          },
        },
      ]);
      expect(eventCount).toBe(0);

      // Captured ModuleContext refuses zombie registrations after teardown
      expect(() =>
        capturedCtx?.registerHttpRoute?.({
          method: 'GET',
          path: '/api/all/zombie',
          handler: () => ({ status: 200 }),
        }),
      ).toThrow('is no longer active');
      expect(() => capturedCtx?.subscribeEvents?.(() => {})).toThrow('is no longer active');
      expect(() => capturedCtx?.registerOutboxHandler?.('all.zombie', async () => {})).toThrow('is no longer active');
      expect(() =>
        capturedCtx?.publishEvent({
          type: 'settings.updated',
          permissionMode: 'ask',
          defaultDriver: 'native',
          providerDrivers: {},
        }),
      ).toThrow('is no longer active; cannot call publishEvent');
    } finally {
      sink.close();
    }
  });

  test('disposeAll tears down all modules and cleans up resources even if one module throws in dispose()', async () => {
    const sink = new EventSink(':memory:');
    try {
      const registry = new ModuleRegistry(sink);
      let mod2Disposed = false;
      let eventsReceived = 0;

      await registry.register(
        defineModule({
          manifest: makeManifest('mod-one'),
          setup(ctx) {
            ctx.subscribeEvents?.(() => { eventsReceived += 1; });
            ctx.registerHttpRoute?.({ method: 'GET', path: '/api/one', handler: () => ({ status: 200 }) });
          },
          dispose() {
            throw new Error('mod-one dispose failure');
          },
        }),
      );

      await registry.register(
        defineModule({
          manifest: makeManifest('mod-two'),
          setup(ctx) {
            ctx.subscribeEvents?.(() => { eventsReceived += 1; });
            ctx.registerOutboxHandler?.('mod.two.job', async () => {});
          },
          dispose() {
            mod2Disposed = true;
          },
        }),
      );

      await expect(registry.disposeAll()).rejects.toThrow('mod-one dispose failure');

      expect(mod2Disposed).toBe(true);
      expect(registry.listManifests()).toEqual([]);
      expect(registry.listHttpRoutes()).toEqual([]);
      expect(registry.listOutboxKinds()).toEqual([]);

      sink.commit([
        {
          event: {
            type: 'settings.updated',
            permissionMode: 'ask',
            defaultDriver: 'native',
            providerDrivers: {},
          },
        },
      ]);
      expect(eventsReceived).toBe(0);
    } finally {
      sink.close();
    }
  });

  test('registerHttpRoute fails closed when auth="device" omits or passes empty/invalid requiredScopes, and preserves normalized scopes', async () => {
    const sink = new EventSink(':memory:');
    try {
      const bridgedRoutes = new Map<string, RegisteredHttpRoute>();
      const httpBridge: ModuleHttpRouteBridge = {
        hasRoute: (method, path) => bridgedRoutes.has(`${method} ${path}`),
        registerRoute: (route) => { bridgedRoutes.set(`${route.method} ${route.path}`, route); },
        unregisterRoute: (method, path) => { bridgedRoutes.delete(`${method} ${path}`); },
      };
      const registry = new ModuleRegistry(sink, { httpRouteBridge: httpBridge });

      // Missing requiredScopes on auth: 'device' throws and rolls back earlier routes
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod-device-missing-scopes'),
            setup(ctx) {
              ctx.registerHttpRoute?.({
                method: 'GET',
                path: '/api/mod-device/rollback-probe',
                auth: 'owner',
                handler: () => ({ status: 200 }),
              });
              ctx.registerHttpRoute?.({
                method: 'POST',
                path: '/api/mod-device/no-scopes',
                auth: 'device',
                handler: () => ({ status: 200 }),
              });
            },
          }),
        ),
      ).rejects.toThrow('requires non-empty requiredScopes');
      expect(registry.matchHttpRoute('GET', '/api/mod-device/rollback-probe')).toBeUndefined();
      expect(bridgedRoutes.size).toBe(0);

      // Empty requiredScopes array on auth: 'device' throws
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod-device-empty-scopes'),
            setup(ctx) {
              ctx.registerHttpRoute?.({
                method: 'POST',
                path: '/api/mod-device/empty-scopes',
                auth: 'device',
                requiredScopes: [],
                handler: () => ({ status: 200 }),
              });
            },
          }),
        ),
      ).rejects.toThrow('requires non-empty requiredScopes');

      // Invalid scope strings on auth: 'device' throw
      const invalidScopeLists: readonly (readonly string[])[] = [
        [''],
        ['   '],
        ['*'],
        ['ADMIN'],
        ['session write'],
        ['1leading-digit'],
        ['session:read', 'bad;scope'],
        ['a'.repeat(65)],
      ];
      for (let i = 0; i < invalidScopeLists.length; i += 1) {
        const scopes = invalidScopeLists[i]!;
        await expect(
          registry.register(
            defineModule({
              manifest: makeManifest(`mod-device-bad-scope-${i}`),
              setup(ctx) {
                ctx.registerHttpRoute?.({
                  method: 'POST',
                  path: `/api/mod-device/bad-${i}`,
                  auth: 'device',
                  requiredScopes: scopes,
                  handler: () => ({ status: 200 }),
                });
              },
            }),
          ),
        ).rejects.toThrow('Invalid HTTP route requiredScope');
      }

      // Unexpected non-empty requiredScopes on auth: 'public' or 'owner' throw fail-closed
      for (const nonDeviceAuth of ['public', 'owner'] as const) {
        await expect(
          registry.register(
            defineModule({
              manifest: makeManifest(`mod-${nonDeviceAuth}-unexpected-scopes`),
              setup(ctx) {
                ctx.registerHttpRoute?.({
                  method: 'GET',
                  path: `/api/mod-${nonDeviceAuth}/bad`,
                  auth: nonDeviceAuth,
                  requiredScopes: ['session:read'],
                  handler: () => ({ status: 200 }),
                });
              },
            }),
          ),
        ).rejects.toThrow(`with auth="${nonDeviceAuth}" must not declare requiredScopes`);
      }

      // Valid device route normalizes, deduplicates, freezes, and preserves requiredScopes on match + bridge + list
      await registry.register(
        defineModule({
          manifest: makeManifest('mod-device-valid'),
          setup(ctx) {
            ctx.registerHttpRoute?.({
              method: 'POST',
              path: '/api/mod-device/actions/:actionId',
              auth: 'device',
              requiredScopes: [' session:write ', 'session:write', 'admin'],
              handler: () => ({ status: 200 }),
            });
            ctx.registerHttpRoute?.({
              method: 'GET',
              path: '/api/mod-device/healthz',
              auth: 'public',
              requiredScopes: [],
              handler: () => ({ status: 200 }),
            });
          },
        }),
      );

      const matched = registry.matchHttpRoute('POST', '/api/mod-device/actions/run-1');
      expect(matched).toBeDefined();
      expect(matched?.auth).toBe('device');
      expect(matched?.requiredScopes).toEqual(['session:write', 'admin']);
      expect(Object.isFrozen(matched?.requiredScopes)).toBe(true);
      expect(bridgedRoutes.get('POST /api/mod-device/actions/:actionId')?.requiredScopes).toEqual([
        'session:write',
        'admin',
      ]);

      const publicMatched = registry.matchHttpRoute('GET', '/api/mod-device/healthz');
      expect(publicMatched?.requiredScopes).toEqual([]);
      expect(Object.isFrozen(publicMatched?.requiredScopes)).toBe(true);
    } finally {
      sink.close();
    }
  });

  test('registerOwnedTables and ownedTables enforce mod_* naming, atomic collision checks, cleanup release, and post-unregister rejection', async () => {
    const sink = new EventSink(':memory:');
    try {
      const registry = new ModuleRegistry(sink);
      let nsA: ModuleStorageNamespace | undefined;
      let nsB: ModuleStorageNamespace | undefined;

      await registry.register(
        defineModule({
          manifest: makeManifest('mod-alpha'),
          setup(ctx) {
            nsA = ctx.getStorageNamespace?.();
            expect(nsA?.ownedTables()).toEqual([]);
            expect(Object.isFrozen(nsA?.ownedTables())).toBe(true);

            const first = nsA?.registerOwnedTables(['mod_alpha_items', 'mod_shared']);
            expect(first).toEqual(['mod_alpha_items', 'mod_shared']);
            expect(Object.isFrozen(first)).toBe(true);

            // Idempotent re-claim by the same module preserves existing order without duplicates
            const second = nsA?.registerOwnedTables(['mod_shared', 'mod_alpha_meta']);
            expect(second).toEqual(['mod_alpha_items', 'mod_shared', 'mod_alpha_meta']);
            expect(Object.isFrozen(second)).toBe(true);
          },
        }),
      );

      expect(nsA?.ownedTables()).toEqual(['mod_alpha_items', 'mod_shared', 'mod_alpha_meta']);
      expect(Object.isFrozen(nsA?.ownedTables())).toBe(true);

      // Direct helper supports registerOwnedTables / ownedTables with frozen snapshots
      const standalone = buildModuleStorageNamespace('mod-standalone');
      expect(standalone.ownedTables()).toEqual([]);
      const standaloneTables = standalone.registerOwnedTables(['mod_standalone_one', 'mod_standalone_two']);
      expect(standaloneTables).toEqual(['mod_standalone_one', 'mod_standalone_two']);
      expect(Object.isFrozen(standaloneTables)).toBe(true);
      expect(standalone.ownedTables()).toEqual(['mod_standalone_one', 'mod_standalone_two']);
      expect(() => standalone.registerOwnedTables(['bad_name'])).toThrow('Invalid module storage table name');
      expect(standalone.ownedTables()).toEqual(['mod_standalone_one', 'mod_standalone_two']);

      // Invalid table names fail closed without mutating existing ownedTables()
      const invalidTableNames = [
        '',
        'items',
        'mod_',
        'mod_1digit',
        'mod__double',
        'MOD_UPPER',
        'mod_UpperCase',
        'mod_with space',
        'mod_with-hyphen',
        'mod_with.dot',
        'mod_tbl; DROP TABLE sessions;--',
        'mod_tbl" OR "1"="1',
        "mod_tbl' UNION SELECT 1--",
        `mod_${'a'.repeat(62)}`,
      ];
      for (const bad of invalidTableNames) {
        expect(() => nsA!.registerOwnedTables([bad])).toThrow('Invalid module storage table name');
      }
      // Valid entry paired with an invalid entry must not partially mutate ownership
      expect(() => nsA!.registerOwnedTables(['mod_alpha_uncommitted', 'not_mod_prefixed'])).toThrow(
        'Invalid module storage table name',
      );
      expect(nsA?.ownedTables()).toEqual(['mod_alpha_items', 'mod_shared', 'mod_alpha_meta']);

      // Cross-module collision fails closed atomically without claiming earlier entries in the batch
      await expect(
        registry.register(
          defineModule({
            manifest: makeManifest('mod-beta'),
            setup(ctx) {
              const ns = ctx.getStorageNamespace?.();
              ns?.registerOwnedTables(['mod_beta_private', 'mod_shared']);
            },
          }),
        ),
      ).rejects.toThrow('Duplicate module storage table "mod_shared" requested by "mod-beta" (already owned by "mod-alpha")');

      expect(registry.has('mod-beta')).toBe(false);
      // mod_alpha's ownership state remains completely intact
      expect(nsA?.ownedTables()).toEqual(['mod_alpha_items', 'mod_shared', 'mod_alpha_meta']);

      // mod_beta_private was NOT leaked as claimed by the failed registration
      await registry.register(
        defineModule({
          manifest: makeManifest('mod-gamma'),
          setup(ctx) {
            const ns = ctx.getStorageNamespace?.();
            expect(ns?.registerOwnedTables(['mod_beta_private'])).toEqual(['mod_beta_private']);
          },
        }),
      );
      expect(registry.has('mod-gamma')).toBe(true);
      await registry.unregister('mod-gamma');

      // Calling registerOwnedTables on a valid table after module A registers fails only for conflicting module
      await registry.register(
        defineModule({
          manifest: makeManifest('mod-beta'),
          setup(ctx) {
            nsB = ctx.getStorageNamespace?.();
            nsB?.registerOwnedTables(['mod_beta_ok']);
            // Repeated getStorageNamespace() returns the same shared ownership state
            expect(ctx.getStorageNamespace?.().ownedTables()).toEqual(['mod_beta_ok']);
          },
        }),
      );
      // Cross-module prefix squatting is strictly refused
      expect(() => nsB!.registerOwnedTables(['mod_alpha_squat'])).toThrow(
        'conflicts with namespace prefix "mod_alpha_" owned by "mod-alpha"',
      );
      expect(() => nsB!.registerOwnedTables(['mod_beta_uncommitted', 'mod_shared'])).toThrow(
        'Duplicate module storage table "mod_shared"',
      );
      expect(nsB?.ownedTables()).toEqual(['mod_beta_ok']);
      // Verify mod_beta_uncommitted was never claimed when the batch failed
      expect(nsB?.registerOwnedTables(['mod_beta_uncommitted'])).toEqual([
        'mod_beta_ok',
        'mod_beta_uncommitted',
      ]);

      // Unregistering Module A releases all of its owned tables so Module B can claim them cleanly
      const unregistered = await registry.unregister('mod-alpha');
      expect(unregistered).toBe(true);

      // Captured ModuleStorageNamespace refuses zombie registerOwnedTables calls after unregister
      expect(() => nsA!.registerOwnedTables(['mod_alpha_zombie'])).toThrow(
        'Module "mod-alpha" is no longer active; cannot call getStorageNamespace.registerOwnedTables',
      );
      expect(Object.isFrozen(nsA!.ownedTables())).toBe(true);

      expect(nsB?.registerOwnedTables(['mod_shared', 'mod_alpha_items', 'mod_alpha_meta'])).toEqual([
        'mod_beta_ok',
        'mod_beta_uncommitted',
        'mod_shared',
        'mod_alpha_items',
        'mod_alpha_meta',
      ]);

      // Unregistering releases owned tables even when dispose() throws
      await registry.register(
        defineModule({
          manifest: makeManifest('mod-throwing-storage'),
          setup(ctx) {
            ctx.getStorageNamespace?.().registerOwnedTables(['mod_throwing_storage_tbl']);
          },
          dispose() {
            throw new Error('storage dispose exploded');
          },
        }),
      );
      await expect(registry.unregister('mod-throwing-storage')).rejects.toThrow('storage dispose exploded');
      expect(nsB?.registerOwnedTables(['mod_throwing_storage_tbl'])).toContain('mod_throwing_storage_tbl');
    } finally {
      sink.close();
    }
  });

  test('strips idempotencyKey centrally for secretprompt.* and reserves core gateway/protocol HTTP prefixes', async () => {
    const sink = new EventSink(':memory:');
    const registry = new ModuleRegistry(sink);
    try {
      let secretPromptCalls = 0;
      await registry.register(
        defineModule({
          manifest: makeManifest('mod-sec-idem'),
          setup(ctx) {
            ctx.registerRpc({
              method: 'secretprompt.submit',
              description: 'Submit one-use secret prompt',
              riskClass: 'write',
              inputSchema: z.object({ promptId: z.string(), secretValue: z.string() }),
              handler: async (params) => {
                secretPromptCalls += 1;
                return { ok: true, call: secretPromptCalls, promptId: params.promptId };
              },
            });
          },
        }),
      );

      // Concurrent + repeated calls with the same idempotencyKey MUST NOT deduplicate or persist in SQLite
      const [r1, r2] = await Promise.all([
        registry.invoke('secretprompt.submit', { promptId: 'sp_1', secretValue: 'otp-123456' }, 'idem-sp-key'),
        registry.invoke('secretprompt.submit', { promptId: 'sp_1', secretValue: 'otp-123456' }, 'idem-sp-key'),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(secretPromptCalls).toBe(2);
      const persistedRows = sink.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM idempotency').get()?.c ?? -1;
      expect(persistedRows).toBe(0);

      // Reserved core HTTP routes for OpenAI/A2A/MCP/OIDC/Share/Handoff/API gateways MUST be rejected
      for (const forbiddenPath of [
        '/api',
        '/v1',
        '/v1/chat/completions',
        '/v1/runs',
        '/v1/:resource',
        '/a2a',
        '/a2a/tasks',
        '/.well-known',
        '/.well-known/agent.json',
        '/.well-known/openid-configuration',
        '/mcp/up',
        '/mcp/up/github',
        '/api/mcp/apps',
        '/api/mcp/apps/widget',
        '/api/auth',
        '/api/auth/oidc/status',
        '/api/auth/:provider',
        '/api/share',
        '/api/share/redeem',
        '/api/share/:token',
        '/api/handoff',
        '/api/handoff/upload',
        '/api/handoff/:id',
        '/api/backup',
        '/api/preview',
        '/api/preview/:target',
        '/ws/stream',
        '/events',
      ]) {
        await expect(
          registry.register(
            defineModule({
              manifest: makeManifest(`mod-bad-route-${forbiddenPath.replace(/[^a-z0-9]/gi, '-')}`),
              setup(ctx) {
                ctx.registerHttpRoute?.({
                  method: 'POST',
                  path: forbiddenPath,
                  handler: async () => ({ status: 200, body: {} }),
                });
              },
            }),
          ),
        ).rejects.toThrow(/reserved/i);
      }

      // Legitimate non-reserved module routes under /api/webhooks/* and /api/mod/* still succeed
      await registry.register(
        defineModule({
          manifest: makeManifest('mod-allowed-webhook'),
          setup(ctx) {
            ctx.registerHttpRoute?.({
              method: 'POST',
              path: '/api/webhooks/slack',
              handler: async () => ({ status: 200, body: { ok: true } }),
            });
          },
        }),
      );
      expect(registry.matchHttpRoute('POST', '/api/webhooks/slack')?.moduleId).toBe('mod-allowed-webhook');
    } finally {
      sink.close();
    }
  });
});
