import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DistributedPeerRecord } from './distributed-runtime-types.js';
import type { PeerRecord } from './host/peer-registry.js';

export type RemoteNodeDiscoverySource = 'ssh-config' | 'tailscale' | 'cluster';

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
  readonly tailscaleIps?: readonly string[] | undefined;
  readonly os?: string | undefined;
  readonly online: boolean;
}

export interface ClusterPeerEndpointHint {
  readonly address?: string | undefined;
  readonly hostname?: string | undefined;
  readonly ip?: string | undefined;
  readonly sshReachable?: boolean | undefined;
  readonly sshUser?: string | undefined;
  readonly sshPort?: number | undefined;
  readonly role?: string | undefined;
  readonly daemonUrl?: string | undefined;
}

export interface ClusterDiscoveryNodeInput {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  readonly online: boolean;
  readonly hostname?: string | undefined;
  readonly ip?: string | undefined;
  readonly sshReachable?: boolean | undefined;
  readonly sshUser?: string | undefined;
  readonly sshPort?: number | undefined;
  readonly nodeId?: string | undefined;
  readonly role?: string | undefined;
  readonly daemonUrl?: string | undefined;
  readonly groupId?: string | undefined;
  readonly groupName?: string | undefined;
  readonly lastSeenAt?: number | undefined;
}

/** Structural subset of `ClusterGroupRuntime` used for live LAN cluster peer discovery. */
export interface ClusterGroupRuntimeDiscoverySource {
  readonly groupState: {
    readonly groupId: string;
    readonly displayName: string;
    readonly members: readonly {
      readonly nodeId: string;
      readonly displayName: string;
    }[];
  } | null;
  lastHeardFrom(nodeId: string): number | null;
  surfaceHoldings?(): readonly { readonly role: string }[] | null;
  readonly listeningStartedAt?: number | null | undefined;
  readonly selfNodeId?: string | undefined;
  readonly authorityOrigin?: string | undefined;
  readonly keyMaterial?: {
    readonly node: {
      readonly nodeId: string;
    };
  } | null | undefined;
}

export type DistributedPeerDiscoverySource =
  | readonly DistributedPeerRecord[]
  | { listPeers(kind?: 'node' | 'device', limit?: number): readonly DistributedPeerRecord[] };

export type BackendPeerDiscoverySource =
  | readonly PeerRecord[]
  | { list(): { readonly backends: readonly PeerRecord[] } };

export interface DiscoveredRemoteNode {
  readonly id: string;
  readonly label: string;
  /** Primary discovery source (first contributing source). */
  readonly source: RemoteNodeDiscoverySource;
  /** All discovery sources that resolved to this host. */
  readonly sources: readonly RemoteNodeDiscoverySource[];
  readonly address: string;
  readonly sshAlias?: string | undefined;
  readonly hostName?: string | undefined;
  readonly tailscaleIp?: string | undefined;
  readonly tailscaleDnsName?: string | undefined;
  readonly os?: string | undefined;
  readonly user?: string | undefined;
  readonly port?: number | undefined;
  readonly identityFile?: string | undefined;
  readonly online: boolean;
  readonly nodeId?: string | undefined;
  readonly role?: string | undefined;
  readonly daemonUrl?: string | undefined;
  readonly sshReachable?: boolean | undefined;
  readonly groupId?: string | undefined;
  readonly groupName?: string | undefined;
  readonly lastSeenAt?: number | undefined;
}

export interface DiscoverRemoteNodesOptions {
  readonly sshConfigPath?: string | undefined;
  readonly sshConfigText?: string | undefined;
  readonly tailscaleStatusJson?: string | undefined;
  readonly clusterNodes?: readonly ClusterDiscoveryNodeInput[] | undefined;
  readonly clusterRuntime?: ClusterGroupRuntimeDiscoverySource | undefined;
  readonly clusterPeerEndpoints?:
    | ReadonlyMap<string, ClusterPeerEndpointHint>
    | Readonly<Record<string, ClusterPeerEndpointHint>>
    | undefined;
  readonly clusterSilenceMs?: number | undefined;
  readonly now?: number | undefined;
  readonly distributedPeers?: DistributedPeerDiscoverySource | undefined;
  readonly backendPeers?: BackendPeerDiscoverySource | undefined;
}

const DEFAULT_CLUSTER_SILENCE_MS = 90_000;

