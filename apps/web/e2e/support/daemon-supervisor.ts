/**
 * Loopback supervisor launched by Playwright's `webServer` under Bun with
 * `scripts/test-network-guard.ts` preloaded.
 *
 * Each E2E test asks this supervisor to start an isolated, real in-process
 * `GoodVibesDaemon` (`startDaemon`) backed by a fresh temp `dataDir` and an
 * ephemeral loopback port (`port: 0`), serving the real built `apps/web/dist`.
 *
 * Hard safety guarantees:
 * - Never reads or mutates `~/.goodvibes/` or `~/.goodvibes/next/`.
 * - Never spawns live Antigravity (`agy`) or makes outbound network calls.
 * - Cleans up every daemon and temporary directory on DELETE or process exit.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { startDaemon, type RunningDaemon } from '../../../daemon/src/server.ts';

interface GateOutcome {
  readonly settled: boolean;
  readonly allowed?: boolean;
  readonly scope?: string;
  readonly reason?: string;
}

interface ManagedDaemon {
  readonly id: string;
  readonly daemon: RunningDaemon;
  readonly dataDir: string;
  readonly gates: Map<string, GateOutcome>;
}

const WEB_DIST_DIR = resolve(import.meta.dir, '../../dist');
const SUPERVISOR_PORT = Number.parseInt(process.env['GV_E2E_SUPERVISOR_PORT'] ?? '4891', 10) || 4891;
const SANDBOX_HOME = process.env['GV_E2E_SANDBOX_HOME']?.trim() || undefined;

if (SANDBOX_HOME) {
  mkdirSync(SANDBOX_HOME, { recursive: true });
}

function cleanupSandboxHome(): void {
  if (!SANDBOX_HOME) return;
  const resolvedSandbox = resolve(SANDBOX_HOME);
  const resolvedTmp = resolve(tmpdir());
  if (!resolvedSandbox.startsWith(`${resolvedTmp}${sep}`)) return;
  rmSync(resolvedSandbox, { recursive: true, force: true });
}

if (!existsSync(join(WEB_DIST_DIR, 'index.html'))) {
  console.error(
    `[e2e-supervisor] Missing built WebUI at ${WEB_DIST_DIR}/index.html. Run "bun run build:web" first.`,
  );
  process.exit(1);
}

const managedDaemons = new Map<string, ManagedDaemon>();
let nextId = 1;

async function stopManaged(id: string): Promise<boolean> {
  const entry = managedDaemons.get(id);
  if (!entry) return false;
  managedDaemons.delete(id);
  try {
    await entry.daemon.stop();
  } finally {
    rmSync(entry.dataDir, { recursive: true, force: true });
  }
  return true;
}

async function stopAll(): Promise<void> {
  const ids = [...managedDaemons.keys()];
  await Promise.all(ids.map((id) => stopManaged(id).catch(() => false)));
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: SUPERVISOR_PORT,
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, activeDaemons: managedDaemons.size });
    }

    if (req.method === 'POST' && url.pathname === '/daemons') {
      const body = await readJsonBody(req).catch(() => ({}));
      const enableModules = Array.isArray(body['enableModules'])
        ? body['enableModules'].filter((m): m is string => typeof m === 'string' && m.length > 0)
        : [];
      const dataDir = mkdtempSync(join(tmpdir(), 'gv-web-e2e-'));
      let daemon: RunningDaemon | null = null;
      try {
        daemon = await startDaemon({
          host: '127.0.0.1',
          port: 0,
          dataDir,
          webDistDir: WEB_DIST_DIR,
          writeDiscoveryFile: false,
        });

        for (const moduleId of enableModules) {
          const resp = await daemon.dispatchHttp(
            new Request(`${daemon.url}/api/rpc`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${daemon.token}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                method: 'modules.setEnabled',
                params: { moduleId, enabled: true },
              }),
            }),
          );
          if (!resp.ok) {
            const errText = await resp.text();
            throw new Error(`Failed enabling module ${moduleId}: HTTP ${resp.status} ${errText}`);
          }
        }

        const id = `d-${nextId++}-${Date.now().toString(36)}`;
        managedDaemons.set(id, { id, daemon, dataDir, gates: new Map() });
        return Response.json({
          id,
          url: daemon.url,
          wsUrl: daemon.wsUrl,
          token: daemon.token,
          dataDir,
        });
      } catch (err) {
        if (daemon) {
          await daemon.stop().catch(() => undefined);
        }
        rmSync(dataDir, { recursive: true, force: true });
        const msg = err instanceof Error ? err.message : String(err);
        return Response.json({ ok: false, message: msg }, { status: 500 });
      }
    }

    const triggerMatch = /^\/daemons\/([^/]+)\/trigger-approval$/.exec(url.pathname);
    if (req.method === 'POST' && triggerMatch) {
      const id = decodeURIComponent(triggerMatch[1]!);
      const entry = managedDaemons.get(id);
      if (!entry) return Response.json({ ok: false, message: 'Daemon not found' }, { status: 404 });
      const body = await readJsonBody(req);
      const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'] : '';
      if (!sessionId) {
        return Response.json({ ok: false, message: 'sessionId is required' }, { status: 400 });
      }
      const toolName = typeof body['toolName'] === 'string' ? body['toolName'] : 'exec';
      const command = typeof body['command'] === 'string' ? body['command'] : 'echo goodvibes-e2e-approval';
      const summary = typeof body['summary'] === 'string' ? body['summary'] : `Run ${command}`;
      const callId = `e2e-call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const turnId = `e2e-turn-${Date.now().toString(36)}`;

      entry.daemon.engine.setPermissionMode('ask');
      entry.gates.set(callId, { settled: false });

      let approvalId = '';
      let resolveApprovalCreated: ((id: string) => void) | null = null;
      const approvalCreated = new Promise<string>((resolvePromise) => {
        resolveApprovalCreated = resolvePromise;
      });

      const unsub = entry.daemon.sink.subscribe((env) => {
        if (
          env.event.type === 'approval.requested'
          && env.event.approval.sessionId === sessionId
          && env.event.approval.callId === callId
        ) {
          approvalId = env.event.approval.id;
          resolveApprovalCreated?.(approvalId);
        }
      });

      void entry.daemon.engine
        .gateToolAction({
          sessionId,
          turnId,
          callId,
          workspaceRoot: entry.dataDir,
          toolName,
          riskClass: 'exec',
          summary,
          command,
        })
        .then((outcome) => {
          entry.gates.set(callId, {
            settled: true,
            allowed: outcome.allowed,
            ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
            ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          });
        })
        .catch((err) => {
          entry.gates.set(callId, {
            settled: true,
            allowed: false,
            reason: err instanceof Error ? err.message : String(err),
          });
        });

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const resolvedId = await Promise.race([
        approvalCreated,
        new Promise<string>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('Timed out waiting for approval.requested event')), 5000);
        }),
      ]).finally(() => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        unsub();
      });

      return Response.json({
        approvalId: resolvedId || approvalId,
        callId,
        sessionId,
      });
    }

    const gateMatch = /^\/daemons\/([^/]+)\/gate-results\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && gateMatch) {
      const id = decodeURIComponent(gateMatch[1]!);
      const callId = decodeURIComponent(gateMatch[2]!);
      const entry = managedDaemons.get(id);
      if (!entry) return Response.json({ ok: false, message: 'Daemon not found' }, { status: 404 });
      const gate = entry.gates.get(callId);
      if (!gate) return Response.json({ ok: false, message: 'Gate call not found' }, { status: 404 });
      return Response.json(gate);
    }

    const deleteMatch = /^\/daemons\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1]!);
      const existed = await stopManaged(id);
      return Response.json({ ok: existed });
    }

    return Response.json({ ok: false, message: 'Not found' }, { status: 404 });
  },
});

console.log(`[e2e-supervisor] Ready on http://127.0.0.1:${server.port} (serving ${WEB_DIST_DIR})`);

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await stopAll();
    server.stop(true);
  } finally {
    cleanupSandboxHome();
  }
  process.exit(0);
};

process.on('exit', () => {
  cleanupSandboxHome();
});

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});
