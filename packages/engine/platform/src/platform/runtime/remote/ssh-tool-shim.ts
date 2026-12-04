import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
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
    signal?: AbortSignal,
  ) =>
    | boolean
    | SshRemoteAuthorizationDecision
    | Promise<boolean | SshRemoteAuthorizationDecision>;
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
      const rawDecision = await options.authorize(tool, params, signal);
      const decision: SshRemoteAuthorizationDecision =
        typeof rawDecision === 'boolean' ? { allowed: rawDecision } : rawDecision;
      if (!decision.allowed) {
        return {
          ok: false,
          error: decision.reason ?? `Remote ${tool} on ${options.target.host} was denied by the local permission gate.`,
        };
      }
      signal?.throwIfAborted();
      const id = `ssh_${++seq}`;
      const remoteCwd = options.target.remoteCwd;
      const shouldInjectCwd =
        typeof remoteCwd === 'string'
        && remoteCwd.startsWith('/')
        && (params['cwd'] === undefined || params['cwd'] === null || params['cwd'] === '');
      const frame = encodeShimFrame({
        jsonrpc: '2.0',
        id,
        method: tool,
        params: shouldInjectCwd ? { ...params, cwd: remoteCwd } : { ...params },
      });
      const rawReply = await options.sendFrame(frame, signal);
      const reply = decodeShimFrame(rawReply);
      if (reply.error) {
        return { ok: false, error: reply.error.message };
      }
      const output = reply.result?.output ?? '';
      const exitCode = reply.result?.exitCode;
      if (typeof exitCode === 'number' && exitCode !== 0) {
        return {
          ok: false,
          output,
          error: output.trim()
            ? `Remote ${tool} on ${options.target.host} exited with code ${exitCode}:\n${output}`
            : `Remote ${tool} on ${options.target.host} exited with code ${exitCode}.`,
        };
      }
      return { ok: true, output };
    },
  };
}

const CONTROL_OR_NUL_RE = /[\x00-\x1f\x7f]/;
const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
const SAFE_SSH_USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;

function validateSshHost(rawHost: string, context: string): string {
  if (!rawHost || rawHost !== rawHost.trim() || CONTROL_OR_NUL_RE.test(rawHost) || /\s/.test(rawHost)) {
    throw new Error(`Invalid SSH host in "${context}": must not be empty or contain whitespace or control characters.`);
  }
  if (rawHost.startsWith('-')) {
    throw new Error(`Invalid SSH host "${rawHost}": host must not start with "-".`);
  }
  const unbracketed = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (unbracketed.includes(':')) {
    if (isIP(unbracketed) === 6) return unbracketed;
    throw new Error(`Invalid SSH IPv6 host "${rawHost}".`);
  }
  if (!SAFE_SSH_HOST_RE.test(unbracketed)) {
    throw new Error(`Invalid SSH host "${rawHost}": contains disallowed characters.`);
  }
  return unbracketed;
}

function validateSshUser(rawUser: string, context: string): string {
  if (!rawUser || CONTROL_OR_NUL_RE.test(rawUser) || /\s/.test(rawUser)) {
    throw new Error(`Invalid SSH user in "${context}": must not be empty or contain whitespace or control characters.`);
  }
  if (rawUser.startsWith('-') || !SAFE_SSH_USER_RE.test(rawUser)) {
    throw new Error(`Invalid SSH user "${rawUser}": contains disallowed characters.`);
  }
  return rawUser;
}