/**
 * Parse `~/.ssh/config` `Host` blocks (skipping wildcard patterns) into concrete
 * SSH targets suitable for node auto-discovery.
 */
export function parseSshConfigHosts(configText: string): SshConfigHostEntry[] {
  const byAlias = new Map<
    string,
    {
      alias: string;
      hostName?: string;
      user?: string;
      port?: number;
      identityFile?: string;
    }
  >();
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
      const aliasKey = alias.toLowerCase();
      let entry = byAlias.get(aliasKey);
      if (!entry) {
        entry = { alias };
        byAlias.set(aliasKey, entry);
      }
      // OpenSSH ssh_config first-match-wins semantics: never overwrite an already-set directive.
      if (entry.hostName === undefined && current.hostName !== undefined) entry.hostName = current.hostName;
      if (entry.user === undefined && current.user !== undefined) entry.user = current.user;
      if (entry.port === undefined && current.port !== undefined) entry.port = current.port;
      if (entry.identityFile === undefined && current.identityFile !== undefined) entry.identityFile = current.identityFile;
    }
    current = null;
  };

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (/^match(?:\s|=|$)/i.test(line)) {
      // Reset active Host targets so Match block directives never leak onto the preceding Host block.
      flush();
      continue;
    }
    const match = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s+)\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim().replace(/^["']|["']$/g, '');
    if (key === 'host') {
      flush();
      current = { aliases: val.split(/\s+/).filter(Boolean) };
    } else if (current) {
      if (key === 'hostname' && current.hostName === undefined) current.hostName = val;
      else if (key === 'user' && current.user === undefined) current.user = val;
      else if (key === 'port' && current.port === undefined) {
        const parsed = Number(val);
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) current.port = parsed;
      } else if (key === 'identityfile' && current.identityFile === undefined) current.identityFile = val;
    }
  }
  flush();
  return [...byAlias.values()].map((entry): SshConfigHostEntry => ({
    alias: entry.alias,
    hostName: entry.hostName ?? entry.alias,
    ...(entry.user !== undefined ? { user: entry.user } : {}),
    ...(entry.port !== undefined ? { port: entry.port } : {}),
    ...(entry.identityFile !== undefined ? { identityFile: entry.identityFile } : {}),
  }));
}

/** Parse `tailscale status --json` output into normalized Tailscale peers. */
export function parseTailscaleStatusJson(rawJson: string): TailscalePeerEntry[] {
  try {
    const parsed = JSON.parse(rawJson) as { Peer?: Record<string, Record<string, unknown>> };
    if (!parsed || typeof parsed !== 'object' || !parsed.Peer || typeof parsed.Peer !== 'object') return [];
    const peers: TailscalePeerEntry[] = [];
    for (const record of Object.values(parsed.Peer)) {
      if (!record || typeof record !== 'object') continue;
      const ips = Array.isArray(record['TailscaleIPs'])
        ? record['TailscaleIPs'].filter((ip): ip is string => typeof ip === 'string' && ip.trim().length > 0)
        : [];
      const firstIp = ips[0] ?? '';
      const dnsName = typeof record['DNSName'] === 'string' ? record['DNSName'].replace(/\.$/, '') : '';
      const hostName = typeof record['HostName'] === 'string' ? record['HostName'] : dnsName || firstIp;
      if (!firstIp && !dnsName) continue;
      peers.push({
        name: hostName,
        dnsName,
        tailscaleIp: firstIp,
        ...(ips.length > 0 ? { tailscaleIps: ips } : {}),
        ...(typeof record['OS'] === 'string' ? { os: record['OS'] } : {}),
        online: record['Online'] === true,
      });
    }
    return peers;
  } catch {
    return [];
  }
}

function normalizeHostToken(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let value = raw.trim();
  if (!value) return undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    try {
      const parsed = new URL(value);
      value = parsed.hostname;
    } catch {
      return undefined;
    }
  } else {
    const slashIdx = value.indexOf('/');
    if (slashIdx !== -1) value = value.slice(0, slashIdx);
    const atIdx = value.lastIndexOf('@');
    if (atIdx !== -1) value = value.slice(atIdx + 1);
    if (value.startsWith('[')) {
      const closeIdx = value.indexOf(']');
      if (closeIdx !== -1) value = value.slice(1, closeIdx);
    } else {
      const colonCount = value.split(':').length - 1;
      if (colonCount === 1) {
        value = value.slice(0, value.indexOf(':'));
      }
    }
  }
  value = value.trim().replace(/\.$/, '').toLowerCase();
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (isIP(mapped) === 4) value = mapped;
  }
  return value || undefined;
}

