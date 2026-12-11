import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { runContained } from '@goodvibes/sandbox';

export interface TailscalePeer {
  readonly id: string;
  readonly hostName: string;
  readonly dnsName: string;
  readonly tailscaleIps: readonly string[];
  readonly online: boolean;
  readonly os?: string | undefined;
}

export interface TailscaleStatus {
  readonly backendState: string;
  readonly self?: TailscalePeer | undefined;
  readonly peers: readonly TailscalePeer[];
}

export type TailscaleRunner = (args: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;

const SAFE_SERVE_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;

function validateServePath(path: string): string {
  const trimmed = path.trim();
  if (!SAFE_SERVE_PATH_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('//')) {
    throw new Error(`Invalid tailscale serve path: "${redactLocalText(trimmed)}"`);
  }
  return trimmed;
}

function parsePeer(rawId: string, node: Record<string, unknown>): TailscalePeer {
  const ips = Array.isArray(node['TailscaleIPs'])
    ? node['TailscaleIPs'].filter((v): v is string => typeof v === 'string')
    : [];
  const os = typeof node['OS'] === 'string' && node['OS'].trim() ? node['OS'].trim() : undefined;
  return {
    id: rawId,
    hostName: typeof node['HostName'] === 'string' ? redactLocalText(node['HostName']) : rawId,
    dnsName: typeof node['DNSName'] === 'string' ? redactLocalText(node['DNSName'].replace(/\.$/, '')) : '',
    tailscaleIps: ips,
    online: Boolean(node['Online']),
    ...(os !== undefined ? { os } : {}),
  };
}

export class TailscaleService {
  constructor(
    private readonly runner: TailscaleRunner = async (args) => {
      const res = await runContained(['tailscale', ...args], {
        cwd: process.cwd(),
        timeoutMs: 15_000,
        maxOutputBytes: 512 * 1024,
      });
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    },
  ) {}

  async status(): Promise<TailscaleStatus> {
    const res = await this.runner(['status', '--json']);
    if (res.exitCode !== 0) {
      throw new Error(`tailscale status failed (${res.exitCode}): ${redactLocalText(res.stderr || res.stdout).trim()}`);
    }
    const parsed = JSON.parse(res.stdout) as {
      BackendState?: unknown;
      Self?: Record<string, unknown>;
      Peer?: Record<string, Record<string, unknown>>;
    };
    const self = parsed.Self && typeof parsed.Self === 'object' ? parsePeer('self', parsed.Self) : undefined;
    const peers: TailscalePeer[] = [];
    if (parsed.Peer && typeof parsed.Peer === 'object') {
      for (const [id, node] of Object.entries(parsed.Peer)) {
        if (node && typeof node === 'object') peers.push(parsePeer(id, node));
      }
    }
    return {
      backendState: typeof parsed.BackendState === 'string' ? parsed.BackendState : 'Unknown',
      ...(self !== undefined ? { self } : {}),
      peers,
    };
  }

  async listPeers(): Promise<readonly TailscalePeer[]> {
    const st = await this.status();
    return st.peers;
  }

  async serveEnable(input: { readonly port: number; readonly httpsPort?: number | undefined; readonly path?: string | undefined }): Promise<{ readonly enabled: boolean; readonly target: string; readonly output: string }> {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new Error(`Invalid local port: ${input.port}`);
    }
    const httpsPort = input.httpsPort ?? 443;
    if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
      throw new Error(`Invalid httpsPort: ${httpsPort}`);
    }
    const path = input.path !== undefined ? validateServePath(input.path) : '/';
    const target = `http://127.0.0.1:${input.port}`;
    const args = ['serve', '--bg', `--https=${httpsPort}`, `--set-path=${path}`, target];
    const res = await this.runner(args);
    if (res.exitCode !== 0) {
      throw new Error(`tailscale serve failed (${res.exitCode}): ${redactLocalText(res.stderr || res.stdout).trim()}`);
    }
    return { enabled: true, target, output: redactLocalText(res.stdout).trim() };
  }

  async serveDisable(): Promise<{ readonly disabled: boolean }> {
    const res = await this.runner(['serve', 'reset']);
    if (res.exitCode !== 0) {
      throw new Error(`tailscale serve reset failed (${res.exitCode}): ${redactLocalText(res.stderr || res.stdout).trim()}`);
    }
    return { disabled: true };
  }
}

export function createTailscaleModule(service = new TailscaleService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-tailscale',
      name: 'Tailscale',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Inspect Tailscale tailnet peers and manage guided HTTPS tailscale serve endpoints',
      capabilities: ['tailscale.status', 'tailscale.peers', 'tailscale.serveEnable', 'tailscale.serveDisable'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'tailscale.status',
        riskClass: 'read',
        description: 'Inspect local Tailscale status and self/peer nodes',
        inputSchema: z.object({}).optional(),
        handler: async () => service.status(),
      });
      ctx.registerRpc({
        method: 'tailscale.peers',
        riskClass: 'read',
        description: 'List Tailscale tailnet peers',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ peers: await service.listPeers() }),
      });
      ctx.registerRpc({
        method: 'tailscale.serveEnable',
        riskClass: 'admin',
        description: 'Expose a loopback port over tailnet HTTPS via tailscale serve',
        inputSchema: z.object({
          port: z.number().int().min(1).max(65535),
          httpsPort: z.number().int().min(1).max(65535).optional(),
          path: z.string().min(1).optional(),
        }),
        handler: async (p) => service.serveEnable(p),
      });
      ctx.registerRpc({
        method: 'tailscale.serveDisable',
        riskClass: 'admin',
        description: 'Reset tailscale serve configuration',
        inputSchema: z.object({}).optional(),
        handler: async () => service.serveDisable(),
      });
      ctx.registerTool?.({
        name: 'tailscale_status',
        description: 'Inspect Tailscale tailnet status and peers.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Checking Tailscale status',
        execute: async () => {
          const st = await service.status();
          return { output: JSON.stringify(st).slice(0, 1200), detail: st.backendState };
        },
      });
    },
  });
}
