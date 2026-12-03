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

export interface SshRemoteTarget {
  readonly host: string;
  readonly user?: string | undefined;
  readonly port?: number | undefined;
  readonly remoteCwd?: string | undefined;
}

export interface SshRemoteToolClientOptions {
  readonly target: SshRemoteTarget;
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

/**
 * Parse a CLI `--ssh` target string into structured SSH connection parameters.
 * Accepts `host`, `user@host`, `user@host:/remote/dir`, `user@host:2222:/remote/dir`,
 * or `ssh://user@host:2222/remote/dir`.
 */
export function parseSshTarget(raw: string): SshRemoteTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('SSH target must not be empty. Expected [user@]host[:port][:/remote/dir].');
  }
  if (trimmed.startsWith('ssh://')) {
    const parsed = new URL(trimmed);
    const host = parsed.hostname;
    if (!host) throw new Error(`Invalid SSH URL "${raw}": missing host.`);
    const port = parsed.port ? Number(parsed.port) : undefined;
    const remoteCwd = parsed.pathname && parsed.pathname !== '/' ? decodeURIComponent(parsed.pathname) : undefined;
    return {
      host,
      ...(parsed.username ? { user: decodeURIComponent(parsed.username) } : {}),
      ...(port && Number.isInteger(port) && port > 0 && port <= 65535 ? { port } : {}),
      ...(remoteCwd ? { remoteCwd } : {}),
    };
  }
  let rest = trimmed;
  let user: string | undefined;
  const atIdx = rest.indexOf('@');
  if (atIdx > 0) {
    user = rest.slice(0, atIdx);
    rest = rest.slice(atIdx + 1);
  }
  const parts = rest.split(':');
  const host = parts[0]?.trim() ?? '';
  if (!host) throw new Error(`Invalid SSH target "${raw}": missing host.`);
  let port: number | undefined;
  let remoteCwd: string | undefined;
  if (parts.length === 2) {
    const second = parts[1]!;
    if (/^\d+$/.test(second)) {
      const p = Number(second);
      if (p > 0 && p <= 65535) port = p;
    } else if (second) {
      remoteCwd = second;
    }
  } else if (parts.length >= 3) {
    const maybePort = Number(parts[1]);
    if (Number.isInteger(maybePort) && maybePort > 0 && maybePort <= 65535) {
      port = maybePort;
      remoteCwd = parts.slice(2).join(':') || undefined;
    } else {
      remoteCwd = parts.slice(1).join(':') || undefined;
    }
  }
  return {
    host,
    ...(user ? { user } : {}),
    ...(port ? { port } : {}),
    ...(remoteCwd ? { remoteCwd } : {}),
  };
}

/**
 * Self-bootstrapping zero-install Python3 JSON-RPC 2.0 tool shim executed over
 * SSH stdio. Supports `read`, `write`, `edit`, `find`, and `exec` without
 * requiring GoodVibes to be installed on the remote host.
 */
const REMOTE_SHIM_PYTHON = [
  'import json,os,subprocess,sys,glob',
  'for raw in sys.stdin:',
  ' raw=raw.strip()',
  ' if not raw: continue',
  ' req_id=""',
  ' try:',
  '  req=json.loads(raw); req_id=str(req.get("id","")); m=req.get("method",""); p=req.get("params") or {}',
  '  cwd=p.get("cwd") or os.getcwd()',
  '  def rp(x): return x if os.path.isabs(x) else os.path.join(cwd,x)',
  '  if m=="read":',
  '   path=rp(str(p.get("path") or p.get("file_path") or ""))',
  '   with open(path,"r",encoding="utf-8",errors="replace") as f: data=f.read()',
  '   out={"output":data}',
  '  elif m=="write":',
  '   path=rp(str(p.get("path") or p.get("file_path") or ""))',
  '   os.makedirs(os.path.dirname(path) or ".",exist_ok=True)',
  '   with open(path,"w",encoding="utf-8") as f: f.write(str(p.get("content","")))',
  '   out={"output":f"Wrote {path}"}',
  '  elif m=="edit":',
  '   path=rp(str(p.get("path") or p.get("file_path") or ""))',
  '   with open(path,"r",encoding="utf-8",errors="replace") as f: data=f.read()',
  '   old=str(p.get("oldText") or p.get("old_string") or ""); new=str(p.get("newText") or p.get("new_string") or "")',
  '   if old not in data: raise ValueError("oldText not found in file")',
  '   with open(path,"w",encoding="utf-8") as f: f.write(data.replace(old,new,1))',
  '   out={"output":f"Edited {path}"}',
  '  elif m=="find":',
  '   pat=str(p.get("pattern") or p.get("glob") or "*")',
  '   matches=sorted(glob.glob(os.path.join(cwd,pat),recursive=True))[:500]',
  '   out={"output":"\\n".join(matches)}',
  '  elif m=="exec":',
  '   cmd=str(p.get("command") or "")',
  '   r=subprocess.run(cmd,shell=True,cwd=cwd,capture_output=True,text=True)',
  '   out={"output":(r.stdout or "")+(r.stderr or ""),"exitCode":r.returncode}',
  '  else: raise ValueError(f"Unsupported tool: {m}")',
  '  sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":req_id,"result":out})+"\\n"); sys.stdout.flush()',
  ' except Exception as e:',
  '  sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":req_id,"error":{"code":-32000,"message":str(e)}})+"\\n"); sys.stdout.flush()',
].join('\n');