function shortHostLabel(host: string | undefined): string | undefined {
  const normalized = normalizeHostToken(host);
  if (!normalized) return undefined;
  if (isIP(normalized) !== 0) return undefined;
  const dotIdx = normalized.indexOf('.');
  const label = dotIdx === -1 ? normalized : normalized.slice(0, dotIdx);
  return label.length >= 2 ? label : undefined;
}

function lookupEndpointHint(
  hints:
    | ReadonlyMap<string, ClusterPeerEndpointHint>
    | Readonly<Record<string, ClusterPeerEndpointHint>>
    | undefined,
  nodeId: string,
): ClusterPeerEndpointHint | undefined {
  if (!hints) return undefined;
  if (hints instanceof Map) return hints.get(nodeId);
  return Object.hasOwn(hints, nodeId) ? (hints as Readonly<Record<string, ClusterPeerEndpointHint>>)[nodeId] : undefined;
}

function readOptionalMetaString(meta: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function readOptionalMetaBoolean(meta: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === 'boolean') return val;
  }
  return undefined;
}

function readOptionalMetaPort(meta: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = meta[key];
    if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 65535) return val;
  }
  return undefined;
}

/**
 * Extract discoverable cluster peer entries from a live {@link ClusterGroupRuntime}.
 */
export function extractClusterRuntimeNodes(
  runtime: ClusterGroupRuntimeDiscoverySource,
  options?: {
    readonly peerEndpoints?:
      | ReadonlyMap<string, ClusterPeerEndpointHint>
      | Readonly<Record<string, ClusterPeerEndpointHint>>
      | undefined;
    readonly silenceMs?: number | undefined;
    readonly now?: number | undefined;
    readonly includeSelf?: boolean | undefined;
  },
): ClusterDiscoveryNodeInput[] {
  const state = runtime.groupState;
  if (!state) return [];
  const now = options?.now ?? Date.now();
  const silenceMs = options?.silenceMs ?? DEFAULT_CLUSTER_SILENCE_MS;
  const holdings = runtime.surfaceHoldings?.() ?? null;
  const selfRole = holdings && holdings.some((h) => h.role === 'master')
    ? 'master'
    : holdings && holdings.length > 0
      ? holdings[0]!.role
      : undefined;

  const selfNodeId = runtime.selfNodeId ?? runtime.keyMaterial?.node.nodeId ?? runtime.authorityOrigin;
  const out: ClusterDiscoveryNodeInput[] = [];
  for (const member of state.members) {
    const isSelf = selfNodeId !== undefined && member.nodeId === selfNodeId;
    if (isSelf && !options?.includeSelf) continue;
    const hint = lookupEndpointHint(options?.peerEndpoints, member.nodeId);
    const lastHeard = runtime.lastHeardFrom(member.nodeId);
    const online = isSelf
      ? true
      : lastHeard !== null && (now - lastHeard) <= silenceMs;
    const address = hint?.address ?? hint?.ip ?? hint?.hostname ?? member.displayName;
    const role = hint?.role ?? (isSelf ? selfRole : 'member');
    out.push({
      id: member.nodeId,
      nodeId: member.nodeId,
      name: member.displayName,
      address,
      online,
      ...(hint?.hostname ? { hostname: hint.hostname } : {}),
      ...(hint?.ip ? { ip: hint.ip } : {}),
      ...(hint?.sshReachable !== undefined ? { sshReachable: hint.sshReachable } : {}),
      ...(hint?.sshUser ? { sshUser: hint.sshUser } : {}),
      ...(hint?.sshPort !== undefined ? { sshPort: hint.sshPort } : {}),
      ...(role ? { role } : {}),
      ...(hint?.daemonUrl ? { daemonUrl: hint.daemonUrl } : {}),
      groupId: state.groupId,
      groupName: state.displayName,
      ...(lastHeard !== null ? { lastSeenAt: lastHeard } : {}),
    });
  }
  return out;
}

/**
 * Extract discoverable remote nodes from the daemon's distributed peer registry.
 */
