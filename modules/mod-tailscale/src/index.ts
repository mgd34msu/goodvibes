import { z } from 'zod';
import { defineModule, foldedSearchTerms, foldSearchText, type GoodVibesModule, holdsEveryTerm } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { ensurePrivateSafeTmpCwd, KeptInMemory, runContained } from '@goodvibes/sandbox';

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

export type TailscaleRunner = (args: readonly string[]) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated?: boolean | undefined;
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
}>;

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

function findActiveFunnelTargetsForPort(raw: unknown, httpsPort: number): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tailscale serve status returned non-object JSON payload');
  }
  const active: string[] = [];
  const visited = new Set<object>();
  const inspectServeConfig = (obj: Record<string, unknown>, prefix: string): void => {
    if (visited.has(obj)) return;
    visited.add(obj);
    const allowFunnel = obj['AllowFunnel'];
    if (allowFunnel !== undefined && allowFunnel !== null) {
      if (typeof allowFunnel !== 'object' || Array.isArray(allowFunnel)) {
        throw new Error('tailscale serve status returned malformed AllowFunnel section');
      }
      for (const [hostPort, enabled] of Object.entries(allowFunnel as Record<string, unknown>)) {
        if (enabled === false) continue;
        if (enabled !== true) {
          throw new Error(`tailscale serve status returned malformed AllowFunnel entry "${redactLocalText(hostPort)}"`);
        }
        const lastColon = hostPort.lastIndexOf(':');
        if (lastColon < 0) {
          // Unparseable hostPort with Funnel enabled: fail closed.
          active.push(`${prefix}${hostPort}`);
          continue;
        }
        const portStr = hostPort.slice(lastColon + 1);
        if (!/^\d+$/.test(portStr)) {
          // Empty or non-numeric port with Funnel enabled: fail closed.
          active.push(`${prefix}${hostPort}`);
          continue;
        }
        const portNum = Number(portStr);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535 || portNum === httpsPort) {
          active.push(`${prefix}${hostPort}`);
        }
      }
    }
    const foreground = obj['Foreground'];
    if (foreground !== undefined && foreground !== null) {
      if (typeof foreground !== 'object' || Array.isArray(foreground)) {
        throw new Error('tailscale serve status returned malformed Foreground section');
      }
      for (const [fgKey, fgConfig] of Object.entries(foreground as Record<string, unknown>)) {
        if (fgConfig === undefined || fgConfig === null) continue;
        if (typeof fgConfig !== 'object' || Array.isArray(fgConfig)) {
          throw new Error(`tailscale serve status returned malformed Foreground entry "${redactLocalText(fgKey)}"`);
        }
        inspectServeConfig(fgConfig as Record<string, unknown>, `${prefix}foreground:${fgKey}:`);
      }
    }
  };
  inspectServeConfig(raw as Record<string, unknown>, '');
  return active;
}

