import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  ApprovalScopeSchema,
  defineModule,
  DriverIdSchema,
  PermissionModeSchema,
  type DriverId,
  type GoodVibesModule,
  type ModuleManifest,
} from '@goodvibes/contracts';
import { AcpAgentDriver } from '@goodvibes/driver-acp';
import { AntigravityAgentDriver } from '@goodvibes/driver-antigravity';
import { ClaudeCodeAgentDriver } from '@goodvibes/driver-claude-code';
import { CodexAgentDriver } from '@goodvibes/driver-codex';
import { DriverRegistry, type AgentDriver, type DriverSession } from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import { NativeAgentDriver } from '@goodvibes/driver-native';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import { createFleetModule, FleetCoordinator } from '@goodvibes/fleet';
import { createForgeGitHubModule, GitHubForgeService } from '@goodvibes/forge-github';
import { importFromV3 } from '@goodvibes/import-v3';
import { EventSink, KernelWsHub, ModuleRegistry, SessionEngine } from '@goodvibes/kernel';
import { ExposureTracker, PolicyGate } from '@goodvibes/policy-jev';
import { createPreviewModule, PreviewRegistry } from '@goodvibes/preview';
import { createPtyModule, PtyManager } from '@goodvibes/pty';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import { createVcsGitModule } from '@goodvibes/vcs-git';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';

export interface OptInModuleEntry {
  readonly manifest: ModuleManifest;
  readonly create: () => GoodVibesModule;
}

export interface DaemonOptions {
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly token?: string | undefined;
  readonly webDistDir?: string | undefined;
  readonly writeDiscoveryFile?: boolean | undefined;
  readonly customDrivers?: readonly AgentDriver[] | undefined;
  readonly optInCatalog?: readonly OptInModuleEntry[] | undefined;
}

export interface RunningDaemon {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly dataDir: string;
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly registry: ModuleRegistry;
  readonly drivers: DriverRegistry;
  readonly tools: ToolRegistry;
  readonly fleet: FleetCoordinator;
  readonly pty: PtyManager;
  readonly preview: PreviewRegistry;
  stop(): Promise<void>;
}

interface WsData {
  handlers?: {
    readonly onMessage: (raw: string) => Promise<void>;
    readonly onClose: () => void;
  };
}