export function extractDistributedPeerNodes(source: DistributedPeerDiscoverySource): ClusterDiscoveryNodeInput[] {
  const peers = 'listPeers' in source ? source.listPeers() : source;
  const out: ClusterDiscoveryNodeInput[] = [];
  for (const peer of peers) {
    if (peer.status === 'revoked') continue;
    const meta = peer.metadata ?? {};
    const daemonUrl = readOptionalMetaString(meta, ['daemonUrl', 'daemon_url', 'url', 'endpoint']);
    const hostname = readOptionalMetaString(meta, ['hostname', 'hostName', 'dnsName', 'dns_name']);
    const rawIp = readOptionalMetaString(meta, ['ip', 'tailscaleIp', 'tailscale_ip']) ?? peer.lastRemoteAddress;
    const normalizedIp = normalizeHostToken(rawIp);
    const ip = normalizedIp && isIP(normalizedIp) !== 0 ? normalizedIp : undefined;
    const address = hostname ?? ip ?? normalizeHostToken(daemonUrl) ?? peer.label;
    const nodeId = readOptionalMetaString(meta, ['nodeId', 'node_id']) ?? peer.requestedId ?? peer.id;
    const role = readOptionalMetaString(meta, ['role', 'clusterRole']) ?? peer.kind;
    const sshReachable =
      readOptionalMetaBoolean(meta, ['sshReachable', 'ssh_reachable'])
      ?? (peer.capabilities.includes('ssh') ? true : undefined);
    const sshUser = readOptionalMetaString(meta, ['sshUser', 'ssh_user', 'user']);
    const sshPort = readOptionalMetaPort(meta, ['sshPort', 'ssh_port', 'port']);
    const groupId = readOptionalMetaString(meta, ['groupId', 'group_id']);
    const groupName = readOptionalMetaString(meta, ['groupName', 'group_name']);
    const online = peer.status === 'connected' || peer.status === 'idle';
    out.push({
      id: peer.id,
      nodeId,
      name: peer.label,
      address,
      online,
      ...(hostname ? { hostname } : {}),
      ...(ip ? { ip } : {}),
      ...(sshReachable !== undefined ? { sshReachable } : {}),
      ...(sshUser ? { sshUser } : {}),
      ...(sshPort !== undefined ? { sshPort } : {}),
      ...(role ? { role } : {}),
      ...(daemonUrl ? { daemonUrl } : {}),
      ...(groupId ? { groupId } : {}),
      ...(groupName ? { groupName } : {}),
      ...(peer.lastSeenAt !== undefined ? { lastSeenAt: peer.lastSeenAt } : {}),
    });
  }
  return out;
}

/**
 * Extract SSH-reachable remote nodes from the daemon's registered backend peer registry.
 */
export function extractBackendPeerNodes(source: BackendPeerDiscoverySource): ClusterDiscoveryNodeInput[] {
  const records = 'list' in source ? source.list().backends : source;
  const out: ClusterDiscoveryNodeInput[] = [];
  for (const record of records) {
    if (record.backendConfig.kind !== 'ssh') continue;
    const cfg = record.backendConfig;
    const normHost = normalizeHostToken(cfg.sshHost);
    const ip = normHost && isIP(normHost) !== 0 ? normHost : undefined;
    out.push({
      id: record.peerId,
      nodeId: record.peerId,
      name: record.displayName || record.peerId,
      address: cfg.sshHost,
      online: true,
      ...(!ip ? { hostname: cfg.sshHost } : {}),
      ...(ip ? { ip } : {}),
      sshReachable: true,
      sshUser: cfg.sshUser,
      ...(cfg.sshPort !== undefined ? { sshPort: cfg.sshPort } : {}),
      role: 'ssh-backend',
    });
  }
  return out;
}

interface MutableDiscoveredNode {
  id: string;
  label: string;
  source: RemoteNodeDiscoverySource;
  sources: RemoteNodeDiscoverySource[];
  address: string;
  sshAlias?: string | undefined;
  hostName?: string | undefined;
  tailscaleIp?: string | undefined;
  tailscaleDnsName?: string | undefined;
  os?: string | undefined;
  user?: string | undefined;
  port?: number | undefined;
  identityFile?: string | undefined;
  nodeId?: string | undefined;
  role?: string | undefined;
  daemonUrl?: string | undefined;
  sshReachable?: boolean | undefined;
  groupId?: string | undefined;
  groupName?: string | undefined;
  lastSeenAt?: number | undefined;
  readonly ips: Set<string>;
  readonly fqdns: Set<string>;
  readonly shortNames: Set<string>;
  readonly nodeIds: Set<string>;
  readonly liveOnlineStates: boolean[];
}