export class TailscaleService {
  private serveChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly runner: TailscaleRunner = async (args) => {
      if (Bun.which('tailscale', { PATH: process.env['PATH'] ?? '' }) === null) {
        throw new Error('Tailscale is not installed on this computer');
      }
      const kept = new KeptInMemory('The answer of Tailscale');
      const pieces: Uint8Array[] = [];
      const tooMuch = new AbortController();
      const res = await runContained(['tailscale', ...args], {
        cwd: ensurePrivateSafeTmpCwd('goodvibes-tailscale'),
        timeoutMs: 15_000,
        signal: tooMuch.signal,
        // A large network has megabytes of devices
        onOutput: (piece) => {
          if (tooMuch.signal.aborted) return;
          try {
            kept.add(piece.byteLength);
            pieces.push(piece);
          } catch (err) {
            tooMuch.abort(err);
          }
        },
      });
      tooMuch.signal.throwIfAborted();
      return {
        exitCode: res.exitCode,
        stdout: Buffer.concat(pieces).toString('utf8'),
        stderr: res.stderr,
        timedOut: res.timedOut,
        aborted: res.aborted,
      };
    },
  ) {}

  private enqueueServe<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serveChain.then(fn, fn);
    this.serveChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async status(): Promise<TailscaleStatus> {
    const res = await this.runner(['status', '--json']);
    if (res.timedOut) {
      throw new Error('tailscale status timed out');
    }
    if (res.aborted) {
      throw new Error('tailscale status aborted');
    }
    if (res.exitCode !== 0) {
      throw new Error(`tailscale status failed (${res.exitCode}): ${redactLocalText(res.stderr || res.stdout).trim()}`);
    }
    if (res.truncated) {
      throw new Error('tailscale status output exceeded maximum buffer size');
    }
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(res.stdout);
    } catch {
      throw new Error('tailscale status returned malformed JSON');
    }
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      throw new Error('tailscale status returned non-object JSON payload');
    }
    const parsed = rawParsed as {
      BackendState?: unknown;
      Self?: unknown;
      Peer?: unknown;
    };
    const self =
      parsed.Self && typeof parsed.Self === 'object' && !Array.isArray(parsed.Self)
        ? parsePeer('self', parsed.Self as Record<string, unknown>)
        : undefined;
    const peers: TailscalePeer[] = [];
    if (parsed.Peer && typeof parsed.Peer === 'object' && !Array.isArray(parsed.Peer)) {
      for (const [id, node] of Object.entries(parsed.Peer as Record<string, unknown>)) {
        if (node && typeof node === 'object' && !Array.isArray(node)) {
          peers.push(parsePeer(id, node as Record<string, unknown>));
        }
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

  async serveEnable(input: {
    readonly port: number;
    readonly httpsPort?: number | undefined;
    readonly path?: string | undefined;
    readonly allowFunnel?: boolean | undefined;
  }): Promise<{ readonly enabled: boolean; readonly target: string; readonly address?: string | undefined; readonly output: string }> {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new Error(`Invalid local port: ${input.port}`);
    }
    const httpsPort = input.httpsPort ?? 443;
    if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
      throw new Error(`Invalid httpsPort: ${httpsPort}`);
    }
    const path = input.path !== undefined ? validateServePath(input.path) : '/';
    const allowFunnel = input.allowFunnel === true;
    const target = `http://127.0.0.1:${input.port}`;
    const args = ['serve', '--bg', `--https=${httpsPort}`, `--set-path=${path}`, target];
    return this.enqueueServe(async () => {
      const st = await this.status();
      if (st.backendState !== 'Running') {
        throw new Error(
          `Tailscale is not running (BackendState=${redactLocalText(st.backendState)}); refusing to enable tailscale serve`,
        );
      }
      if (!allowFunnel) {
        const serveStatusRes = await this.runner(['serve', 'status', '--json']);
        if (serveStatusRes.timedOut) {
          throw new Error('tailscale serve status timed out; refusing to enable tailscale serve without verifying Funnel state');
        }
        if (serveStatusRes.aborted) {
          throw new Error('tailscale serve status aborted; refusing to enable tailscale serve without verifying Funnel state');
        }
        if (serveStatusRes.exitCode !== 0) {
          throw new Error(
            `tailscale serve status failed (${serveStatusRes.exitCode}); refusing to enable tailscale serve without verifying Funnel state: ${redactLocalText(serveStatusRes.stderr || serveStatusRes.stdout).trim()}`,
          );
        }
        if (serveStatusRes.truncated) {
          throw new Error('tailscale serve status output exceeded maximum buffer size; refusing to enable tailscale serve');
        }
        let parsedServeStatus: unknown;
        try {
          parsedServeStatus = JSON.parse(serveStatusRes.stdout);
        } catch {
          throw new Error('tailscale serve status returned malformed JSON; refusing to enable tailscale serve');
        }
        const activeFunnel = findActiveFunnelTargetsForPort(parsedServeStatus, httpsPort);
        if (activeFunnel.length > 0) {
          throw new Error(
            `Refusing to enable tailscale serve on HTTPS port ${httpsPort}: Tailscale Funnel is active (${activeFunnel.map((t) => redactLocalText(t)).join(', ')}), which would expose the local service to the public internet. Disable Funnel on port ${httpsPort} first or pass allowFunnel: true explicitly.`,
          );
        }
      }
      const res = await this.runner(args);
      if (res.timedOut) {
        throw new Error('tailscale serve timed out');
      }
      if (res.aborted) {
        throw new Error('tailscale serve aborted');
      }
      if (res.exitCode !== 0) {
        throw new Error(`tailscale serve failed (${res.exitCode}): ${redactLocalText(res.stderr || res.stdout).trim()}`);
      }
      const host = st.self?.dnsName;
      return {
        enabled: true,
        target,
        // Tailscale names it without the slash at its end, and pages find their files next to the address with it.
        ...(host ? { address: `https://${host}${httpsPort === 443 ? '' : `:${httpsPort}`}${path.replace(/\/?$/, '/')}` } : {}),
        output: redactLocalText(res.stdout).trim(),
      };
    });
  }

  async serveDisable(): Promise<{ readonly disabled: boolean }> {
    return this.enqueueServe(async () => {
      const res = await this.runner(['serve', 'reset']);
      if (res.timedOut) {
        throw new Error('tailscale serve reset timed out');
      }
      if (res.aborted) {
        throw new Error('tailscale serve reset aborted');
      }
      if (res.exitCode !== 0) {
        throw new Error(`tailscale serve reset failed (${res.exitCode}): ${redactLocalText(res.stderr || res.stdout).trim()}`);
      }
      return { disabled: true };
    });
  }
}