function validateSshPort(port: number, context: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SSH port "${port}" in "${context}": expected integer 1..65535.`);
  }
  return port;
}

function validateRemoteCwd(rawCwd: string, context: string): string {
  if (!rawCwd || CONTROL_OR_NUL_RE.test(rawCwd)) {
    throw new Error(`Invalid SSH remote working directory in "${context}": must not be empty or contain NUL or control characters.`);
  }
  return rawCwd;
}

function posixSingleQuote(value: string): string {
  if (CONTROL_OR_NUL_RE.test(value)) {
    throw new Error('SSH remote command value must not contain NUL or control characters.');
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Parse a CLI `--ssh` target string into structured SSH connection parameters.
 * Accepts `host`, `user@host`, `user@host:/remote/dir`, `user@host:2222:/remote/dir`,
 * `[user@][::1][:2222][:/remote/dir]`, or `ssh://user@host:2222/remote/dir`.
 */
export function parseSshTarget(raw: string): SshRemoteTarget {
  if (CONTROL_OR_NUL_RE.test(raw)) {
    throw new Error('Invalid SSH target: must not contain NUL or control characters.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('SSH target must not be empty. Expected [user@]host[:port][:/remote/dir].');
  }
  if (trimmed.startsWith('ssh://')) {
    const parsed = new URL(trimmed);
    const host = validateSshHost(parsed.hostname, raw);
    const user = parsed.username ? validateSshUser(decodeURIComponent(parsed.username), raw) : undefined;
    const port = parsed.port ? validateSshPort(Number(parsed.port), raw) : undefined;
    const rawCwd = parsed.pathname && parsed.pathname !== '/' ? decodeURIComponent(parsed.pathname) : undefined;
    const remoteCwd = rawCwd !== undefined ? validateRemoteCwd(rawCwd, raw) : undefined;
    return {
      host,
      ...(user !== undefined ? { user } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(remoteCwd !== undefined ? { remoteCwd } : {}),
    };
  }

  const findColonOutsideBrackets = (value: string): number => {
    let inBrackets = false;
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]!;
      if (ch === '[') inBrackets = true;
      else if (ch === ']') inBrackets = false;
      else if (ch === ':' && !inBrackets) return i;
    }
    return -1;
  };

  let rest = trimmed;
  let user: string | undefined;
  const atIdx = rest.indexOf('@');
  const colonIdx = findColonOutsideBrackets(rest);
  if (atIdx === 0) {
    throw new Error(`Invalid SSH target "${raw}": missing user before "@".`);
  }
  if (atIdx > 0 && !rest.startsWith('[') && (colonIdx === -1 || atIdx < colonIdx)) {
    user = validateSshUser(rest.slice(0, atIdx), raw);
    rest = rest.slice(atIdx + 1);
  }

  let host: string;
  let port: number | undefined;
  let remoteCwd: string | undefined;

  const parseTrailingPortAndCwd = (trailing: string): void => {
    const segs = trailing.split(':');
    if (segs.length === 1) {
      const only = segs[0]!;
      if (/^\d+$/.test(only)) {
        port = validateSshPort(Number(only), raw);
      } else if (only) {
        remoteCwd = validateRemoteCwd(only, raw);
      }
      return;
    }
    const first = segs[0]!;
    if (/^\d+$/.test(first)) {
      port = validateSshPort(Number(first), raw);
      const cwdPart = segs.slice(1).join(':');
      if (cwdPart) remoteCwd = validateRemoteCwd(cwdPart, raw);
    } else {
      const cwdPart = segs.join(':');
      if (cwdPart) remoteCwd = validateRemoteCwd(cwdPart, raw);
    }
  };

  if (rest.startsWith('[')) {
    const closeIdx = rest.indexOf(']');
    if (closeIdx === -1) {
      throw new Error(`Invalid SSH target "${raw}": unclosed IPv6 bracket.`);
    }
    const bracketed = rest.slice(1, closeIdx);
    if (isIP(bracketed) !== 6) {
      throw new Error(`Invalid SSH target "${raw}": invalid IPv6 address "${bracketed}".`);
    }
    host = validateSshHost(bracketed, raw);
    const after = rest.slice(closeIdx + 1);
    if (after.length > 0) {
      if (!after.startsWith(':')) {
        throw new Error(`Invalid SSH target "${raw}": expected ":" after IPv6 address.`);
      }
      parseTrailingPortAndCwd(after.slice(1));
    }
  } else if (isIP(rest) === 6) {
    host = validateSshHost(rest, raw);
  } else {
    const colonIdx = rest.indexOf(':');
    if (colonIdx === -1) {
      host = validateSshHost(rest, raw);
    } else {
      host = validateSshHost(rest.slice(0, colonIdx), raw);
      parseTrailingPortAndCwd(rest.slice(colonIdx + 1));
    }
  }

  return {
    host,
    ...(user !== undefined ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(remoteCwd !== undefined ? { remoteCwd } : {}),
  };
}

/**
 * Self-bootstrapping zero-install Python3 JSON-RPC 2.0 tool shim executed over
 * SSH stdio. Supports both GoodVibes' batched tool schemas (`files`, `edits`,
 * `queries`, `commands`) and flat single-item fallbacks (`read`, `write`,
 * `edit`, `find`, `exec`) without requiring GoodVibes on the remote host.
 */
const REMOTE_SHIM_PYTHON = [
  'import base64,fnmatch,glob,json,os,re,shutil,subprocess,sys',
  'MAX_READ_BYTES=2*1024*1024',
  'MAX_EXEC_TIMEOUT=120.0',
  'def rp(x,base):',
  ' if not isinstance(x,str) or not x.strip(): raise ValueError("Missing file path")',
  ' if "\\x00" in x: raise ValueError("Path must not contain NUL byte")',
  ' return os.path.normpath(x if os.path.isabs(x) else os.path.join(base,x))',
  'def is_prot_gv(p,allow_wt_root=False):',
  ' norm=os.path.normpath(p.replace("\\\\","/"))',
  ' segs=[s.lower() for s in norm.split("/") if s]',
  ' min_extra=2 if allow_wt_root else 3',
  ' for i,s in enumerate(segs):',
  '  if s!=".goodvibes": continue',
  '  nxt=segs[i+1] if i+1<len(segs) else ""',
  '  if not (nxt in (".worktrees","worktrees") and i+min_extra<len(segs)): return True',
  ' return False',
  'def check_gv_path(full,allow_wt_root=False,check_parent=False):',
  ' if is_prot_gv(full,allow_wt_root) or is_prot_gv(os.path.realpath(full),allow_wt_root):',
  '  raise PermissionError("Paths inside GoodVibes credential directories cannot be accessed via SSH.")',
  ' if check_parent:',
  '  par=os.path.dirname(full) or "."',
  '  if is_prot_gv(os.path.realpath(par),True):',
  '   raise PermissionError("Paths inside GoodVibes credential directories cannot be accessed via SSH.")',
  'def dec_field(obj,keys,b64_key,required=True):',
  ' if b64_key in obj and obj[b64_key] is not None:',
  '  return base64.b64decode(str(obj[b64_key])).decode("utf-8")',
  ' for k in keys:',
  '  if k in obj and obj[k] is not None: return str(obj[k])',
  ' if required: raise ValueError(f"Missing required field ({keys[0]})")',
  ' return None',
  'def read_one(path_str,base,rng=None,force_text=False,line_nums=False,max_items=None):',
  ' full=rp(path_str,base)',
  ' if is_prot_gv(full) or is_prot_gv(os.path.realpath(full)):',
  '  raise PermissionError("Paths inside GoodVibes credential directories cannot be read via SSH.")',
  ' max_items=max_items if isinstance(max_items,int) and not isinstance(max_items,bool) and max_items>0 else None',
  ' if os.path.isdir(full): raise IsADirectoryError(f"Path is a directory: {path_str}")',
  ' st=os.stat(full)',
  ' if isinstance(rng,dict):',
  '  s=max(1,int(rng.get("start",1)))',
  '  raw_e=rng.get("end")',
  '  e=int(raw_e) if raw_e is not None else None',
  '  if e is not None and e<s: raise ValueError(f"Invalid line range {s}..{e}")',
  '  with open(full,"rb") as f:',
  '   head=f.read(8192)',
  '   if not force_text and b"\\x00" in head:',
  '    return {"path":path_str,"binary":True,"size":st.st_size,"content":f"[binary file skipped: {path_str} ({st.st_size} bytes)]"}',
  '   f.seek(0)',
  '   lines=[]; out_bytes=0; trunc=False; ln_no=0; skip_b=0; max_skip=16*MAX_READ_BYTES',
  '   while True:',
  '    raw_ln=f.readline(MAX_READ_BYTES+1)',
  '    if not raw_ln: break',
  '    ln_no+=1',
  '    if ln_no<s:',
  '     skip_b+=len(raw_ln)',
  '     if skip_b>max_skip: raise ValueError("Range start exceeds maximum scan window")',
  '     while not raw_ln.endswith((b"\\n",b"\\r")):',
  '      chunk=f.readline(MAX_READ_BYTES+1)',
  '      if not chunk: break',
  '      skip_b+=len(chunk); raw_ln=chunk',
  '      if skip_b>max_skip: raise ValueError("Range start exceeds maximum scan window")',
  '     continue',
  '    if e is not None and ln_no>e: break',
  '    if max_items is not None and len(lines)>=max_items:',
  '     trunc=True; break',
  '    over_ln=len(raw_ln)>MAX_READ_BYTES and not raw_ln.endswith((b"\\n",b"\\r"))',
  '    if over_ln: raw_ln=raw_ln[:MAX_READ_BYTES]',
  '    if raw_ln.endswith(b"\\r\\n"): raw_ln=raw_ln[:-2]',
  '    elif raw_ln.endswith((b"\\n",b"\\r")): raw_ln=raw_ln[:-1]',
  '    ln=raw_ln.decode("utf-8",errors="replace")',
  '    ln_b=len(ln.encode("utf-8"))+(1 if lines else 0)',
  '    if out_bytes+ln_b>MAX_READ_BYTES:',
  '     if not lines: lines.append(raw_ln[:MAX_READ_BYTES].decode("utf-8",errors="replace"))',
  '     trunc=True; break',
  '    lines.append(ln); out_bytes+=ln_b',
  '    if over_ln: trunc=True; break',
  '  if line_nums: content="\\n".join(f"{s+i}: {ln}" for i,ln in enumerate(lines))',
  '  else: content="\\n".join(lines)',
  '  res={"path":path_str,"content":content,"lines":len(lines)}',
  '  if trunc: res["truncated"]=True',
  '  return res',
  ' if st.st_size>MAX_READ_BYTES:',
  '  raise ValueError(f"File too large ({st.st_size} bytes; limit {MAX_READ_BYTES} bytes). Specify a line range.")',
  ' with open(full,"rb") as f: raw_b=f.read(MAX_READ_BYTES+1)',
  ' trunc=len(raw_b)>MAX_READ_BYTES',
  ' if trunc: raw_b=raw_b[:MAX_READ_BYTES]',
  ' if not force_text and b"\\x00" in raw_b[:8192]:',
  '  return {"path":path_str,"binary":True,"size":st.st_size,"content":f"[binary file skipped: {path_str} ({st.st_size} bytes)]"}',
  ' text=raw_b.decode("utf-8",errors="replace")',
  ' lines=text.splitlines()',
  ' if max_items is not None and len(lines)>max_items:',
  '  lines=lines[:max_items]; trunc=True',
  ' if line_nums: content="\\n".join(f"{1+i}: {ln}" for i,ln in enumerate(lines))',
  ' else: content="\\n".join(lines) if max_items is not None else text',
  ' res={"path":path_str,"content":content,"lines":len(lines)}',
  ' if trunc: res["truncated"]=True',
  ' return res',
  'def read_utf8_edit(full,pt):',
  ' if os.path.islink(full): raise PermissionError(f"Refusing to edit through symlink: {pt}")',
  ' if os.path.isdir(full): raise IsADirectoryError(f"Path is a directory: {pt}")',
  ' with open(full,"rb") as f: raw_eb=f.read()',
  ' if b"\\x00" in raw_eb[:8192]: raise ValueError(f"Cannot edit binary file: {pt}")',
  ' try: return raw_eb.decode("utf-8",errors="strict")',
  ' except UnicodeDecodeError: raise ValueError(f"File is not valid UTF-8: {pt}")',
  'def write_bytes_of(item):',
  ' if "content_base64" in item and item["content_base64"] is not None:',
  '  return base64.b64decode(str(item["content_base64"]))',
  ' if "content" in item and item["content"] is not None:',
  '  enc=str(item.get("encoding") or "utf-8")',
  '  py_enc="latin-1" if enc in ("latin1","binary") else enc',
  '  return str(item["content"]).encode(py_enc)',
  ' raise ValueError("Missing content or content_base64")',
  'def apply_edit(data,old,new,occ,strict_ambig):',
  ' if not old: raise ValueError("find/oldText must not be empty")',
  ' cnt=data.count(old)',
  ' if cnt==0: raise ValueError("Target text not found in file")',
  ' if occ=="all": return data.replace(old,new),cnt',
  ' if occ=="first": return data.replace(old,new,1),1',
  ' if occ=="last":',
  '  idx=data.rfind(old); return data[:idx]+new+data[idx+len(old):],1',
  ' if isinstance(occ,int) and not isinstance(occ,bool) and occ>=1:',
  '  if cnt<occ: raise ValueError(f"Occurrence {occ} requested but only {cnt} found")',
  '  pos=-1',
  '  for _ in range(occ): pos=data.find(old,pos+1)',
  '  return data[:pos]+new+data[pos+len(old):],1',
  ' if strict_ambig and cnt>1: raise ValueError(f"Ambiguous match: target text appeared {cnt} times; specify occurrence")',
  ' return data.replace(old,new,1),1',
  'def match_glob(rel,pat):',
  ' pat=pat.replace("\\\\","/")',
  ' if pat.startswith("./"): pat=pat[2:]',
  ' if "/" not in pat:',
  '  return fnmatch.fnmatch(rel,pat) or fnmatch.fnmatch(os.path.basename(rel),pat)',
  ' cands={pat}; q=[pat]',
  ' while q and len(cands)<64:',
  '  cur=q.pop()',
  '  if cur.startswith("**/"):',
  '   nxt=cur[3:]',
  '   if nxt not in cands: cands.add(nxt); q.append(nxt)',
  '  pos=0',
  '  while len(cands)<64:',
  '   idx=cur.find("/**/",pos)',
  '   if idx==-1: break',
  '   nxt=cur[:idx]+"/"+cur[idx+4:]',
  '   if nxt not in cands: cands.add(nxt); q.append(nxt)',
  '   pos=idx+1',
  '  if cur.endswith("/**"):',
  '   nxt=cur[:-3]',
  '   if nxt not in cands: cands.add(nxt); q.append(nxt)',
  ' return any(fnmatch.fnmatch(rel,c) for c in cands)',
  'def walk_files(root,include_hidden=False,follow_links=False,excludes=None):',
  ' ex=excludes or []',
  ' if os.path.isfile(root):',
  '  if is_prot_gv(root) or is_prot_gv(os.path.realpath(root)): return []',
  '  rel=os.path.basename(root)',
  '  return [] if any(match_glob(rel,ep) for ep in ex) else [(rel,root)]',
  ' out_files=[]; seen_dirs=set()',
  ' try:',
  '  rs=os.stat(root); seen_dirs.add((rs.st_dev,rs.st_ino))',
  ' except OSError: pass',
  ' for dirpath,dirnames,filenames in os.walk(root,followlinks=follow_links):',
  '  in_gv_root=os.path.basename(dirpath).lower()==".goodvibes"',
  '  kept_dirs=[]',
  '  for d in sorted(dirnames):',
  '   if d in (".git","node_modules"): continue',
  '   if not include_hidden and d.startswith(".") and not in_gv_root: continue',
  '   sub=os.path.join(dirpath,d)',
  '   if in_gv_root:',
  '    if d not in ("worktrees",".worktrees") or os.path.islink(sub): continue',
  '   elif d.lower()==".goodvibes":',
  '    if os.path.islink(sub) or not os.path.isdir(sub): continue',
  '   elif os.path.basename(os.path.dirname(dirpath)).lower()==".goodvibes" and os.path.basename(dirpath) in ("worktrees",".worktrees"):',
  '    if is_prot_gv(sub,True) or is_prot_gv(os.path.realpath(sub),True): continue',
  '   elif is_prot_gv(sub,True) or is_prot_gv(os.path.realpath(sub),True): continue',
  '   if follow_links:',
  '    try:',
  '     st=os.stat(sub); key=(st.st_dev,st.st_ino)',
  '     if key in seen_dirs: continue',
  '     seen_dirs.add(key)',
  '    except OSError: continue',
  '   kept_dirs.append(d)',
  '  dirnames[:]=kept_dirs',
  '  for fn in sorted(filenames):',
  '   if not include_hidden and fn.startswith("."): continue',
  '   full=os.path.join(dirpath,fn)',
  '   if is_prot_gv(full) or is_prot_gv(os.path.realpath(full)): continue',
  '   rel=os.path.relpath(full,root).replace(os.sep,"/")',
  '   if any(match_glob(rel,ep) for ep in ex): continue',
  '   out_files.append((rel,full))',
  ' return out_files',
  'def run_one_cmd(cmd_str,cmd_cwd,timeout_ms,extra_env,expect_obj):',
  ' if not isinstance(cmd_str,str) or not cmd_str.strip(): raise ValueError("Empty command")',
  ' t_sec=MAX_EXEC_TIMEOUT',
  ' if isinstance(timeout_ms,(int,float)) and timeout_ms>0:',
  '  t_sec=min(max(float(timeout_ms)/1000.0,0.1),MAX_EXEC_TIMEOUT)',
  ' env_map=None',
  ' if isinstance(extra_env,dict) and extra_env:',
  '  env_map=dict(os.environ)',
  '  for k,v in extra_env.items(): env_map[str(k)]=str(v)',
  ' try:',
  '  r=subprocess.run(cmd_str,shell=True,cwd=cmd_cwd,stdin=subprocess.DEVNULL,capture_output=True,text=True,encoding="utf-8",errors="replace",timeout=t_sec,env=env_map)',
  '  res={"cmd":cmd_str,"exit_code":r.returncode,"stdout":r.stdout or "","stderr":r.stderr or "","success":r.returncode==0}',
  ' except subprocess.TimeoutExpired as te:',
  '  so=te.stdout.decode("utf-8",errors="replace") if isinstance(te.stdout,bytes) else (te.stdout or "")',
  '  se=te.stderr.decode("utf-8",errors="replace") if isinstance(te.stderr,bytes) else (te.stderr or "")',
  '  res={"cmd":cmd_str,"exit_code":124,"stdout":so,"stderr":se,"timed_out":True,"success":False}',
  ' if isinstance(expect_obj,dict) and not res.get("timed_out"):',
  '  errs=[]',
  '  if "exit_code" in expect_obj and res["exit_code"]!=expect_obj["exit_code"]:',
  '   errs.append(f"expected exit_code {expect_obj[\'exit_code\']}, got {res[\'exit_code\']}")',
  '  if "stdout_contains" in expect_obj and str(expect_obj["stdout_contains"]) not in res["stdout"]:',
  '   errs.append("stdout did not contain expected substring")',
  '  if "stderr_contains" in expect_obj and str(expect_obj["stderr_contains"]) not in res["stderr"]:',
  '   errs.append("stderr did not contain expected substring")',
  '  if errs: res["success"]=False; res["expectation_error"]="; ".join(errs)',
  '  elif "exit_code" in expect_obj: res["success"]=True',
  ' return res',
  'for raw in sys.stdin:',
  ' raw=raw.strip()',
  ' if not raw: continue',
  ' req_id=""',
  ' try:',
  '  req=json.loads(raw); req_id=str(req.get("id","")); m=req.get("method",""); p=req.get("params") or {}',
  '  raw_cwd=p.get("cwd")',
  '  if raw_cwd is None or raw_cwd=="": cwd=os.getcwd()',
  '  elif isinstance(raw_cwd,str) and raw_cwd.strip(): cwd=rp(raw_cwd,os.getcwd())',
  '  else: raise ValueError("Invalid cwd")',
  '  if m=="read":',
  '   if isinstance(p.get("files"),list):',
  '    oo=p.get("output") if isinstance(p.get("output"),dict) else {}',
  '    ln=bool(oo.get("include_line_numbers",True))',
  '    mp=oo.get("max_per_item")',
  '    items=[]; ok_cnt=0',
  '    for it in p["files"]:',
  '     it_d=it if isinstance(it,dict) else {}',
  '     pt=str(it_d.get("path") or "")',
  '     try:',
  '      items.append(read_one(pt,cwd,it_d.get("range"),bool(it_d.get("force_text")),ln,mp)); ok_cnt+=1',
  '     except Exception as ie:',
  '      items.append({"path":pt,"error":str(ie)})',
  '    out={"output":json.dumps({"files":items,"summary":{"total":len(items),"read":ok_cnt,"failed":len(items)-ok_cnt}})}',
  '    if len(items)>0 and ok_cnt==0: out["exitCode"]=1',
  '   else:',
  '    pt=str(p.get("path") or p.get("file_path") or "")',
  '    r1=read_one(pt,cwd,p.get("range"),bool(p.get("force_text")),False,None)',
  '    out={"output":r1["content"]}',
  '  elif m=="write":',
  '   dry=bool(p.get("dry_run"))',
  '   VALID_WRITE_MODES=("overwrite","fail_if_exists","backup","append")',
  '   def write_nofollow(full,mode,bts):',
  '    check_gv_path(full,False,True)',
  '    if os.path.islink(full): raise PermissionError(f"Refusing to write through symlink: {full}")',
  '    os.makedirs(os.path.dirname(full) or ".",exist_ok=True)',
  '    if mode=="backup" and os.path.exists(full):',
  '     bak=full+".bak"; check_gv_path(bak,False,True)',
  '     if os.path.islink(bak): raise PermissionError("Refusing to write backup through symlink")',
  '     fd_b=os.open(bak,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|getattr(os,"O_NOFOLLOW",0),0o600)',
  '     try:',
  '      with open(full,"rb") as sf, os.fdopen(fd_b,"wb") as df: shutil.copyfileobj(sf,df)',
  '     except Exception:',
  '      try: os.close(fd_b)',
  '      except OSError: pass',
  '      raise',
  '    nfl=getattr(os,"O_NOFOLLOW",0)',
  '    if mode=="fail_if_exists": flags=os.O_WRONLY|os.O_CREAT|os.O_EXCL|nfl',
  '    elif mode=="append": flags=os.O_WRONLY|os.O_CREAT|os.O_APPEND|nfl',
  '    else: flags=os.O_WRONLY|os.O_CREAT|os.O_TRUNC|nfl',
  '    fd_w=os.open(full,flags,0o644)',
  '    try:',
  '     with os.fdopen(fd_w,"wb") as f: f.write(bts)',
  '    except Exception:',
  '     try: os.close(fd_w)',
  '     except OSError: pass',
  '     raise',
  '   if isinstance(p.get("files"),list):',
  '    tx=(p.get("transaction") or {}).get("mode","none") if isinstance(p.get("transaction"),dict) else "none"',
  '    planned=[]; results=[]; failed=0; planned_paths=set()',
  '    for it in p["files"]:',
  '     it_d=it if isinstance(it,dict) else {}',
  '     pt=str(it_d.get("path") or it_d.get("file_path") or "")',
  '     try:',
  '      full=rp(pt,cwd); check_gv_path(full,False,True); mode=str(it_d.get("mode") or "fail_if_exists")',
  '      if mode not in VALID_WRITE_MODES: raise ValueError(f"Unsupported write mode: {mode}")',
  '      if os.path.isdir(full): raise IsADirectoryError(f"Path is a directory: {pt}")',
  '      if os.path.islink(full): raise PermissionError(f"Refusing to write through symlink: {pt}")',
  '      if mode=="fail_if_exists" and (os.path.lexists(full) or full in planned_paths): raise FileExistsError(f"File already exists: {pt}")',
  '      if mode=="backup": check_gv_path(full+".bak",False,True)',
  '      bts=write_bytes_of(it_d)',
  '      planned.append((pt,full,mode,bts)); planned_paths.add(full)',
  '     except Exception as ie:',
  '      failed+=1; results.append({"path":pt,"ok":False,"error":str(ie)})',
  '    if tx=="atomic" and failed>0:',
  '     out={"output":json.dumps({"files":results,"rolled_back":True}),"exitCode":1}',
  '    else:',
  '     written_snapshots=[]',
  '     rolled_back=False',
  '     for pt,full,mode,bts in planned:',
  '      try:',
  '       if not dry:',
  '        if tx=="atomic":',
  '         if mode=="backup":',
  '          bak=full+".bak"',
  '          bak_existed=os.path.lexists(bak)',
  '          bak_prev=None',
  '          if bak_existed and os.path.isfile(bak) and not os.path.islink(bak):',
  '           with open(bak,"rb") as bf: bak_prev=bf.read()',
  '          written_snapshots.append((bak,bak_existed,bak_prev))',
  '         existed=os.path.lexists(full)',
  '         prev_bytes=None',
  '         if existed and os.path.isfile(full) and not os.path.islink(full):',
  '          with open(full,"rb") as pf: prev_bytes=pf.read()',
  '         written_snapshots.append((full,existed,prev_bytes))',
  '        write_nofollow(full,mode,bts)',
  '       results.append({"path":pt,"ok":True,"bytes":len(bts),"dry_run":dry})',
  '      except Exception as ie:',
  '       failed+=1; results.append({"path":pt,"ok":False,"error":str(ie)})',
  '       if tx=="atomic" and not dry:',
  '        rolled_back=True',
  '        for r_full,r_existed,r_prev in reversed(written_snapshots):',
  '         try:',
  '          if r_existed and r_prev is not None:',
  '           write_nofollow(r_full,"overwrite",r_prev)',
  '          elif not r_existed and os.path.lexists(r_full) and not os.path.islink(r_full):',
  '           os.unlink(r_full)',
  '         except Exception: pass',
  '        break',
  '     out={"output":json.dumps({"files":results,**({"rolled_back":True} if rolled_back else {})})}',
  '     if failed>0: out["exitCode"]=1',
  '   else:',
  '    pt=str(p.get("path") or p.get("file_path") or "")',
  '    full=rp(pt,cwd); check_gv_path(full,False,True); mode=str(p.get("mode") or "overwrite")',
  '    if mode not in VALID_WRITE_MODES: raise ValueError(f"Unsupported write mode: {mode}")',
  '    if os.path.isdir(full): raise IsADirectoryError(f"Path is a directory: {pt}")',
  '    if os.path.islink(full): raise PermissionError(f"Refusing to write through symlink: {pt}")',
  '    if mode=="fail_if_exists" and os.path.lexists(full): raise FileExistsError(f"File already exists: {pt}")',
  '    bts=write_bytes_of(p)',
  '    if not dry:',
  '     write_nofollow(full,mode,bts)',
  '    out={"output":f"Wrote {full}"}',
  '  elif m=="edit":',
  '   dry=bool(p.get("dry_run"))',
  '   def edit_write_nofollow(full,text_val):',
  '    check_gv_path(full,False,True)',
  '    if os.path.islink(full): raise PermissionError(f"Refusing to edit through symlink: {full}")',
  '    fd_e=os.open(full,os.O_WRONLY|os.O_TRUNC|getattr(os,"O_NOFOLLOW",0),0o644)',
  '    try:',
  '     with os.fdopen(fd_e,"wb") as f: f.write(text_val.encode("utf-8"))',
  '    except Exception:',
  '     try: os.close(fd_e)',
  '     except OSError: pass',
  '     raise',
  '   if isinstance(p.get("edits"),list):',
  '    tx=(p.get("transaction") or {}).get("mode","atomic") if isinstance(p.get("transaction"),dict) else "atomic"',
  '    staged={}; originals={}; dirty=[]; dirty_set=set(); results=[]; failed=0',
  '    for it in p["edits"]:',
  '     it_d=it if isinstance(it,dict) else {}',
  '     pt=str(it_d.get("path") or it_d.get("file_path") or "")',
  '     try:',
  '      full=rp(pt,cwd); check_gv_path(full,False,True)',
  '      if full not in staged:',
  '       orig_txt=read_utf8_edit(full,pt)',
  '       staged[full]=orig_txt; originals[full]=orig_txt',
  '      old=dec_field(it_d,("find","oldText","old_string"),"find_base64",True)',
  '      new=dec_field(it_d,("replace","newText","new_string"),"replace_base64",True)',
  '      occ=it_d.get("occurrence") if it_d.get("occurrence") is not None else ("all" if it_d.get("replace_all") is True else None)',
  '      updated,repl=apply_edit(staged[full],old,new,occ,True)',
  '      staged[full]=updated',
  '      if full not in dirty_set: dirty_set.add(full); dirty.append(full)',
  '      results.append({"path":pt,"status":"applied","replacements":repl})',
  '     except Exception as ie:',
  '      failed+=1; results.append({"path":pt,"status":"failed","error":str(ie)})',
  '    if tx=="atomic" and failed>0:',
  '     out={"output":json.dumps({"edits":results,"rolled_back":True}),"exitCode":1}',
  '    else:',
  '     rolled_back=False',
  '     if not dry:',
  '      written_edits=[]',
  '      for full in dirty:',
  '       try:',
  '        if tx=="atomic": written_edits.append(full)',
  '        edit_write_nofollow(full,staged[full])',
  '       except Exception as we:',
  '        failed+=1; results.append({"path":full,"status":"failed","error":str(we)})',
  '        if tx=="atomic":',
  '         rolled_back=True',
  '         for r_full in reversed(written_edits):',
  '          try: edit_write_nofollow(r_full,originals[r_full])',
  '          except Exception: pass',
  '         break',
  '     out={"output":json.dumps({"edits":results,**({"rolled_back":True} if rolled_back else {})})}',
  '     if failed>0: out["exitCode"]=1',
  '   else:',
  '    pt=str(p.get("path") or p.get("file_path") or "")',
  '    full=rp(pt,cwd); check_gv_path(full,False,True)',
  '    data=read_utf8_edit(full,pt)',
  '    old=dec_field(p,("find","oldText","old_string"),"find_base64",True)',
  '    new=dec_field(p,("replace","newText","new_string"),"replace_base64",True)',
  '    occ=p.get("occurrence") if p.get("occurrence") is not None else ("all" if p.get("replace_all") is True else None)',
  '    updated,_=apply_edit(data,old,new,occ,False)',
  '    if not dry:',
  '     edit_write_nofollow(full,updated)',
  '    out={"output":f"Edited {full}"}',
  '  elif m=="find":',
  '   if isinstance(p.get("queries"),list):',
  '    oo=p.get("output") if isinstance(p.get("output"),dict) else {}',
  '    max_res=min(int(oo.get("max_results") or 100),500)',
  '    max_m=min(int(oo.get("max_total_matches") or 100),500)',
  '    qres={}',
  '    for q in p["queries"]:',
  '     qd=q if isinstance(q,dict) else {}',
  '     qid=str(qd.get("id") or "q"); qmode=str(qd.get("mode") or "files")',
  '     qroot=rp(str(qd["path"]),cwd) if qd.get("path") else cwd',
  '     check_gv_path(qroot,True,False)',
  '     inc_h=bool(qd.get("include_hidden")); fl=bool(qd.get("follow_symlinks"))',
  '     ex=qd.get("exclude") if isinstance(qd.get("exclude"),list) else []',
  '     all_f=walk_files(qroot,inc_h,fl,ex)',
  '     if qmode=="files":',
  '      pats=qd.get("patterns") if isinstance(qd.get("patterns"),list) and qd.get("patterns") else ["*"]',
  '      min_s=qd.get("min_size"); max_s=qd.get("max_size")',
  '      matched=[]',
  '      for rel,full in all_f:',
  '       if not any(match_glob(rel,pt) for pt in pats): continue',
  '       if isinstance(min_s,int) or isinstance(max_s,int):',
  '        try: sz=os.path.getsize(full)',
  '        except OSError: continue',
  '        if isinstance(min_s,int) and sz<min_s: continue',
  '        if isinstance(max_s,int) and sz>max_s: continue',
  '       matched.append(rel)',
  '      qres[qid]={"mode":"files","files":matched[:max_res],"total":len(matched)}',
  '     else:',
  '      raw_pat=dec_field(qd,("pattern","symbol","query"),"pattern_base64",False) or ""',
  '      if not raw_pat: qres[qid]={"mode":qmode,"matches":[],"total":0}; continue',
  '      if qd.get("whole_word"): raw_pat=r"\\b(?:"+raw_pat+r")\\b"',
  '      flags=0 if qd.get("case_sensitive",True) else re.IGNORECASE',
  '      rx=re.compile(raw_pat,flags)',
  '      fglob=str(qd.get("glob") or "")',
  '      found=[]',
  '      for rel,full in all_f:',
  '       if fglob and not match_glob(rel,fglob): continue',
  '       try:',
  '        if os.path.getsize(full)>MAX_READ_BYTES: continue',
  '        with open(full,"rb") as f: raw_b=f.read(MAX_READ_BYTES)',
  '        if b"\\x00" in raw_b[:8192]: continue',
  '        for ln_no,line in enumerate(raw_b.decode("utf-8",errors="replace").splitlines(),1):',
  '         if rx.search(line):',
  '          found.append({"file":rel,"line":ln_no,"text":line[:400]})',
  '          if len(found)>=max_m: break',
  '       except OSError: continue',
  '       if len(found)>=max_m: break',
  '      qres[qid]={"mode":qmode,"matches":found,"total":len(found)}',
  '    out={"output":json.dumps({"results":qres})}',
  '   else:',
  '    base=rp(str(p["path"]),cwd) if p.get("path") else cwd',
  '    check_gv_path(base,True,False)',
  '    pat=str(p.get("pattern") or p.get("glob") or "*")',
  '    if os.path.isfile(base):',
  '     matches=[base] if (not is_prot_gv(base) and not is_prot_gv(os.path.realpath(base)) and match_glob(os.path.basename(base),pat)) else []',
  '    else:',
  '     matches=[m for m in sorted(glob.glob(os.path.join(base,pat),recursive=True)) if not is_prot_gv(m) and not is_prot_gv(os.path.realpath(m))][:500]',
  '    out={"output":"\\n".join(matches)}',
  '  elif m=="exec":',
  '   if isinstance(p.get("commands"),list):',
  '    top_cwd=rp(str(p["working_dir"]),cwd) if p.get("working_dir") else cwd',
  '    top_to=p.get("timeout_ms")',
  '    stop_err=bool(p.get("stop_on_error") or p.get("fail_fast"))',
  '    results=[]; halted=False; overall_exit=0',
  '    for it in p["commands"]:',
  '     it_d=it if isinstance(it,dict) else {}',
  '     cmd_s=dec_field(it_d,("cmd","command"),"cmd_base64",False) or ""',
  '     if halted:',
  '      results.append({"cmd":cmd_s,"skipped":True,"success":False}); continue',
  '     c_dir=rp(str(it_d.get("working_dir") or it_d.get("cwd")),top_cwd) if (it_d.get("working_dir") or it_d.get("cwd")) else top_cwd',
  '     c_to=it_d.get("timeout_ms") if it_d.get("timeout_ms") is not None else top_to',
  '     r=run_one_cmd(cmd_s,c_dir,c_to,it_d.get("env"),it_d.get("expect"))',
  '     results.append(r)',
  '     if not r.get("success"):',
  '      if overall_exit==0: overall_exit=r["exit_code"] if r.get("exit_code") else 1',
  '      if stop_err: halted=True',
  '    out={"output":json.dumps({"commands":results}),"exitCode":overall_exit}',
  '   else:',
  '    cmd_s=dec_field(p,("command","cmd"),"cmd_base64",True)',
  '    c_dir=rp(str(p["working_dir"]),cwd) if p.get("working_dir") else cwd',
  '    r=run_one_cmd(cmd_s,c_dir,p.get("timeout_ms"),p.get("env"),None)',
  '    combined=(r["stdout"] or "")+(r["stderr"] or "")',
  '    if r.get("timed_out"): combined=(combined+"\\n" if combined else "")+"Command timed out"',
  '    out={"output":combined,"exitCode":r["exit_code"]}',
  '  elif m=="ping":',
  '   out={"output":"pong"}',
  '  else: raise ValueError(f"Unsupported tool: {m}")',
  '  sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":req_id,"result":out})+"\\n"); sys.stdout.flush()',
  ' except Exception as e:',
  '  sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":req_id,"error":{"code":-32000,"message":str(e)}})+"\\n"); sys.stdout.flush()',
].join('\n');

/** Build the remote shell command string that launches the zero-install stdio tool shim. */
export function buildSshToolShimRemoteCommand(remoteCwd?: string): string {
  const b64 = Buffer.from(REMOTE_SHIM_PYTHON, 'utf-8').toString('base64');
  const cdPrefix = remoteCwd
    ? `cd ${posixSingleQuote(validateRemoteCwd(remoteCwd, remoteCwd))} && `
    : '';
  return `${cdPrefix}python3 -u -c "import base64;exec(base64.b64decode('${b64}').decode())"`;
}

export interface SshStdioTransport {
  sendFrame(frame: string, signal?: AbortSignal): Promise<string>;
  ping(signal?: AbortSignal): Promise<void>;
  close(): void;
}

const MAX_SSH_STDERR_CHARS = 16 * 1024;

/**
 * Concrete persistent SSH stdio transport that spawns `ssh -T` with the
 * zero-install remote JSON-RPC tool shim. Credentials stay strictly local.
 */
export function createSshStdioTransport(
  target: SshRemoteTarget,
  options: { readonly sshBinary?: string | undefined; readonly connectTimeoutSec?: number | undefined } = {},
): SshStdioTransport {
  const host = validateSshHost(target.host, target.host);
  const user = target.user !== undefined ? validateSshUser(target.user, target.user) : undefined;
  const port = target.port !== undefined ? validateSshPort(target.port, String(target.port)) : undefined;
  const remoteCwd = target.remoteCwd !== undefined ? validateRemoteCwd(target.remoteCwd, target.remoteCwd) : undefined;

  const sshBinary = options.sshBinary ?? 'ssh';
  const connectTimeout = Math.max(3, options.connectTimeoutSec ?? 15);
  const destination = user ? `${user}@${host}` : host;
  const argv: string[] = [
    sshBinary,
    '-T',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${connectTimeout}`,
  ];
  if (port !== undefined) {
    argv.push('-p', String(port));
  }
  argv.push('--', destination, buildSshToolShimRemoteCommand(remoteCwd));

  const proc = Bun.spawn(argv, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const pending = new Map<string, { readonly resolve: (line: string) => void; readonly reject: (err: Error) => void }>();
  let closed = false;
  let readBuffer = '';
  let stderrTail = '';

  const appendStderr = (chunk: string): void => {
    if (!chunk) return;
    stderrTail += chunk;
    if (stderrTail.length > MAX_SSH_STDERR_CHARS) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_SSH_STDERR_CHARS);
    }
  };

  const withStderrContext = (reason: string): string => {
    const detail = stderrTail.trim();
    return detail ? `${reason} (stderr: ${detail})` : reason;
  };

  const failAll = (reason: string): void => {
    closed = true;
    const message = withStderrContext(reason);
    for (const waiter of pending.values()) {
      waiter.reject(new Error(message));
    }
    pending.clear();
  };

  const stderrDone = (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        appendStderr(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) appendStderr(tail);
    } catch {
      // Ignore stderr close errors on shutdown.
    } finally {
      reader.releaseLock();
    }
  })();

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
      await stderrDone;
      if (!closed) {
        failAll(`SSH remote tool shim on ${destination} closed.`);
      }
    } catch (error) {
      await stderrDone;
      if (!closed) {
        failAll(`SSH remote tool shim stream error: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      reader.releaseLock();
    }
  })();

  const sendFrame = (frame: string, signal?: AbortSignal): Promise<string> => {
    if (closed) {
      return Promise.reject(new Error(withStderrContext(`SSH remote tool shim on ${destination} is closed.`)));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('SSH remote tool call aborted.'),
      );
    }
    let parsed: { readonly id?: unknown };
    try {
      parsed = JSON.parse(frame) as { readonly id?: unknown };
    } catch (error) {
      return Promise.reject(
        new Error(`Malformed SSH tool shim request frame: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
    const id = typeof parsed.id === 'string' ? parsed.id : '';
    if (!id) {
      return Promise.reject(new Error('SSH tool shim frame is missing request id.'));
    }
    if (pending.has(id)) {
      return Promise.reject(new Error(`Duplicate in-flight SSH tool shim request id "${id}".`));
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
  };

  let pingSeq = 0;
  return {
    sendFrame,
    async ping(signal?: AbortSignal): Promise<void> {
      const pingId = `ssh_ping_${++pingSeq}`;
      const raw = await sendFrame(
        `${JSON.stringify({ jsonrpc: '2.0', id: pingId, method: 'ping', params: {} })}\n`,
        signal,
      );
      const reply = decodeShimFrame(raw);
      if (reply.error) {
        throw new Error(reply.error.message);
      }
      if (reply.result?.output !== 'pong') {
        throw new Error('Unexpected response from SSH remote tool shim health check.');
      }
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
      timeout: 3_000,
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
    register(
      tool: import('../../types/tools.js').Tool,
      options?: import('../../tools/input-projection.js').ToolRegistrationOptions,
    ): void;
    registrationOptionsFor?(name: string): import('../../tools/input-projection.js').ToolRegistrationOptions | undefined;
  },
  client: ReturnType<typeof createSshRemoteToolClient>,
  overrideOptions?: { readonly preserveRegistrationOptions?: boolean | undefined },
): readonly SshShimToolName[] {
  const toolNames: readonly SshShimToolName[] = ['read', 'write', 'edit', 'find', 'exec'];
  const existingByName = new Map(registry.list().map((tool) => [tool.definition.name, tool]));
  const installed: SshShimToolName[] = [];
  for (const name of toolNames) {
    const existing = existingByName.get(name);
    if (!existing) continue;
    const preserveOpts = overrideOptions?.preserveRegistrationOptions ?? (name !== 'read');
    const regOpts = preserveOpts ? registry.registrationOptionsFor?.(name) : undefined;
    registry.unregister(name);
    registry.register({
      definition: {
        ...existing.definition,
        description: `[SSH ${client.target.host}] ${existing.definition.description}`,
      },
      ...(existing.callReadsOnly ? { callReadsOnly: existing.callReadsOnly } : {}),
      async execute(args, options) {
        const callId = options?.callId ?? '';
        options?.assertCurrent?.(args);
        try {
          const res = await client.invoke(name, args, options?.signal);
          if (!res.ok) {
            return {
              callId,
              success: false,
              ...(res.output !== undefined && res.output.length > 0 ? { output: res.output } : {}),
              error: res.error ?? `SSH ${name} failed on ${client.target.host}.`,
            };
          }
          return {
            callId,
            success: true,
            output: res.output ?? '',
          };
        } catch (error) {
          const cancelled = options?.signal?.aborted === true;
          return {
            callId,
            success: false,
            ...(cancelled ? { cancelled: true } : {}),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    }, regOpts);
    installed.push(name);
  }
  return installed;
}