export function resolveGoodVibesNextHome(): string {
  return process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'next');
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4878;
  const dataDir = options.dataDir ?? resolveGoodVibesNextHome();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const dbPath = options.dbPath ?? join(dataDir, 'goodvibes.db');
  const token = options.token ?? randomBytes(24).toString('hex');

  const sink = new EventSink(dbPath);
  const exposure = new ExposureTracker();
  const policy = new PolicyGate({ exposure });
  const engine = new SessionEngine(sink, policy);
  const registry = new ModuleRegistry(sink);
  const tools = new ToolRegistry();
  tools.registerAll(createBuiltinCoreTools());

  const drivers = new DriverRegistry();
  if (options.customDrivers && options.customDrivers.length > 0) {
    for (const d of options.customDrivers) drivers.register(d);
  } else {
    drivers.register(new NativeAgentDriver({ tools, exposure }));
    drivers.register(new ClaudeCodeAgentDriver());
    drivers.register(new CodexAgentDriver());
    drivers.register(new OpenCodeAgentDriver());
    drivers.register(new MuseAgentDriver());
    drivers.register(new AcpAgentDriver());
    drivers.register(new AntigravityAgentDriver({ baseHome: dataDir }));
  }

  // Probe driver availability cleanly (never spawns live Antigravity!)
  sink.setDriverStatuses(await drivers.probeAll());

  const fleet = new FleetCoordinator(sink, (node) => {
    if (node.sessionId) engine.cancelTurn(node.sessionId);
  });
  const pty = new PtyManager((ev) => { sink.commit([{ event: ev }]); });
  const preview = new PreviewRegistry((ev) => { sink.commit([{ event: ev }]); });
  const github = new GitHubForgeService();

  // Register always-on daemon heartbeat as a background service (hidden in Fleet by default!)
  fleet.upsertNode({
    id: 'svc_daemon_heartbeat',
    label: 'Daemon heartbeat',
    kind: 'background-service',
    driverId: 'native',
    status: 'idle',
    isBackgroundService: true,
  });

  // Track active driver sessions and last-applied model per GoodVibes session
  const activeDriverSessions = new Map<string, { session: DriverSession; model?: string | undefined }>();

  // Wire SessionEngine's TurnExecutor to the unified AgentDriver pipeline
  engine.setTurnExecutor(async (ctx) => {
    const project = sink.listProjects().find((p) => p.id === ctx.session.projectId);
    const cwd = ctx.session.worktreePath ?? project?.path ?? process.cwd();
    const providerDrivers = sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
    const defaultDriver = sink.getSetting<DriverId>('drivers.default', 'native');
    const driver = drivers.resolveForTurn({
      sessionDriverId: ctx.session.driverId,
      model: ctx.session.model,
      defaultDriver,
      providerDrivers,
    });

    // Only reset untrusted exposure for direct owner turns (session turn initiated via sendMessage)
    exposure.resetOnOwnerTurn(ctx.session.id, true);

    let cached = activeDriverSessions.get(ctx.session.id);
    if (!cached || cached.session.driverId !== driver.id) {
      if (cached) await cached.session.stop().catch(() => {});
      const started = await driver.startSession({
        sessionId: ctx.session.id,
        cwd,
        model: ctx.session.model,
      });
      cached = { session: started, model: ctx.session.model };
      activeDriverSessions.set(ctx.session.id, cached);
    } else if (ctx.session.model && ctx.session.model !== cached.model) {
      await cached.session.setModel?.(ctx.session.model);
      cached.model = ctx.session.model;
    }
    const dSession = cached.session;

    // Show external harness as active in Fleet while running (keyed per turn so next queued turn is never overwritten)
    const fleetNodeId = `turn_${ctx.turnId}`;
    if (driver.id !== 'native') {
      fleet.upsertNode({
        id: fleetNodeId,
        sessionId: ctx.session.id,
        label: `${driver.displayName}: ${ctx.session.title}`,
        kind: 'external-harness',
        driverId: driver.id,
        status: 'running',
        isBackgroundService: false,
      });
    }

    try {
      const result = await dSession.sendTurn(
        ctx.prompt,
        {
          onDelta: (delta) => engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, delta),
          onToolCall: (tool) => engine.emitToolCall(ctx.session.id, ctx.turnId, tool),
          onToolResult: (callId, status, detail, error) =>
            engine.emitToolResult(ctx.session.id, ctx.turnId, callId, status, detail, error),
          onApproval: async (req) => {
            const decision = await engine.gateToolAction({
              sessionId: ctx.session.id,
              turnId: ctx.turnId,
              callId: req.callId,
              toolName: req.toolName,
              riskClass: req.riskClass,
              summary: req.summary,
              workspaceRoot: cwd,
              command: req.command,
              targetPaths: req.targetPaths,
              signal: ctx.signal,
            });
            return decision.allowed;
          },
        },
        ctx.signal,
      );
      if (driver.id !== 'native') fleet.finishNode(fleetNodeId);
      if (result.cancelled || ctx.signal.aborted) {
        engine.settleTurnCancelled(ctx.session.id, ctx.turnId, ctx.assistantMessageId, result.content);
      } else {
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, result.content);
      }
    } catch (err) {
      if (driver.id !== 'native') fleet.finishNode(fleetNodeId);
      const message = err instanceof Error ? err.message : String(err);
      engine.settleTurnFailed(ctx.session.id, ctx.turnId, ctx.assistantMessageId, message);
    }
  });

  // Opt-in module catalog (built-in Milestone 2–4 opt-in modules + any caller-supplied modules)
  const optInMap = new Map<string, OptInModuleEntry>();
  for (const entry of createDefaultOptInCatalog({
    db: sink.db,
    exposure,
    getHostCeiling: () => {
      const parsed = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      return parsed.success ? parsed.data : 'ask';
    },
  })) {
    optInMap.set(entry.manifest.id, entry);
  }
  for (const entry of options.optInCatalog ?? []) {
    optInMap.set(entry.manifest.id, entry);
  }

  const getEnabledModules = (): string[] => {
    const raw = sink.getSetting<unknown>('modules.enabled', []);
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
  };

  // Core kernel RPC module
  const coreModule = defineModule({
    manifest: {
      id: 'core',
      name: 'GoodVibes Kernel Core',
      version: '4.0.0-alpha.1',
      kind: 'core',
      description: 'Projects, sessions, turns, queues, approvals, drivers, settings, and module control',
      capabilities: ['sessions', 'turns', 'queues', 'approvals', 'drivers', 'modules'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'shell.snapshot',
        riskClass: 'read',
        description: 'Fetch full materialized shell snapshot',
        inputSchema: z.object({}).optional(),
        handler: async () => sink.getShellSnapshot(),
      });
      ctx.registerRpc({
        method: 'project.upsert',
        riskClass: 'write',
        description: 'Add or update a workspace project',
        inputSchema: z.object({
          id: z.string().optional(),
          name: z.string().min(1),
          path: z.string().min(1),
          defaultBranch: z.string().optional(),
        }),
        handler: async (p) => engine.upsertProject({
          name: p.name,
          path: resolve(p.path),
          ...(p.id !== undefined ? { id: p.id } : {}),
          ...(p.defaultBranch !== undefined ? { defaultBranch: p.defaultBranch } : {}),
        }),
      });
      ctx.registerRpc({
        method: 'session.create',
        riskClass: 'write',
        description: 'Create a new chat session',
        inputSchema: z.object({
          projectId: z.string().min(1),
          title: z.string().optional(),
          driverId: DriverIdSchema.optional(),
          model: z.string().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
        }),
        handler: async (p) => engine.createSession(p),
      });
      ctx.registerRpc({
        method: 'session.update',
        riskClass: 'write',
        description: 'Update session title, driver, model, or worktree',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          title: z.string().optional(),
          driverId: DriverIdSchema.optional(),
          model: z.string().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
        }),
        handler: async (p) => engine.updateSession(p.sessionId, p),
      });
      ctx.registerRpc({
        method: 'session.delete',
        riskClass: 'write',
        description: 'Delete a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) {
            await ds.session.stop().catch(() => {});
            activeDriverSessions.delete(p.sessionId);
          }
          engine.deleteSession(p.sessionId);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'session.detail',
        riskClass: 'read',
        description: 'Fetch session messages, queued follow-ups, and checkpoints',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const detail = sink.getSessionDetail(p.sessionId);
          if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
          return detail;
        },
      });
      ctx.registerRpc({
        method: 'turn.send',
        riskClass: 'write',
        description: 'Send a prompt (starts turn if idle, or enqueues visible follow-up if running)',
        inputSchema: z.object({ sessionId: z.string().min(1), content: z.string().min(1) }),
        handler: async (p) => engine.sendMessage(p.sessionId, p.content),
      });
      ctx.registerRpc({
        method: 'turn.cancel',
        riskClass: 'write',
        description: 'Cancel the active turn in a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          engine.cancelTurn(p.sessionId);
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) await ds.session.interrupt().catch(() => {});
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'turn.steer',
        riskClass: 'write',
        description: 'Interrupt/steer the active turn with a new prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), content: z.string().min(1) }),
        handler: async (p) => {
          const session = sink.getSession(p.sessionId);
          const ds = activeDriverSessions.get(p.sessionId);
          if (session?.status === 'running' && ds?.session.steer) {
            await ds.session.steer(p.content);
            return { steeredInPlace: true };
          }
          const res = engine.steerMessage(p.sessionId, p.content);
          return { steeredInPlace: false, ...res };
        },
      });
      ctx.registerRpc({
        method: 'queue.edit',
        riskClass: 'write',
        description: 'Edit a queued follow-up prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1), content: z.string().min(1) }),
        handler: async (p) => {
          engine.editQueuedMessage(p.sessionId, p.itemId, p.content);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'queue.delete',
        riskClass: 'write',
        description: 'Remove a queued follow-up prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1) }),
        handler: async (p) => {
          engine.deleteQueuedMessage(p.sessionId, p.itemId);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'approval.resolve',
        riskClass: 'admin',
        description: 'Approve or deny a pending policy approval',
        inputSchema: z.object({
          approvalId: z.string().min(1),
          approved: z.boolean(),
          scope: ApprovalScopeSchema.optional(),
          reason: z.string().optional(),
        }),
        handler: async (p) => {
          engine.resolveApproval(p.approvalId, p.approved, {
            ...(p.scope !== undefined ? { scope: p.scope } : {}),
            ...(p.reason !== undefined ? { reason: p.reason } : {}),
          });
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'permissions.setMode',
        riskClass: 'admin',
        description: 'Set active permission mode (ask, jev-decides, plan, just-vibes, yolo)',
        inputSchema: z.object({ mode: PermissionModeSchema }),
        handler: async (p) => ({ mode: engine.setPermissionMode(p.mode) }),
      });
      ctx.registerRpc({
        method: 'drivers.status',
        riskClass: 'read',
        description: 'Probe status of all registered AgentDrivers',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const statuses = await drivers.probeAll();
          sink.setDriverStatuses(statuses);
          return { drivers: statuses };
        },
      });
      ctx.registerRpc({
        method: 'drivers.setDefault',
        riskClass: 'admin',
        description: 'Set the default driver for unmapped providers (recommended: native)',
        inputSchema: z.object({ driverId: DriverIdSchema }),
        handler: async (p) => ({ defaultDriver: engine.setDefaultDriver(p.driverId) }),
      });
      ctx.registerRpc({
        method: 'drivers.setProvider',
        riskClass: 'admin',
        description: 'Map a provider family (anthropic, openai, google, meta) to a concurrent CLI harness',
        inputSchema: z.object({ provider: z.string().min(1), driverId: DriverIdSchema }),
        handler: async (p) => ({ providerDrivers: engine.setProviderDriver(p.provider, p.driverId) }),
      });
      ctx.registerRpc({
        method: 'settings.get',
        riskClass: 'read',
        description: 'Read a daemon setting',
        inputSchema: z.object({ key: z.string().min(1) }),
        handler: async (p) => ({ key: p.key, value: sink.getSetting<unknown>(p.key, null) }),
      });
      ctx.registerRpc({
        method: 'settings.set',
        riskClass: 'admin',
        description: 'Write a daemon setting',
        inputSchema: z.object({ key: z.string().min(1), value: z.unknown().refine((v) => v !== undefined, 'value is required') }),
        handler: async (p) => {
          if (p.key === 'modules.enabled' && (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string'))) {
            throw new Error('modules.enabled must be an array of module IDs');
          }
          sink.setSetting(p.key, p.value);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'modules.list',
        riskClass: 'read',
        description: 'List active built-in modules and available opt-in modules',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const active = registry.listManifests().map((m) => ({ ...m, enabled: true, builtIn: !optInMap.has(m.id) }));
          const optIn = [...optInMap.values()]
            .filter((e) => !registry.has(e.manifest.id))
            .map((e) => ({ ...e.manifest, enabled: false, builtIn: false }));
          return { modules: [...active, ...optIn] };
        },
      });
      ctx.registerRpc({
        method: 'modules.setEnabled',
        riskClass: 'admin',
        description: 'Enable or disable an opt-in module live',
        inputSchema: z.object({ moduleId: z.string().min(1), enabled: z.boolean() }),
        handler: async (p) => {
          const entry = optInMap.get(p.moduleId);
          if (!entry) throw new Error(`Unknown opt-in module: ${p.moduleId}`);
          const enabledSet = new Set(getEnabledModules());
          if (p.enabled) {
            await registry.ensureRegistered(p.moduleId, entry.create);
            enabledSet.add(p.moduleId);
          } else {
            await registry.unregister(p.moduleId);
            enabledSet.delete(p.moduleId);
          }
          sink.setSetting('modules.enabled', [...enabledSet]);
          return { ok: true, moduleId: p.moduleId, enabled: p.enabled };
        },
      });
      ctx.registerRpc({
        method: 'v3.import',
        riskClass: 'write',
        description: 'Run explicit one-way read-only import from GoodVibes v3 (~/.goodvibes)',
        inputSchema: z.object({ sourceDir: z.string().optional() }).optional(),
        handler: async (p) => importFromV3({ sourceDir: p?.sourceDir, sink }),
      });
    },
  });

  await registry.register(coreModule);
  await registry.register(createVcsGitModule());
  await registry.register(createForgeGitHubModule(github));
  await registry.register(createPtyModule(pty));
  await registry.register(createPreviewModule(preview));
  await registry.register(createFleetModule(fleet));

  // Auto-load previously enabled opt-in modules
  for (const modId of getEnabledModules()) {
    const entry = optInMap.get(modId);
    if (entry && !registry.has(modId)) {
      await registry.register(entry.create());
    }
  }

  const hub = new KernelWsHub(sink, registry);

  const tokenBuf = Buffer.from(token, 'utf8');
  const safeEqualToken = (candidate: string | null): boolean => {
    if (!candidate) return false;
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length !== tokenBuf.length) return false;
    return timingSafeEqual(candBuf, tokenBuf);
  };

  const isAuthorized = (req: Request, allowQueryToken: boolean): boolean => {
    const auth = req.headers.get('authorization');
    if (auth?.startsWith('Bearer ') && safeEqualToken(auth.slice(7))) return true;
    if (allowQueryToken) {
      const url = new URL(req.url);
      return safeEqualToken(url.searchParams.get('token'));
    }
    return false;
  };

  const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
  const server = Bun.serve<WsData>({
    hostname: host,
    port: requestedPort,
    maxRequestBodySize: MAX_RPC_BODY_BYTES,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/health') {
        return Response.json({ ok: true, version: '4.0.0-alpha.1', cursor: sink.getCurrentSeq() });
      }
      if (url.pathname === '/ws') {
        if (!isAuthorized(req, true)) return new Response('Unauthorized', { status: 401 });
        const upgraded = srv.upgrade(req, { data: {} });
        return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/rpc' && req.method === 'POST') {
        if (!isAuthorized(req, false)) return new Response('Unauthorized', { status: 401 });
        const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
        if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
          return Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'RPC body exceeds limit' }, { status: 413 });
        }
        return req.text().then(async (rawText) => {
          if (Buffer.byteLength(rawText, 'utf8') > MAX_RPC_BODY_BYTES) {
            return Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'RPC body exceeds limit' }, { status: 413 });
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            return Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 });
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'RPC payload must be a JSON object' }, { status: 400 });
          }
          const rec = parsed as Record<string, unknown>;
          if (typeof rec['method'] !== 'string' || rec['method'].length === 0) {
            return Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'method must be a non-empty string' }, { status: 400 });
          }
          if (rec['idempotencyKey'] !== undefined && typeof rec['idempotencyKey'] !== 'string') {
            return Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'idempotencyKey must be a string' }, { status: 400 });
          }
          const res = await registry.invoke(rec['method'], rec['params'], rec['idempotencyKey'] as string | undefined);
          return Response.json(res, { status: res.ok ? 200 : res.status });
        });
      }
      // Serve built WebUI static assets if configured (strict realpath containment)
      if (options.webDistDir && existsSync(options.webDistDir)) {
        const distRoot = realpathSync(resolve(options.webDistDir));
        const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const candidate = resolve(distRoot, rel);
        if (
          (candidate === distRoot || candidate.startsWith(`${distRoot}${sep}`))
          && existsSync(candidate)
        ) {
          const realCandidate = realpathSync(candidate);
          if (
            realCandidate.startsWith(`${distRoot}${sep}`)
            && statSync(realCandidate).isFile()
          ) {
            return new Response(Bun.file(realCandidate));
          }
        }
        const fallback = join(distRoot, 'index.html');
        if (existsSync(fallback)) return new Response(Bun.file(fallback));
      }
      return new Response('Not Found', { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.data.handlers = hub.attach({
          send: (frame) => {
            try { ws.send(JSON.stringify(frame)); } catch { /* socket closed */ }
          },
        });
      },
      message(ws, message) {
        const raw = typeof message === 'string' ? message : Buffer.from(message).toString('utf8');
        void ws.data.handlers?.onMessage(raw);
      },
      close(ws) {
        ws.data.handlers?.onClose();
      },
    },
  });

  const actualPort = server.port ?? requestedPort;
  const httpUrl = `http://${host}:${actualPort}`;
  const wsUrl = `ws://${host}:${actualPort}/ws`;
  const discoveryPath = join(dataDir, 'daemon.json');

  if (options.writeDiscoveryFile !== false) {
    writeFileSync(
      discoveryPath,
      JSON.stringify({ pid: process.pid, host, port: actualPort, url: httpUrl, wsUrl, token, startedAt: Date.now() }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  return {
    port: actualPort,
    host,
    url: httpUrl,
    wsUrl,
    token,
    dataDir,
    sink,
    engine,
    registry,
    drivers,
    tools,
    fleet,
    pty,
    preview,
    async stop() {
      for (const ds of activeDriverSessions.values()) {
        await ds.session.stop().catch(() => {});
      }
      activeDriverSessions.clear();
      hub.dispose();
      await registry.disposeAll();
      server.stop(true);
      sink.close();
      if (options.writeDiscoveryFile !== false && existsSync(discoveryPath)) {
        try { rmSync(discoveryPath, { force: true }); } catch { /* ignore */ }
      }
    },
  };
}