interface CandidateMatchKeys {
  readonly source: RemoteNodeDiscoverySource;
  readonly nodeId?: string | undefined;
  readonly ips: ReadonlySet<string>;
  readonly fqdns: ReadonlySet<string>;
  readonly shortNames: ReadonlySet<string>;
}

function addHostTokens(
  rawValues: readonly (string | undefined)[],
  ips: Set<string>,
  fqdns: Set<string>,
  shortNames: Set<string>,
): void {
  for (const raw of rawValues) {
    const token = normalizeHostToken(raw);
    if (!token) continue;
    if (isIP(token) !== 0) {
      ips.add(token);
      continue;
    }
    if (token.includes('.')) {
      fqdns.add(token);
    }
    const short = shortHostLabel(token);
    if (short) shortNames.add(short);
  }
}

function hasSetOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

function nodeIdsConflict(existing: MutableDiscoveredNode, candidateNodeId: string | undefined): boolean {
  if (!candidateNodeId || existing.nodeIds.size === 0) return false;
  return !existing.nodeIds.has(candidateNodeId);
}

function findMatchingNode(
  nodes: readonly MutableDiscoveredNode[],
  keys: CandidateMatchKeys,
): MutableDiscoveredNode | undefined {
  if (keys.nodeId) {
    const byNodeId = nodes.find((node) => node.nodeIds.has(keys.nodeId!));
    if (byNodeId) return byNodeId;
  }
  if (keys.ips.size > 0) {
    const byIp = nodes.find((node) => !nodeIdsConflict(node, keys.nodeId) && hasSetOverlap(node.ips, keys.ips));
    if (byIp) return byIp;
  }
  if (keys.fqdns.size > 0) {
    const byFqdn = nodes.find((node) => !nodeIdsConflict(node, keys.nodeId) && hasSetOverlap(node.fqdns, keys.fqdns));
    if (byFqdn) return byFqdn;
  }
  if (keys.shortNames.size > 0) {
    const byShort = nodes.find((node) => {
      if (nodeIdsConflict(node, keys.nodeId)) return false;
      if (!hasSetOverlap(node.shortNames, keys.shortNames)) return false;
      // Do not merge distinct nodes whose FQDNs both carry domains and conflict.
      if (
        node.fqdns.size > 0
        && keys.fqdns.size > 0
        && !hasSetOverlap(node.fqdns, keys.fqdns)
      ) {
        return false;
      }
      // Avoid merging two distinct entries from the same source that advertise different concrete IPs.
      if (
        node.sources.includes(keys.source)
        && node.ips.size > 0
        && keys.ips.size > 0
        && !hasSetOverlap(node.ips, keys.ips)
      ) {
        return false;
      }
      return true;
    });
    if (byShort) return byShort;
  }
  return undefined;
}

function addSource(node: MutableDiscoveredNode, source: RemoteNodeDiscoverySource): void {
  if (!node.sources.includes(source)) {
    node.sources.push(source);
  }
}

function isRoutableAddress(value: string): boolean {
  const token = normalizeHostToken(value);
  if (!token) return false;
  return isIP(token) !== 0 || token.includes('.');
}

function mergeMatchKeys(target: MutableDiscoveredNode, keys: CandidateMatchKeys): void {
  if (keys.nodeId) target.nodeIds.add(keys.nodeId);
  for (const ip of keys.ips) target.ips.add(ip);
  for (const fqdn of keys.fqdns) target.fqdns.add(fqdn);
  for (const short of keys.shortNames) target.shortNames.add(short);
}

/**
 * Auto-discover reachable remote nodes by combining `~/.ssh/config` hosts,
 * Tailscale peers, and live LAN/Daemon cluster peers into one deduplicated list.
 */
