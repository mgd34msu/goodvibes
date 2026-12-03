import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Lightweight SSH Remote Tool Shim + Unified Node Auto-Discovery.
 *
 * Security boundary: 100% of API credentials, Jev judgment, the 2-pass permission
 * gate, memory stores, and session transcripts stay strictly LOCAL. Only approved
 * file/exec tool frames travel over SSH stdio to the remote target.
 */

export interface SshConfigHostEntry {
  readonly alias: string;
  readonly hostName: string;
  readonly user?: string | undefined;
  readonly port?: number | undefined;
  readonly identityFile?: string | undefined;
}

export interface TailscalePeerEntry {
  readonly name: string;
  readonly dnsName: string;
  readonly tailscaleIp: string;
  readonly os?: string | undefined;
  readonly online: boolean;
}

export interface DiscoveredRemoteNode {
  readonly id: string;
  readonly label: string;
  readonly source: 'ssh-config' | 'tailscale' | 'cluster';
  readonly address: string;
  readonly user?: string | undefined;
  readonly port?: number | undefined;
  readonly online: boolean;
}

export type SshShimToolName = 'read' | 'write' | 'edit' | 'find' | 'exec';

export interface SshToolShimRequest {
  readonly jsonrpc: '2.0';
  readonly id: string;
  readonly method: SshShimToolName;
  readonly params: Record<string, unknown>;
}

export interface SshToolShimResponse {
  readonly jsonrpc: '2.0';
  readonly id: string;
  readonly result?: { readonly output: string; readonly exitCode?: number | undefined } | undefined;
  readonly error?: { readonly code: number; readonly message: string } | undefined;
}

export interface SshRemoteAuthorizationDecision {
  readonly allowed: boolean;
  readonly reason?: string | undefined;
}

export interface SshRemoteToolClientOptions {
  readonly target: {
    readonly host: string;
    readonly user?: string | undefined;
    readonly port?: number | undefined;
    readonly remoteCwd?: string | undefined;
  };
  /** Local gate authorizer called BEFORE every remote frame leaves this machine. */
  readonly authorize: (
    tool: SshShimToolName,
    params: Record<string, unknown>,
  ) => SshRemoteAuthorizationDecision | Promise<SshRemoteAuthorizationDecision>;
  /** Transport hook sending a single framed JSON-RPC request over SSH stdio. */
  readonly sendFrame: (frame: string, signal?: AbortSignal) => Promise<string>;
}

/**
 * Parse `~/.ssh/config` `Host` blocks (skipping wildcard patterns) into concrete
 * SSH targets suitable for node auto-discovery.
 */
export function parseSshConfigHosts(configText: string): SshConfigHostEntry[] {
  const entries: SshConfigHostEntry[] = [];
  let current: {
    aliases: string[];
    hostName?: string;
    user?: string;
    port?: number;
    identityFile?: string;
  } | null = null;

  const flush = (): void => {
    if (!current) return;
    for (const alias of current.aliases) {
      if (!alias || alias.includes('*') || alias.includes('?') || alias.startsWith('!')) continue;
      entries.push({
        alias,
        hostName: current.hostName ?? alias,
        ...(current.user ? { user: current.user } : {}),
        ...(current.port ? { port: current.port } : {}),
        ...(current.identityFile ? { identityFile: current.identityFile } : {}),
      });
    }
    current = null;
  };

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s+)\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim().replace(/^["']|["']$/g, '');
    if (key === 'host') {
      flush();
      current = { aliases: val.split(/\s+/).filter(Boolean) };
    } else if (current) {
      if (key === 'hostname') current.hostName = val;
      else if (key === 'user') current.user = val;
      else if (key === 'port') {
        const parsed = Number(val);
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) current.port = parsed;
      } else if (key === 'identityfile') current.identityFile = val;
    }
  }
  flush();
  return entries;
}

/** Parse `tailscale status --json` output into normalized Tailscale peers. */
export function parseTailscaleStatusJson(rawJson: string): TailscalePeerEntry[] {
  try {
    const parsed = JSON.parse(rawJson) as { Peer?: Record<string, Record<string, unknown>> };
    if (!parsed || typeof parsed !== 'object' || !parsed.Peer || typeof parsed.Peer !== 'object') return [];
    const peers: TailscalePeerEntry[] = [];
    for (const record of Object.values(parsed.Peer)) {
      if (!record || typeof record !== 'object') continue;
      const ips = Array.isArray(record['TailscaleIPs']) ? record['TailscaleIPs'] : [];
      const firstIp = typeof ips[0] === 'string' ? ips[0] : '';
      const dnsName = typeof record['DNSName'] === 'string' ? record['DNSName'].replace(/\.$/, '') : '';
      const hostName = typeof record['HostName'] === 'string' ? record['HostName'] : dnsName || firstIp;
      if (!firstIp && !dnsName) continue;
      peers.push({
        name: hostName,
        dnsName,
        tailscaleIp: firstIp,
        ...(typeof record['OS'] === 'string' ? { os: record['OS'] } : {}),
        online: record['Online'] === true,
      });
    }
    return peers;
  } catch {
    return [];
  }
}

