import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, type PreviewTargetRecord, type SessionEvent } from '@goodvibes/contracts';
import { runContained } from '@goodvibes/sandbox';

/**
 * Parse Linux `/proc/net/tcp` (and `/proc/net/tcp6`) LISTEN sockets on loopback
 * so GoodVibes can detect active local dev servers without shelling out.
 */
export function parseProcNetTcpListeners(content: string): number[] {
  const ports = new Set<number>();
  const lines = content.split('\n').slice(1);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const localAddr = cols[1] ?? '';
    const state = cols[3] ?? '';
    if (state !== '0A') continue; // 0A == TCP_LISTEN
    const colon = localAddr.lastIndexOf(':');
    if (colon === -1) continue;
    const ipHex = localAddr.slice(0, colon);
    const portHex = localAddr.slice(colon + 1);
    // Allow 127.0.0.1 (0100007F), 0.0.0.0 (00000000), ::1, or ::
    if (
      ipHex !== '0100007F'
      && ipHex !== '00000000'
      && ipHex !== '00000000000000000000000001000000'
      && ipHex !== '00000000000000000000000000000000'
    ) {
      continue;
    }
    const port = Number.parseInt(portHex, 16);
    if (port >= 1024 && port <= 65535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** Parse macOS/BSD `lsof -iTCP -sTCP:LISTEN -P -n` or Windows `netstat -ano` output for local LISTEN ports. */
export function parseCrossPlatformListeners(output: string): number[] {
  const ports = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    if (!/\bLISTEN(?:ING)?\b/i.test(line)) continue;
    const matches = line.matchAll(/(?:127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]|\*|localhost):(\d{4,5})\b/g);
    for (const m of matches) {
      const port = Number.parseInt(m[1]!, 10);
      if (port >= 1024 && port <= 65535) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

const COMMON_DEV_PORTS = new Set([3000, 3001, 4173, 4321, 5173, 5174, 8000, 8080, 8787, 8888]);

export class PreviewRegistry {
  private readonly targets = new Map<string, PreviewTargetRecord>();

  constructor(private readonly emitEvent?: (event: SessionEvent) => void) {}

  register(input: { readonly projectId?: string | undefined; readonly url: string; readonly port: number; readonly title: string }): PreviewTargetRecord {
    const parsed = new URL(input.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Preview URL must use http:// or https:// (got ${parsed.protocol})`);
    }
    const id = `prev_${randomUUID().slice(0, 8)}`;
    const record: PreviewTargetRecord = {
      id,
      projectId: input.projectId ?? 'default',
      url: input.url,
      port: input.port,
      title: input.title,
      alive: true,
      detectedAt: Date.now(),
    };
    this.targets.set(id, record);
    this.emitEvent?.({ type: 'preview.updated', targets: this.list() });
    return record;
  }

  remove(id: string): void {
    this.targets.delete(id);
    this.emitEvent?.({ type: 'preview.updated', targets: this.list() });
  }

  list(): PreviewTargetRecord[] {
    return [...this.targets.values()];
  }

  private applyDetectedPorts(detectedPorts: Set<number>, projectId: string): PreviewTargetRecord[] {
    // Remove stale auto-detected ports that stopped listening
    for (const [id, target] of this.targets.entries()) {
      if (id.startsWith('prev_port_') && !detectedPorts.has(target.port)) {
        this.targets.delete(id);
      }
    }
    const existingByPort = new Map([...this.targets.values()].map((t) => [t.port, t]));
    for (const port of detectedPorts) {
      if (!existingByPort.has(port)) {
        const record: PreviewTargetRecord = {
          id: `prev_port_${port}`,
          projectId,
          url: `http://127.0.0.1:${port}`,
          port,
          title: `Local dev server :${port}`,
          alive: true,
          detectedAt: Date.now(),
        };
        this.targets.set(record.id, record);
      }
    }
    const list = this.list();
    this.emitEvent?.({ type: 'preview.updated', targets: list });
    return list;
  }

  scanLocalDevPorts(excludePorts: readonly number[] = [], projectId = 'default'): PreviewTargetRecord[] {
    const exclude = new Set(excludePorts);
    const detectedPorts = new Set<number>();
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      if (!existsSync(file)) continue;
      try {
        for (const p of parseProcNetTcpListeners(readFileSync(file, 'utf8'))) {
          if (!exclude.has(p) && COMMON_DEV_PORTS.has(p)) detectedPorts.add(p);
        }
      } catch {
        // ignore unreadable procfs
      }
    }
    return this.applyDetectedPorts(detectedPorts, projectId);
  }

  async scanLocalDevPortsAsync(excludePorts: readonly number[] = [], projectId = 'default'): Promise<PreviewTargetRecord[]> {
    if (process.platform === 'linux' && existsSync('/proc/net/tcp')) {
      return this.scanLocalDevPorts(excludePorts, projectId);
    }
    const exclude = new Set(excludePorts);
    const detectedPorts = new Set<number>();
    try {
      const cmd = process.platform === 'win32'
        ? ['netstat', '-ano']
        : ['lsof', '-iTCP', '-sTCP:LISTEN', '-P', '-n'];
      const res = await runContained(cmd, { cwd: process.cwd(), timeoutMs: 4_000, maxOutputBytes: 128 * 1024 });
      if (res.exitCode === 0) {
        for (const p of parseCrossPlatformListeners(res.stdout)) {
          if (!exclude.has(p) && COMMON_DEV_PORTS.has(p)) detectedPorts.add(p);
        }
      }
    } catch {
      // Best-effort cross-platform scan
    }
    return this.applyDetectedPorts(detectedPorts, projectId);
  }
}

export function createPreviewModule(registry: PreviewRegistry): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'preview',
      name: 'Embedded Live Preview',
      version: '4.0.0-alpha.1',
      kind: 'core',
      description: 'Detect local dev server ports and manage embedded live preview targets',
      capabilities: ['preview.list', 'preview.scan', 'preview.register'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'preview.list',
        riskClass: 'read',
        description: 'List active live preview targets',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ targets: registry.list() }),
      });
      ctx.registerRpc({
        method: 'preview.scan',
        riskClass: 'read',
        description: 'Scan local loopback ports for dev servers',
        inputSchema: z.object({ excludePorts: z.array(z.number().int()).optional(), projectId: z.string().optional() }).optional(),
        handler: async (p) => ({ targets: await registry.scanLocalDevPortsAsync(p?.excludePorts ?? [], p?.projectId) }),
      });
      ctx.registerRpc({
        method: 'preview.register',
        riskClass: 'write',
        description: 'Register a preview URL target',
        inputSchema: z.object({ projectId: z.string().optional(), url: z.string().url(), port: z.number().int().positive(), title: z.string().min(1) }),
        handler: async (p) => registry.register(p),
      });
    },
  });
}