export function discoverRemoteNodes(options?: DiscoverRemoteNodesOptions): DiscoveredRemoteNode[] {
  const accumulated: MutableDiscoveredNode[] = [];
  const seenSshAliases = new Set<string>();

  const sshText = options?.sshConfigText ?? (() => {
    const path = options?.sshConfigPath ?? join(homedir(), '.ssh', 'config');
    return existsSync(path) ? readFileSync(path, 'utf-8') : '';
  })();

  for (const host of parseSshConfigHosts(sshText)) {
    const aliasKey = host.alias.toLowerCase();
    if (seenSshAliases.has(aliasKey)) continue;
    seenSshAliases.add(aliasKey);

    const ips = new Set<string>();
    const fqdns = new Set<string>();
    const shortNames = new Set<string>();
    addHostTokens([host.alias, host.hostName], ips, fqdns, shortNames);

    accumulated.push({
      id: `ssh:${host.alias}`,
      label: host.alias,
      source: 'ssh-config',
      sources: ['ssh-config'],
      address: host.hostName,
      sshAlias: host.alias,
      hostName: host.hostName,
      ...(host.user ? { user: host.user } : {}),
      ...(host.port !== undefined ? { port: host.port } : {}),
      ...(host.identityFile ? { identityFile: host.identityFile } : {}),
      sshReachable: true,
      ips,
      fqdns,
      shortNames,
      nodeIds: new Set<string>(),
      liveOnlineStates: [],
    });
  }

  if (options?.tailscaleStatusJson) {
    for (const peer of parseTailscaleStatusJson(options.tailscaleStatusJson)) {
      const addr = peer.dnsName || peer.tailscaleIp;
      const ips = new Set<string>();
      const fqdns = new Set<string>();
      const shortNames = new Set<string>();
      addHostTokens([peer.name, peer.dnsName, peer.tailscaleIp, ...(peer.tailscaleIps ?? [])], ips, fqdns, shortNames);

      const keys: CandidateMatchKeys = { source: 'tailscale', ips, fqdns, shortNames };
      const existing = findMatchingNode(accumulated, keys);
      if (existing) {
        addSource(existing, 'tailscale');
        mergeMatchKeys(existing, keys);
        existing.liveOnlineStates.push(peer.online);
        if (!existing.tailscaleIp && peer.tailscaleIp) existing.tailscaleIp = peer.tailscaleIp;
        if (!existing.tailscaleDnsName && peer.dnsName) existing.tailscaleDnsName = peer.dnsName;
        if (!existing.os && peer.os) existing.os = peer.os;
        if (!existing.hostName && peer.dnsName) existing.hostName = peer.dnsName;
        if (!isRoutableAddress(existing.address) && addr) existing.address = addr;
      } else {
        accumulated.push({
          id: `ts:${addr}`,
          label: peer.name,
          source: 'tailscale',
          sources: ['tailscale'],
          address: addr,
          ...(peer.dnsName ? { hostName: peer.dnsName, tailscaleDnsName: peer.dnsName } : {}),
          ...(peer.tailscaleIp ? { tailscaleIp: peer.tailscaleIp } : {}),
          ...(peer.os ? { os: peer.os } : {}),
          ips,
          fqdns,
          shortNames,
          nodeIds: new Set<string>(),
          liveOnlineStates: [peer.online],
        });
      }
    }
  }

  const clusterInputs: ClusterDiscoveryNodeInput[] = [
    ...(options?.clusterNodes ?? []),
    ...(options?.clusterRuntime
      ? extractClusterRuntimeNodes(options.clusterRuntime, {
          ...(options.clusterPeerEndpoints !== undefined ? { peerEndpoints: options.clusterPeerEndpoints } : {}),
          ...(options.clusterSilenceMs !== undefined ? { silenceMs: options.clusterSilenceMs } : {}),
          ...(options.now !== undefined ? { now: options.now } : {}),
        })
      : []),
    ...(options?.distributedPeers ? extractDistributedPeerNodes(options.distributedPeers) : []),
    ...(options?.backendPeers ? extractBackendPeerNodes(options.backendPeers) : []),
  ];

  for (const node of clusterInputs) {
    const ips = new Set<string>();
    const fqdns = new Set<string>();
    const shortNames = new Set<string>();
    addHostTokens([node.name, node.address, node.hostname, node.ip, node.daemonUrl], ips, fqdns, shortNames);
    const nodeId = node.nodeId ?? node.id;

    const keys: CandidateMatchKeys = {
      source: 'cluster',
      ...(nodeId ? { nodeId } : {}),
      ips,
      fqdns,
      shortNames,
    };
    const existing = findMatchingNode(accumulated, keys);
    if (existing) {
      addSource(existing, 'cluster');
      mergeMatchKeys(existing, keys);
      existing.liveOnlineStates.push(node.online);
      if (!existing.nodeId && nodeId) existing.nodeId = nodeId;
      if (!existing.role && node.role) existing.role = node.role;
      if (!existing.daemonUrl && node.daemonUrl) existing.daemonUrl = node.daemonUrl;
      if (!existing.hostName && node.hostname) existing.hostName = node.hostname;
      if (!existing.user && node.sshUser) existing.user = node.sshUser;
      if (existing.port === undefined && node.sshPort !== undefined) existing.port = node.sshPort;
      if (!existing.groupId && node.groupId) existing.groupId = node.groupId;
      if (!existing.groupName && node.groupName) existing.groupName = node.groupName;
      if (node.lastSeenAt !== undefined && (existing.lastSeenAt === undefined || node.lastSeenAt > existing.lastSeenAt)) {
        existing.lastSeenAt = node.lastSeenAt;
      }
      if (node.sshReachable === true) {
        existing.sshReachable = true;
      } else if (existing.sshReachable === undefined && node.sshReachable !== undefined) {
        existing.sshReachable = node.sshReachable;
      }
      const preferredAddr = node.ip ?? node.hostname ?? node.address;
      if (!isRoutableAddress(existing.address) && preferredAddr && isRoutableAddress(preferredAddr)) {
        existing.address = preferredAddr;
      }
    } else {
      const nodeIds = new Set<string>();
      if (nodeId) nodeIds.add(nodeId);
      const bestAddress = node.address || node.hostname || node.ip || node.name;
      accumulated.push({
        id: `cluster:${node.id}`,
        label: node.name,
        source: 'cluster',
        sources: ['cluster'],
        address: bestAddress,
        ...(node.hostname ? { hostName: node.hostname } : {}),
        ...(node.sshUser ? { user: node.sshUser } : {}),
        ...(node.sshPort !== undefined ? { port: node.sshPort } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(node.role ? { role: node.role } : {}),
        ...(node.daemonUrl ? { daemonUrl: node.daemonUrl } : {}),
        ...(node.sshReachable !== undefined ? { sshReachable: node.sshReachable } : {}),
        ...(node.groupId ? { groupId: node.groupId } : {}),
        ...(node.groupName ? { groupName: node.groupName } : {}),
        ...(node.lastSeenAt !== undefined ? { lastSeenAt: node.lastSeenAt } : {}),
        ips,
        fqdns,
        shortNames,
        nodeIds,
        liveOnlineStates: [node.online],
      });
    }
  }

  return accumulated.map((entry): DiscoveredRemoteNode => {
    const online = entry.liveOnlineStates.length > 0
      ? entry.liveOnlineStates.some(Boolean)
      : true;
    return {
      id: entry.id,
      label: entry.label,
      source: entry.source,
      sources: entry.sources,
      address: entry.address,
      ...(entry.sshAlias !== undefined ? { sshAlias: entry.sshAlias } : {}),
      ...(entry.hostName !== undefined ? { hostName: entry.hostName } : {}),
      ...(entry.tailscaleIp !== undefined ? { tailscaleIp: entry.tailscaleIp } : {}),
      ...(entry.tailscaleDnsName !== undefined ? { tailscaleDnsName: entry.tailscaleDnsName } : {}),
      ...(entry.os !== undefined ? { os: entry.os } : {}),
      ...(entry.user !== undefined ? { user: entry.user } : {}),
      ...(entry.port !== undefined ? { port: entry.port } : {}),
      ...(entry.identityFile !== undefined ? { identityFile: entry.identityFile } : {}),
      online,
      ...(entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {}),
      ...(entry.role !== undefined ? { role: entry.role } : {}),
      ...(entry.daemonUrl !== undefined ? { daemonUrl: entry.daemonUrl } : {}),
      ...(entry.sshReachable !== undefined ? { sshReachable: entry.sshReachable } : {}),
      ...(entry.groupId !== undefined ? { groupId: entry.groupId } : {}),
      ...(entry.groupName !== undefined ? { groupName: entry.groupName } : {}),
      ...(entry.lastSeenAt !== undefined ? { lastSeenAt: entry.lastSeenAt } : {}),
    };
  });
}

/** Structural subset of `DaemonVerbCaller` used for non-blocking peer & cluster discovery. */
export interface DaemonPeerDiscoveryCaller {
  probe(): { readonly available: boolean };
  invoke<T = unknown>(methodId: string, input?: unknown): Promise<T>;
}

/** Peer and cluster discovery inputs collected best-effort from a reachable daemon. */
export interface CollectedDaemonDiscoverySources {
  readonly distributedPeers?: readonly DistributedPeerRecord[] | undefined;
  readonly backendPeers?: readonly PeerRecord[] | undefined;
  readonly clusterNodes?: readonly ClusterDiscoveryNodeInput[] | undefined;
}

const DEFAULT_DAEMON_DISCOVERY_TIMEOUT_MS = 1_500;

interface ClusterNodesCapabilityMember {
  readonly nodeId?: unknown;
  readonly displayName?: unknown;
  readonly isThisMachine?: unknown;
  readonly heardSinceStart?: unknown;
  readonly lastSeenAt?: unknown;
}

interface ClusterNodesCapabilityResponse {
  readonly data?: {
    readonly groupId?: unknown;
    readonly groupName?: unknown;
    readonly members?: readonly ClusterNodesCapabilityMember[];
  } | undefined;
}

/**
 * Best-effort, bounded non-blocking probe of the local/connected daemon's peer
 * registries (`remote.peers.list`, `remote.backends.list`) and LAN cluster
 * membership (`cluster.nodes`). Always resolves cleanly to `{}` when no daemon
 * is running, unreachable, or unauthenticated so offline SSH/Tailscale
 * discovery never hangs or fails.
 */
export async function collectDaemonRemoteDiscoverySources(
  caller: DaemonPeerDiscoveryCaller | null | undefined,
  options?: { readonly timeoutMs?: number | undefined },
): Promise<CollectedDaemonDiscoverySources> {
  if (!caller) return {};
  try {
    if (!caller.probe().available) return {};
  } catch {
    return {};
  }

  const timeoutMs = Math.max(100, options?.timeoutMs ?? DEFAULT_DAEMON_DISCOVERY_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });

  try {
    const settled = await Promise.race([
      Promise.allSettled([
        caller.invoke<{ readonly peers?: readonly DistributedPeerRecord[] }>('remote.peers.list', {}),
        caller.invoke<{ readonly backends?: readonly PeerRecord[] }>('remote.backends.list', {}),
        caller.invoke<ClusterNodesCapabilityResponse>('capabilities.run', { id: 'cluster.nodes', inputs: {} }),
      ]),
      timeoutPromise,
    ]);
    if (!settled) return {};

    const [peersResult, backendsResult, clusterResult] = settled;
    const distributedPeers =
      peersResult.status === 'fulfilled' && Array.isArray(peersResult.value?.peers)
        ? peersResult.value.peers
        : undefined;
    const backendPeers =
      backendsResult.status === 'fulfilled' && Array.isArray(backendsResult.value?.backends)
        ? backendsResult.value.backends
        : undefined;

    let clusterNodes: ClusterDiscoveryNodeInput[] | undefined;
    if (clusterResult.status === 'fulfilled' && Array.isArray(clusterResult.value?.data?.members)) {
      const groupId = typeof clusterResult.value.data.groupId === 'string' && clusterResult.value.data.groupId.trim().length > 0
        ? clusterResult.value.data.groupId.trim()
        : undefined;
      const groupName = typeof clusterResult.value.data.groupName === 'string' && clusterResult.value.data.groupName.trim().length > 0
        ? clusterResult.value.data.groupName.trim()
        : undefined;
      const extracted: ClusterDiscoveryNodeInput[] = [];
      for (const member of clusterResult.value.data.members) {
        if (!member || member.isThisMachine === true) continue;
        const nodeId = typeof member.nodeId === 'string' ? member.nodeId.trim() : '';
        const displayName = typeof member.displayName === 'string' ? member.displayName.trim() : '';
        if (!nodeId || !displayName) continue;
        extracted.push({
          id: nodeId,
          nodeId,
          name: displayName,
          address: displayName,
          online: member.heardSinceStart === true,
          role: 'member',
          ...(groupId ? { groupId } : {}),
          ...(groupName ? { groupName } : {}),
          ...(typeof member.lastSeenAt === 'number' && Number.isFinite(member.lastSeenAt) ? { lastSeenAt: member.lastSeenAt } : {}),
        });
      }
      if (extracted.length > 0) clusterNodes = extracted;
    }

    return {
      ...(distributedPeers && distributedPeers.length > 0 ? { distributedPeers } : {}),
      ...(backendPeers && backendPeers.length > 0 ? { backendPeers } : {}),
      ...(clusterNodes && clusterNodes.length > 0 ? { clusterNodes } : {}),
    };
  } catch {
    return {};
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