/** Build the remote shell command string that launches the zero-install stdio tool shim. */
export function buildSshToolShimRemoteCommand(remoteCwd?: string): string {
  const b64 = Buffer.from(REMOTE_SHIM_PYTHON, 'utf-8').toString('base64');
  const cdPrefix = remoteCwd ? `cd ${JSON.stringify(remoteCwd)} && ` : '';
  return `${cdPrefix}python3 -u -c "import base64;exec(base64.b64decode('${b64}').decode())"`;
}

export interface SshStdioTransport {
  sendFrame(frame: string, signal?: AbortSignal): Promise<string>;
  close(): void;
}

/**
 * Concrete persistent SSH stdio transport that spawns `ssh -T` with the
 * zero-install remote JSON-RPC tool shim. Credentials stay strictly local.
 */
export function createSshStdioTransport(
  target: SshRemoteTarget,
  options: { readonly sshBinary?: string | undefined; readonly connectTimeoutSec?: number | undefined } = {},
): SshStdioTransport {
  const sshBinary = options.sshBinary ?? 'ssh';
  const connectTimeout = Math.max(3, options.connectTimeoutSec ?? 15);
  const destination = target.user ? `${target.user}@${target.host}` : target.host;
  const argv: string[] = [
    sshBinary,
    '-T',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${connectTimeout}`,
  ];
  if (target.port) {
    argv.push('-p', String(target.port));
  }
  argv.push(destination, buildSshToolShimRemoteCommand(target.remoteCwd));

  const proc = Bun.spawn(argv, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const pending = new Map<string, { readonly resolve: (line: string) => void; readonly reject: (err: Error) => void }>();
  let closed = false;
  let readBuffer = '';

  const failAll = (reason: string): void => {
    closed = true;
    for (const waiter of pending.values()) {
      waiter.reject(new Error(reason));
    }
    pending.clear();
  };

  void (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        readBuffer += decoder.decode(value, { stream: true });
        let nl = readBuffer.indexOf('\n');
        while (nl !== -1) {
          const line = readBuffer.slice(0, nl).trim();
          readBuffer = readBuffer.slice(nl + 1);
          if (line) {
            try {
              const parsed = JSON.parse(line) as { readonly id?: unknown };
              const id = typeof parsed.id === 'string' ? parsed.id : '';
              const waiter = pending.get(id);
              if (waiter) {
                pending.delete(id);
                waiter.resolve(line);
              }
            } catch {
              // Ignore non-JSON banner lines from SSH remote login profiles.
            }
          }
          nl = readBuffer.indexOf('\n');
        }
      }
      failAll(`SSH remote tool shim on ${destination} closed.`);
    } catch (error) {
      failAll(`SSH remote tool shim stream error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      reader.releaseLock();
    }
  })();

  return {
    sendFrame(frame: string, signal?: AbortSignal): Promise<string> {
      if (closed) {
        return Promise.reject(new Error(`SSH remote tool shim on ${destination} is closed.`));
      }
      signal?.throwIfAborted();
      const parsed = JSON.parse(frame) as { readonly id?: unknown };
      const id = typeof parsed.id === 'string' ? parsed.id : '';
      if (!id) {
        return Promise.reject(new Error('SSH tool shim frame is missing request id.'));
      }
      return new Promise<string>((resolve, reject) => {
        const onAbort = (): void => {
          pending.delete(id);
          reject(new Error(`SSH remote tool call ${id} aborted.`));
        };
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }
        pending.set(id, {
          resolve: (line) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve(line);
          },
          reject: (err) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        });
        try {
          proc.stdin.write(frame);
          void proc.stdin.flush();
        } catch (error) {
          pending.delete(id);
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    close(): void {
      if (closed) return;
      failAll('SSH remote tool shim closed by host.');
      try { proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
    },
  };
}

/**
 * Best-effort local probe of `tailscale status --json` for {@link discoverRemoteNodes}.
 * Returns undefined when the Tailscale CLI is not installed or unavailable.
 */
export function readLocalTailscaleStatusJson(): string | undefined {
  try {
    const res = Bun.spawnSync(['tailscale', 'status', '--json'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (res.exitCode !== 0) return undefined;
    const text = new TextDecoder().decode(res.stdout).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Override the core filesystem and shell tools (`read`, `write`, `edit`, `find`, `exec`)
 * on a local {@link ToolRegistry} so their execution routes through a local-gate-enforced
 * {@link createSshRemoteToolClient}. All credentials, permissions, and memory remain local.
 */
export function installSshToolOverrides(
  registry: {
    list(): readonly import('../../types/tools.js').Tool[];
    unregister(name: string): boolean;
    register(tool: import('../../types/tools.js').Tool): void;
  },
  client: ReturnType<typeof createSshRemoteToolClient>,
): readonly SshShimToolName[] {
  const toolNames: readonly SshShimToolName[] = ['read', 'write', 'edit', 'find', 'exec'];
  const existingByName = new Map(registry.list().map((tool) => [tool.definition.name, tool]));
  const installed: SshShimToolName[] = [];
  for (const name of toolNames) {
    const existing = existingByName.get(name);
    if (!existing) continue;
    registry.unregister(name);
    registry.register({
      definition: {
        ...existing.definition,
        description: `[SSH ${client.target.host}] ${existing.definition.description}`,
      },
      async execute(args, options) {
        const res = await client.invoke(name, args, options?.signal);
        if (!res.ok) {
          return {
            callId: '',
            success: false,
            error: res.error ?? `SSH ${name} failed on ${client.target.host}.`,
          };
        }
        return {
          callId: '',
          success: true,
          output: res.output ?? '',
        };
      },
    });
    installed.push(name);
  }
  return installed;
}
