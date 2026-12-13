import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, type PreviewTargetRecord, type SessionEvent } from '@goodvibes/contracts';
import { assertSafeServiceBaseUrl, runContained } from '@goodvibes/sandbox';

const LOOPBACK_OR_WILDCARD_HEX = new Set([
  // IPv4: 127.0.0.1 (LE & BE), 0.0.0.0
  '0100007F',
  '7F000001',
  '00000000',
  // IPv6: ::1 (LE & BE), ::
  '00000000000000000000000001000000',
  '00000000000000000000000000000001',
  '00000000000000000000000000000000',
  // IPv4-mapped IPv6: ::ffff:127.0.0.1 (LE & BE) and ::ffff:0.0.0.0
  '0000000000000000FFFF00000100007F',
  '00000000000000000000FFFF7F000001',
  '0000000000000000FFFF000000000000',
  '00000000000000000000FFFF00000000',
]);

/**
 * Parse Linux `/proc/net/tcp` (and `/proc/net/tcp6`) LISTEN sockets on loopback
 * (including dual-stack IPv4-mapped IPv6 `::ffff:127.0.0.1`) so GoodVibes can detect
 * active local dev servers without shelling out.
 */
export function parseProcNetTcpListeners(content: string): number[] {
  const ports = new Set<number>();
  const lines = content.split('\n').slice(1);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const localAddr = cols[1] ?? '';
    const state = cols[3] ?? '';
    if (state.toUpperCase() !== '0A') continue; // 0A == TCP_LISTEN
    const colon = localAddr.lastIndexOf(':');
    if (colon === -1) continue;
    const ipHex = localAddr.slice(0, colon).toUpperCase();
    const portHex = localAddr.slice(colon + 1);
    if (!LOOPBACK_OR_WILDCARD_HEX.has(ipHex)) {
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
    const matches = line.matchAll(/(?:127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]|\[::ffff:127\.0\.0\.1\]|::ffff:127\.0\.0\.1|\*|localhost):(\d{4,5})\b/gi);
    for (const m of matches) {
      const port = Number.parseInt(m[1]!, 10);
      if (port >= 1024 && port <= 65535) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

export const COMMON_DEV_PORTS: ReadonlySet<number> = new Set([
  3000, 3001, 3002, 3003, 3004, 3005, 3008, 3010,
  4000, 4001, 4173, 4174, 4175, 4200, 4321,
  5000, 5001, 5173, 5174, 5175, 5176, 5177, 5178, 5179, 5500,
  6006,
  8000, 8001, 8008, 8080, 8081, 8088, 8443, 8787, 8888,
  9000, 9090,
]);

const DEFAULT_MAX_PREVIEW_TARGETS = 64;

export interface PreviewScanOptions {
  readonly excludePorts?: readonly number[] | undefined;
  readonly projectId?: string | undefined;
  /** Additional or override ports to recognize as dev servers. */
  readonly allowedPorts?: readonly number[] | undefined;
  /** When true, accept any listening unprivileged port (1024-65535) not in `excludePorts`. */
  readonly includeAllUnprivileged?: boolean | undefined;
  /** Optional override for `/proc/net/tcp*` contents (useful for deterministic testing). */
  readonly procNetSources?: readonly string[] | undefined;
}

export class PreviewRegistry {
  private readonly targets = new Map<string, PreviewTargetRecord>();
  private readonly maxTargets: number;

  constructor(
    private readonly emitEvent?: (event: SessionEvent) => void,
    options?: { readonly maxTargets?: number | undefined },
  ) {
    this.maxTargets = Math.max(1, options?.maxTargets ?? DEFAULT_MAX_PREVIEW_TARGETS);
  }

  register(input: { readonly projectId?: string | undefined; readonly url: string; readonly port: number; readonly title: string }): PreviewTargetRecord {
    if (this.targets.size >= this.maxTargets) {
      throw new Error(`Maximum preview targets (${this.maxTargets}) reached; remove an existing preview first.`);
    }
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new Error(`Invalid preview port: ${String(input.port)}`);
    }
    const normalizedUrl = assertSafeServiceBaseUrl(input.url, 'Preview URL', {
      allowQuery: true,
      preserveTrailingSlash: true,
    });
    const parsed = new URL(normalizedUrl);
    const effectivePort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (effectivePort !== input.port) {
      throw new Error(`Preview URL port (${effectivePort}) does not match declared port (${input.port})`);
    }
    const id = `prev_${randomUUID().slice(0, 8)}`;
    const record: PreviewTargetRecord = {
      id,
      projectId: input.projectId ?? 'default',
      url: normalizedUrl,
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
      if (!existingByPort.has(port) && this.targets.size < this.maxTargets) {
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

  private isAcceptedDevPort(port: number, exclude: ReadonlySet<number>, options?: PreviewScanOptions): boolean {
    if (exclude.has(port)) return false;
    if (options?.includeAllUnprivileged) return true;
    if (options?.allowedPorts) {
      return options.allowedPorts.includes(port) || COMMON_DEV_PORTS.has(port);
    }
    return COMMON_DEV_PORTS.has(port);
  }

  scanLocalDevPorts(
    excludePorts: readonly number[] = [],
    projectId = 'default',
    options?: Omit<PreviewScanOptions, 'excludePorts' | 'projectId'>,
  ): PreviewTargetRecord[] {
    const exclude = new Set(excludePorts);
    const detectedPorts = new Set<number>();
    const scanOpts: PreviewScanOptions = { ...options, excludePorts, projectId };
    if (options?.procNetSources) {
      for (const content of options.procNetSources) {
        for (const p of parseProcNetTcpListeners(content)) {
          if (this.isAcceptedDevPort(p, exclude, scanOpts)) detectedPorts.add(p);
        }
      }
    } else {
      for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
        if (!existsSync(file)) continue;
        try {
          for (const p of parseProcNetTcpListeners(readFileSync(file, 'utf8'))) {
            if (this.isAcceptedDevPort(p, exclude, scanOpts)) detectedPorts.add(p);
          }
        } catch {
          // ignore unreadable procfs
        }
      }
    }
    return this.applyDetectedPorts(detectedPorts, projectId);
  }

  async scanLocalDevPortsAsync(
    excludePorts: readonly number[] = [],
    projectId = 'default',
    options?: Omit<PreviewScanOptions, 'excludePorts' | 'projectId'>,
  ): Promise<PreviewTargetRecord[]> {
    if (options?.procNetSources || (process.platform === 'linux' && existsSync('/proc/net/tcp'))) {
      return this.scanLocalDevPorts(excludePorts, projectId, options);
    }
    const exclude = new Set(excludePorts);
    const detectedPorts = new Set<number>();
    const scanOpts: PreviewScanOptions = { ...options, excludePorts, projectId };
    try {
      const cmd = process.platform === 'win32'
        ? ['netstat', '-ano']
        : ['lsof', '-iTCP', '-sTCP:LISTEN', '-P', '-n'];
      const res = await runContained(cmd, { cwd: process.cwd(), timeoutMs: 4_000, maxOutputBytes: 128 * 1024 });
      if (res.exitCode === 0) {
        for (const p of parseCrossPlatformListeners(res.stdout)) {
          if (this.isAcceptedDevPort(p, exclude, scanOpts)) detectedPorts.add(p);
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