/**
 * Auto-discover reachable remote nodes by combining `~/.ssh/config` hosts,
 * Tailscale peers, and optional LAN cluster nodes into one deduplicated list.
 */
export function discoverRemoteNodes(options?: {
  readonly sshConfigPath?: string | undefined;
  readonly sshConfigText?: string | undefined;
  readonly tailscaleStatusJson?: string | undefined;
  readonly clusterNodes?: readonly { readonly id: string; readonly name: string; readonly address: string; readonly online: boolean }[] | undefined;
}): DiscoveredRemoteNode[] {
  const nodes: DiscoveredRemoteNode[] = [];
  const seen = new Set<string>();

  const sshText = options?.sshConfigText ?? (() => {
    const path = options?.sshConfigPath ?? join(homedir(), '.ssh', 'config');
    return existsSync(path) ? readFileSync(path, 'utf-8') : '';
  })();

  for (const host of parseSshConfigHosts(sshText)) {
    const key = `ssh:${host.alias}`;
    if (seen.has(key)) continue;
    seen.add(key);
    nodes.push({
      id: key,
      label: host.alias,
      source: 'ssh-config',
      address: host.hostName,
      ...(host.user ? { user: host.user } : {}),
      ...(host.port ? { port: host.port } : {}),
      online: true,
    });
  }

  if (options?.tailscaleStatusJson) {
    for (const peer of parseTailscaleStatusJson(options.tailscaleStatusJson)) {
      const addr = peer.dnsName || peer.tailscaleIp;
      const key = `ts:${addr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      nodes.push({
        id: key,
        label: peer.name,
        source: 'tailscale',
        address: addr,
        online: peer.online,
      });
    }
  }

  for (const node of options?.clusterNodes ?? []) {
    const key = `cluster:${node.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    nodes.push({
      id: key,
      label: node.name,
      source: 'cluster',
      address: node.address,
      online: node.online,
    });
  }

  return nodes;
}

/** Encode one JSON-RPC shim frame as a single newline-terminated JSON line. */
export function encodeShimFrame(request: SshToolShimRequest): string {
  return `${JSON.stringify(request)}\n`;
}

/** Decode one JSON-RPC shim response line. */
export function decodeShimFrame(rawLine: string): SshToolShimResponse {
  const parsed = JSON.parse(rawLine.trim()) as Record<string, unknown>;
  if (parsed['jsonrpc'] !== '2.0' || typeof parsed['id'] !== 'string') {
    throw new Error('Malformed SSH tool shim response frame.');
  }
  return parsed as unknown as SshToolShimResponse;
}

/**
 * Build a local-gate-enforced SSH remote tool client.
 * Every invocation checks `options.authorize(tool, params)` locally BEFORE any
 * JSON-RPC frame is transmitted over SSH; credentials never leave the local host.
 */
export function createSshRemoteToolClient(options: SshRemoteToolClientOptions): {
  readonly target: SshRemoteToolClientOptions['target'];
  invoke(tool: SshShimToolName, params: Record<string, unknown>, signal?: AbortSignal): Promise<{ readonly ok: boolean; readonly output?: string | undefined; readonly error?: string | undefined }>;
} {
  let seq = 0;
  return {
    target: options.target,
    async invoke(tool, params, signal) {
      signal?.throwIfAborted();
      const decision = await options.authorize(tool, params);
      if (!decision.allowed) {
        return {
          ok: false,
          error: decision.reason ?? `Remote ${tool} on ${options.target.host} was denied by the local permission gate.`,
        };
      }
      signal?.throwIfAborted();
      const id = `ssh_${++seq}`;
      const frame = encodeShimFrame({
        jsonrpc: '2.0',
        id,
        method: tool,
        params: {
          ...(options.target.remoteCwd ? { cwd: options.target.remoteCwd } : {}),
          ...params,
        },
      });
      const rawReply = await options.sendFrame(frame, signal);
      const reply = decodeShimFrame(rawReply);
      if (reply.error) {
        return { ok: false, error: reply.error.message };
      }
      return { ok: true, output: reply.result?.output ?? '' };
    },
  };
}