/** Devices the agent gets at a time. */
const AGENT_DEVICE_ROWS = 100;

/** Those that are online first. */
function describeStatusForAgent({ backendState, self, peers }: TailscaleStatus, ask: { readonly search?: string | undefined; readonly offset?: number | undefined }): string {
  const about = ({ dnsName, tailscaleIps, os }: TailscalePeer): string => [dnsName, ...tailscaleIps, os ?? ''].filter(Boolean).join(', ');
  const line = (peer: TailscalePeer): string => `${peer.hostName}${about(peer) ? ` (${about(peer)})` : ''}: ${peer.online ? 'online' : 'offline'}`;
  const terms = foldedSearchTerms(ask.search ?? '');
  const found = peers
    .filter((peer) => holdsEveryTerm(foldSearchText(`${peer.hostName}\n${about(peer)}`), terms))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));
  const { offset = 0 } = ask;
  const page = found.slice(offset, offset + AGENT_DEVICE_ROWS);
  const next = offset + page.length;
  return [
    `State: ${backendState}.`,
    ...(self ? [`This computer: ${line(self)}.`] : []),
    peers.length === 0 ? 'There are no other devices.' : `Other devices: ${peers.length}, ${peers.filter(({ online }) => online).length} of them online.`,
    ...(terms.length > 0 ? [`Found by the search: ${found.length}.`] : []),
    ...(page.length === found.length ? []
      : page.length === 0 ? [`Offset ${offset} is behind the last of ${found.length}.`]
      : [`Listed here: ${offset + 1} to ${next} of ${found.length}.${next < found.length ? ` More with offset ${next}, or with a search.` : ''}`]),
    ...page.map((peer) => `- ${line(peer)}`),
  ].join('\n');
}

export function createTailscaleModule(service = new TailscaleService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-tailscale',
      name: 'Tailscale',
      version: '4.4.0',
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
          allowFunnel: z.boolean().optional(),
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
        description: `See whether Tailscale runs here, and the devices of its network with address, system and whether they are online, ${AGENT_DEVICE_ROWS} at a time.`,
        riskClass: 'read',
        inputSchema: z.object({
          search: z.string().max(200).optional().describe('Only devices whose name, address or system holds every word of it'),
          offset: z.number().int().min(0).optional().describe('Where the list goes on, as the page before says'),
        }),
        activityLabel: () => 'Checking Tailscale status',
        execute: async (input) => {
          const st = await service.status();
          return { output: describeStatusForAgent(st, input as { search?: string; offset?: number }), detail: st.backendState };
        },
      });
    },
  });
}
