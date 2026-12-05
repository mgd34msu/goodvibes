import { isIP } from 'node:net';

export type SshShimToolName = 'read' | 'write' | 'edit' | 'find' | 'exec';

export type SshShimControlMethod =
  | 'ping'
  | 'cancel'
  | 'pty_open'
  | 'pty_write'
  | 'pty_resize'
  | 'pty_close'
  | 'mcp_spawn'
  | 'mcp_send'
  | 'mcp_close';

export type SshShimMethod = SshShimToolName | SshShimControlMethod;

export interface SshToolShimRequest {
  readonly jsonrpc: '2.0';
  readonly id: string;
  readonly method: SshShimMethod;
  readonly params: Record<string, unknown>;
}

export interface SshToolShimResult {
  readonly output: string;
  readonly exitCode?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly targetId?: string | undefined;
  readonly ptyId?: string | undefined;
  readonly mcpId?: string | undefined;
  readonly pid?: number | undefined;
  readonly rows?: number | undefined;
  readonly cols?: number | undefined;
  readonly bytes?: number | undefined;
}

export interface SshToolShimResponse {
  readonly jsonrpc: '2.0';
  readonly id: string;
  readonly result?: SshToolShimResult | undefined;
  readonly error?: { readonly code: number; readonly message: string } | undefined;
}

export interface SshExecChunkNotification {
  readonly id: string;
  readonly stream: 'stdout' | 'stderr';
  readonly data: string;
  readonly cmdIndex?: number | undefined;
}

export interface SshPtyDataNotification {
  readonly ptyId: string;
  readonly data: string;
  readonly encoding?: string | undefined;
}

export interface SshPtyExitNotification {
  readonly ptyId: string;
  readonly exitCode: number | null;
}

export interface SshMcpMessageNotification {
  readonly mcpId: string;
  readonly message?: unknown | undefined;
  readonly raw?: string | undefined;
  readonly malformed?: boolean | undefined;
  readonly truncated?: boolean | undefined;
}

export interface SshMcpExitNotification {
  readonly mcpId: string;
  readonly exitCode: number | null;
  readonly stderr?: string | undefined;
}

export type SshShimNotification =
  | { readonly jsonrpc: '2.0'; readonly method: 'exec/chunk'; readonly params: SshExecChunkNotification }
  | { readonly jsonrpc: '2.0'; readonly method: 'pty/data'; readonly params: SshPtyDataNotification }
  | { readonly jsonrpc: '2.0'; readonly method: 'pty/exit'; readonly params: SshPtyExitNotification }
  | { readonly jsonrpc: '2.0'; readonly method: 'mcp/message'; readonly params: SshMcpMessageNotification }
  | { readonly jsonrpc: '2.0'; readonly method: 'mcp/exit'; readonly params: SshMcpExitNotification };

export type SshShimIncomingFrame =
  | { readonly kind: 'response'; readonly frame: SshToolShimResponse }
  | { readonly kind: 'notification'; readonly frame: SshShimNotification };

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

export interface SshPtyOpenOptions {
  readonly command?: string | undefined;
  readonly argv?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly rows?: number | undefined;
  readonly cols?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly onData?: ((chunk: string) => void) | undefined;
  readonly onExit?: ((exitCode: number | null) => void) | undefined;
}

export interface SshRemotePtyHandle {
  readonly ptyId: string;
  readonly pid: number;
  readonly rows: number;
  readonly cols: number;
  write(data: string | Uint8Array, signal?: AbortSignal): Promise<void>;
  resize(rows: number, cols: number, signal?: AbortSignal): Promise<void>;
  close(signal?: AbortSignal): Promise<void>;
  onData(listener: (chunk: string) => void): () => void;
  onExit(listener: (exitCode: number | null) => void): () => void;
}

export interface SshMcpSpawnOptions {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly maxLineBytes?: number | undefined;
  readonly onMessage?: ((notification: SshMcpMessageNotification) => void) | undefined;
  readonly onExit?: ((exitCode: number | null, stderr?: string) => void) | undefined;
}

export interface SshRemoteMcpHandle {
  readonly mcpId: string;
  readonly pid: number;
  send(message: Record<string, unknown> | string, signal?: AbortSignal): Promise<void>;
  close(signal?: AbortSignal): Promise<void>;
  onMessage(listener: (notification: SshMcpMessageNotification) => void): () => void;
  onExit(listener: (exitCode: number | null, stderr?: string) => void): () => void;
}

export interface SshSendRequestOptions {
  readonly id?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onChunk?: ((chunk: SshExecChunkNotification) => void) | undefined;
}

export interface SshStdioTransport {
  sendFrame(frame: string, signal?: AbortSignal): Promise<string>;
  sendRequest(
    method: SshShimMethod,
    params: Record<string, unknown>,
    options?: SshSendRequestOptions,
  ): Promise<SshToolShimResponse>;
  cancel(targetId: string, signal?: AbortSignal): Promise<boolean>;
  onNotification(listener: (notification: SshShimNotification) => void): () => void;
  openPty(options?: SshPtyOpenOptions, signal?: AbortSignal): Promise<SshRemotePtyHandle>;
  spawnMcp(options: SshMcpSpawnOptions, signal?: AbortSignal): Promise<SshRemoteMcpHandle>;
  ping(signal?: AbortSignal): Promise<void>;
  close(): void;
}

export interface SshStdioStreamAdapter {
  readonly label: string;
  readonly stdin: {
    write(chunk: string | Uint8Array): unknown;
    flush?(): unknown;
    end?(): unknown;
  };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly onClose?: (() => void) | undefined;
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

const KNOWN_NOTIFICATION_METHODS = new Set<string>([
  'exec/chunk',
  'pty/data',
  'pty/exit',
  'mcp/message',
  'mcp/exit',
]);

/** Decode either a JSON-RPC response frame or a progress/stream notification frame. */
export function decodeShimIncomingFrame(rawLine: string): SshShimIncomingFrame | null {
  const parsed = JSON.parse(rawLine.trim()) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || parsed['jsonrpc'] !== '2.0') {
    return null;
  }
  if (typeof parsed['id'] === 'string') {
    return { kind: 'response', frame: parsed as unknown as SshToolShimResponse };
  }
  const method = parsed['method'];
  if (typeof method === 'string' && KNOWN_NOTIFICATION_METHODS.has(method) && parsed['params'] && typeof parsed['params'] === 'object') {
    return { kind: 'notification', frame: parsed as unknown as SshShimNotification };
  }
  return null;
}

const CONTROL_OR_NUL_RE = /[\x00-\x1f\x7f]/;
const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
const SAFE_SSH_USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;

export function validateSshHost(rawHost: string, context: string): string {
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

export function validateSshUser(rawUser: string, context: string): string {
  if (!rawUser || CONTROL_OR_NUL_RE.test(rawUser) || /\s/.test(rawUser)) {
    throw new Error(`Invalid SSH user in "${context}": must not be empty or contain whitespace or control characters.`);
  }
  if (rawUser.startsWith('-') || !SAFE_SSH_USER_RE.test(rawUser)) {
    throw new Error(`Invalid SSH user "${rawUser}": contains disallowed characters.`);
  }
  return rawUser;
}

export function validateSshPort(port: number, context: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SSH port "${port}" in "${context}": expected integer 1..65535.`);
  }
  return port;
}

export function validateRemoteCwd(rawCwd: string, context: string): string {
  if (!rawCwd || CONTROL_OR_NUL_RE.test(rawCwd)) {
    throw new Error(`Invalid SSH remote working directory in "${context}": must not be empty or contain NUL or control characters.`);
  }
  return rawCwd;
}

export function posixSingleQuote(value: string): string {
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
    const colonIdx2 = rest.indexOf(':');
    if (colonIdx2 === -1) {
      host = validateSshHost(rest, raw);
    } else {
      host = validateSshHost(rest.slice(0, colonIdx2), raw);
      parseTrailingPortAndCwd(rest.slice(colonIdx2 + 1));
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
 * Self-bootstrapping zero-install Python3 multiplexed JSON-RPC 2.0 tool shim
 * executed over SSH stdio. Supports:
 *  - Concurrent worker-thread dispatch keyed by JSON-RPC `id` (zero head-of-line blocking)
 *  - Thread-safe serialized stdout framing (`threading.Lock`)
 *  - Batched & single-item `read`, `write`, `edit`, `find`, `exec`
 *  - Incremental streaming `exec/chunk` notifications with strict output byte caps
 *  - Remote process-group `cancel` RPC (`start_new_session=True`, `os.killpg` SIGTERM -> SIGKILL)
 *  - Real remote PTY allocation (`pty_open`, `pty_write`, `pty_resize`, `pty_close`)
 *  - Remote stdio MCP server forwarding (`mcp_spawn`, `mcp_send`, `mcp_close`)
 *  - Full security invariants (`ping`, `.goodvibes` protection, `O_NOFOLLOW`, atomic rollback)
 */
const BLOCKED_REMOTE_ENV_KEYS = new Set<string>([
  'BASH_ENV',
  'ENV',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'NODE_OPTIONS',
  'GCONV_PATH',
  'LOCPATH',
  'GETCONF_DIR',
  'HOSTALIASES',
  'RES_OPTIONS',
  'NLSPATH',
  'GLIBC_TUNABLES',
  'RESOLV_HOST_CONF',
  'LOCALDOMAIN',
  'TZDIR',
]);

/**
 * Strip dynamic-linker and runtime code-injection environment variables from
 * caller-supplied env maps before forwarding over SSH.
 */
export function sanitizeRemoteEnv(
  env: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> | undefined {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith('LD_') || upper.startsWith('DYLD_') || BLOCKED_REMOTE_ENV_KEYS.has(upper)) {
      continue;
    }
    if (value !== undefined && value !== null) {
      cleaned[key] = String(value);
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/**
 * Validate `openPty` launch options so `command` and `argv` cannot both be set
 * (preventing authorization/execution divergence between local gate and remote shim).
 */
export function validatePtyOpenOptions(options?: SshPtyOpenOptions): void {
  if (!options) return;
  if (options.command !== undefined && options.argv !== undefined) {
    throw new Error('openPty accepts either command or argv, not both.');
  }
  if (options.argv !== undefined && options.argv.length === 0) {
    throw new Error('openPty argv must be a non-empty array.');
  }
}

const REMOTE_SHIM_PYTHON = [
  'import base64,codecs,concurrent.futures,fcntl,fnmatch,glob,json,os,pty,queue,re,select,shutil,signal,struct,subprocess,sys,termios,threading,time',
  'MAX_READ_BYTES=2*1024*1024',
  'MAX_EXEC_TIMEOUT=120.0',
  'DEFAULT_MAX_EXEC_OUTPUT=1024*1024',
  'MAX_EXEC_OUTPUT_LIMIT=16*1024*1024',
  'DEFAULT_MCP_MAX_LINE=4*1024*1024',
  'MAX_SESSION_QUEUE=256',
  'MAX_IN_LINE=32*1024*1024',
  'BASE_CWD=os.getcwd()',
  'STDOUT_LOCK=threading.Lock()',
  'ACTIVE_LOCK=threading.Lock()',
  'ACTIVE_REQS={}',
  'PTY_LOCK=threading.Lock()',
  'PTYS={}',
  'PTY_SEQ=0',
  'MCP_LOCK=threading.Lock()',
  'MCPS={}',
  'MCP_SEQ=0',
  'EXEC_POOL=concurrent.futures.ThreadPoolExecutor(max_workers=64)',
  'CTRL_POOL=concurrent.futures.ThreadPoolExecutor(max_workers=16)',
  'BLOCKED_ENV_KEYS=frozenset(("BASH_ENV","ENV","PYTHONSTARTUP","PYTHONPATH","NODE_OPTIONS","GCONV_PATH","LOCPATH","GETCONF_DIR","HOSTALIASES","RES_OPTIONS","NLSPATH","GLIBC_TUNABLES","RESOLV_HOST_CONF","LOCALDOMAIN","TZDIR"))',
  'def is_blocked_env(k):',
  ' ku=k.upper()',
  ' return ku.startswith("LD_") or ku.startswith("DYLD_") or ku in BLOCKED_ENV_KEYS',
  'def apply_extra_env(base_env,extra):',
  ' if not isinstance(extra,dict): return base_env',
  ' for k,v in extra.items():',
  '  ks=str(k)',
  '  if not ks or is_blocked_env(ks): continue',
  '  base_env[ks]=str(v)',
  ' return base_env',
  'def emit(obj):',
  ' line=json.dumps(obj,separators=(",",":"))+"\\n"',
  ' with STDOUT_LOCK:',
  '  try:',
  '   sys.stdout.write(line); sys.stdout.flush()',
  '  except OSError: pass',
  'def emit_notif(method,params):',
  ' emit({"jsonrpc":"2.0","method":method,"params":params})',
  'def emit_res(req_id,out):',
  ' emit({"jsonrpc":"2.0","id":req_id,"result":out})',
  'def emit_err(req_id,code,msg):',
  ' emit({"jsonrpc":"2.0","id":req_id,"error":{"code":code,"message":str(msg)}})',
  'def make_proc_guard(proc):',
  ' return {"proc":proc,"lock":threading.Lock(),"reaped":False,"rc":None,"wake":threading.Event()}',
  'def poll_pg(pg):',
  ' with pg["lock"]:',
  '  if pg["reaped"]: return pg["rc"]',
  '  rc=pg["proc"].poll()',
  '  if rc is not None:',
  '   pg["reaped"]=True; pg["rc"]=rc',
  '  return rc',
  'def signal_pg(pg,sig):',
  ' if pg is None: return False',
  ' with pg["lock"]:',
  '  if pg["reaped"]: return False',
  '  rc=pg["proc"].poll()',
  '  if rc is not None:',
  '   pg["reaped"]=True; pg["rc"]=rc',
  '   return False',
  '  try: os.killpg(pg["proc"].pid,sig)',
  '  except ProcessLookupError:',
  '   rc=pg["proc"].poll()',
  '   if rc is not None: pg["reaped"]=True; pg["rc"]=rc',
  '   return False',
  '  except OSError:',
  '   if sig in (signal.SIGTERM,signal.SIGKILL):',
  '    try:',
  '     if sig==signal.SIGTERM: pg["proc"].terminate()',
  '     else: pg["proc"].kill()',
  '    except OSError: pass',
  '  return True',
  'def wait_pg(pg,timeout=None):',
  ' deadline=None if timeout is None else time.monotonic()+timeout',
  ' step=0.001',
  ' while True:',
  '  pg["wake"].clear()',
  '  rc=poll_pg(pg)',
  '  if rc is not None: return rc',
  '  if deadline is not None:',
  '   rem=deadline-time.monotonic()',
  '   if rem<=0: return None',
  '   w=min(step,rem)',
  '  else: w=step',
  '  pg["wake"].wait(w)',
  '  step=min(step*2,0.02)',
  'def pg_has_live_members(pgid):',
  ' try: os.killpg(pgid,0); return True',
  ' except ProcessLookupError: return False',
  ' except PermissionError: return True',
  ' except OSError: return False',
  'def kill_pg(pg,grace=0.25):',
  ' if pg is None: return False',
  ' pgid=pg["proc"].pid',
  ' signaled=signal_pg(pg,signal.SIGTERM)',
  ' if not signaled:',
  '  try: os.killpg(pgid,signal.SIGTERM); signaled=True',
  '  except OSError: pass',
  ' if not signaled: return False',
  ' pg["wake"].set()',
  ' deadline=time.monotonic()+grace',
  ' while time.monotonic()<deadline:',
  '  if poll_pg(pg) is not None and not pg_has_live_members(pgid):',
  '   pg["wake"].set(); return True',
  '  time.sleep(0.01)',
  ' if poll_pg(pg) is None or pg_has_live_members(pgid):',
  '  signal_pg(pg,signal.SIGKILL)',
  '  try: os.killpg(pgid,signal.SIGKILL)',
  '  except OSError: pass',
  '  reap_deadline=time.monotonic()+0.5',
  '  while time.monotonic()<reap_deadline:',
  '   if poll_pg(pg) is not None and not pg_has_live_members(pgid): break',
  '   time.sleep(0.01)',
  ' pg["wake"].set()',
  ' return True',
  'def close_session_queue(q,err_msg):',
  ' while True:',
  '  try: q.put_nowait(None); return',
  '  except queue.Full:',
  '   try: dropped=q.get_nowait()',
  '   except queue.Empty: continue',
  '   if dropped is not None: emit_err(dropped[0],-32000,err_msg)',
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
  ' with open(full,"rb") as f:',
  '  st=os.fstat(f.fileno())',
  '  if st.st_size>MAX_READ_BYTES: raise ValueError(f"File too large to edit ({st.st_size} bytes; limit {MAX_READ_BYTES} bytes): {pt}")',
  '  raw_eb=f.read(MAX_READ_BYTES+1)',
  ' if len(raw_eb)>MAX_READ_BYTES: raise ValueError(f"File too large to edit (exceeds {MAX_READ_BYTES} bytes): {pt}")',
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
  'def clamp_max_output(val):',
  ' if isinstance(val,(int,float)) and not isinstance(val,bool) and val>0:',
  '  return max(64,min(int(val),MAX_EXEC_OUTPUT_LIMIT))',
  ' return DEFAULT_MAX_EXEC_OUTPUT',
  'def run_one_cmd(cmd_str,cmd_cwd,timeout_ms,extra_env,expect_obj,req_id="",stream_chunks=True,budget=None,active_entry=None,cmd_index=None):',
  ' if not isinstance(cmd_str,str) or not cmd_str.strip(): raise ValueError("Empty command")',
  ' check_gv_path(cmd_cwd,True,False)',
  ' if active_entry is not None and active_entry["cancel"].is_set():',
  '  return {"cmd":cmd_str,"exit_code":130,"stdout":"","stderr":"","cancelled":True,"success":False}',
  ' t_sec=MAX_EXEC_TIMEOUT',
  ' if isinstance(timeout_ms,(int,float)) and timeout_ms>0:',
  '  t_sec=min(max(float(timeout_ms)/1000.0,0.1),MAX_EXEC_TIMEOUT)',
  ' env_map=None',
  ' if isinstance(extra_env,dict) and extra_env:',
  '  filtered={str(k):str(v) for k,v in extra_env.items() if str(k) and not is_blocked_env(str(k))}',
  '  if filtered:',
  '   env_map=dict(os.environ)',
  '   env_map.update(filtered)',
  ' if budget is None: budget={"cap":DEFAULT_MAX_EXEC_OUTPUT,"used":0,"truncated":False,"lock":threading.Lock()}',
  ' if active_entry is not None and active_entry["cancel"].is_set():',
  '  return {"cmd":cmd_str,"exit_code":130,"stdout":"","stderr":"","cancelled":True,"success":False}',
  ' proc=subprocess.Popen(cmd_str,shell=True,cwd=cmd_cwd,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env_map,start_new_session=True)',
  ' pg=make_proc_guard(proc)',
  ' if active_entry is not None:',
  '  with ACTIVE_LOCK:',
  '   active_entry["proc"]=pg',
  '   already_cancelled=active_entry["cancel"].is_set()',
  '  if already_cancelled: kill_pg(pg)',
  ' out_parts=[]; err_parts=[]',
  ' def pump(pipe,stream_name,sink):',
  '  dec=codecs.getincrementaldecoder("utf-8")(errors="replace")',
  '  fd=pipe.fileno()',
  '  try:',
  '   while True:',
  '    try: raw_b=os.read(fd,4096)',
  '    except OSError: break',
  '    if not raw_b: break',
  '    with budget["lock"]:',
  '     rem=budget["cap"]-budget["used"]',
  '     if rem>0:',
  '      take=raw_b[:rem]',
  '      if len(raw_b)>rem: budget["truncated"]=True',
  '      budget["used"]+=len(take)',
  '     else:',
  '      take=b""; budget["truncated"]=True',
  '    if take:',
  '     txt=dec.decode(take,False)',
  '     if txt:',
  '      sink.append(txt)',
  '      if stream_chunks and req_id:',
  '       payload={"id":req_id,"stream":stream_name,"data":txt}',
  '       if cmd_index is not None: payload["cmdIndex"]=cmd_index',
  '       emit_notif("exec/chunk",payload)',
  '   tail=dec.decode(b"",True)',
  '   if tail:',
  '    sink.append(tail)',
  '    if stream_chunks and req_id:',
  '     payload={"id":req_id,"stream":stream_name,"data":tail}',
  '     if cmd_index is not None: payload["cmdIndex"]=cmd_index',
  '     emit_notif("exec/chunk",payload)',
  '  finally:',
  '   try: pipe.close()',
  '   except OSError: pass',
  '   pg["wake"].set()',
  ' t_out=threading.Thread(target=pump,args=(proc.stdout,"stdout",out_parts),daemon=True)',
  ' t_err=threading.Thread(target=pump,args=(proc.stderr,"stderr",err_parts),daemon=True)',
  ' t_out.start(); t_err.start()',
  ' timed_out=False',
  ' try:',
  '  rc=wait_pg(pg,t_sec)',
  '  if rc is None:',
  '   timed_out=True',
  '   kill_pg(pg)',
  '   rc=wait_pg(pg,1.0)',
  '   if rc is None: rc=124',
  '  elif active_entry is not None and active_entry["cancel"].is_set() and pg_has_live_members(pg["proc"].pid):',
  '   kill_pg(pg)',
  ' finally:',
  '  if active_entry is not None:',
  '   with ACTIVE_LOCK:',
  '    if active_entry.get("proc") is pg: active_entry["proc"]=None',
  ' t_out.join(timeout=2.0); t_err.join(timeout=2.0)',
  ' cancelled=bool(active_entry is not None and active_entry["cancel"].is_set())',
  ' so="".join(out_parts); se="".join(err_parts)',
  ' if timed_out:',
  '  res={"cmd":cmd_str,"exit_code":124,"stdout":so,"stderr":se,"timed_out":True,"success":False}',
  ' elif cancelled:',
  '  res={"cmd":cmd_str,"exit_code":130 if rc==0 else rc,"stdout":so,"stderr":se,"cancelled":True,"success":False}',
  ' else:',
  '  res={"cmd":cmd_str,"exit_code":rc,"stdout":so,"stderr":se,"success":rc==0}',
  ' if budget["truncated"]: res["truncated"]=True',
  ' if isinstance(expect_obj,dict) and not res.get("timed_out") and not res.get("cancelled"):',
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
  'def set_winsize(fd,rows,cols):',
  ' r=max(1,min(int(rows),2000)); c=max(1,min(int(cols),2000))',
  ' fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",r,c,0,0))',
  ' return r,c',
  'def pty_release_fd(sess):',
  ' with sess["lock"]:',
  '  sess["refs"]-=1',
  '  if sess["refs"]<=0 and not sess["fd_closed"]:',
  '   sess["fd_closed"]=True',
  '   try: os.close(sess["master_fd"])',
  '   except OSError: pass',
  'def pty_writer(sess):',
  ' q=sess["q"]',
  ' try:',
  '  while True:',
  '   item=q.get()',
  '   if item is None: break',
  '   w_req_id,data_b=item',
  '   try:',
  '    with sess["lock"]:',
  '     if sess["closed"] or sess["fd_closed"]: raise OSError("PTY session is closed")',
  '     fd=sess["master_fd"]',
  '    mv=memoryview(data_b); written=0',
  '    while written<len(data_b):',
  '     n=os.write(fd,mv[written:])',
  '     if n<=0: raise OSError("Short write to PTY")',
  '     written+=n',
  '    emit_res(w_req_id,{"output":"ok","ptyId":sess["id"],"bytes":written})',
  '   except Exception as we:',
  '    emit_err(w_req_id,-32000,str(we))',
  '  while True:',
  '   try: rem=q.get_nowait()',
  '   except queue.Empty: break',
  '   if rem is not None: emit_err(rem[0],-32000,"PTY session closed")',
  ' finally:',
  '  pty_release_fd(sess)',
  'def pty_reader(sess):',
  ' dec=codecs.getincrementaldecoder("utf-8")(errors="replace")',
  ' fd=sess["master_fd"]; pid_id=sess["id"]; pg=sess["pg"]',
  ' try:',
  '  while True:',
  '   try: raw_b=os.read(fd,4096)',
  '   except OSError: break',
  '   if not raw_b: break',
  '   txt=dec.decode(raw_b,False)',
  '   if txt: emit_notif("pty/data",{"ptyId":pid_id,"data":txt,"encoding":"utf-8"})',
  '  tail=dec.decode(b"",True)',
  '  if tail: emit_notif("pty/data",{"ptyId":pid_id,"data":tail,"encoding":"utf-8"})',
  ' finally:',
  '  rc=wait_pg(pg,2.0)',
  '  if rc is None:',
  '   kill_pg(pg)',
  '   rc=wait_pg(pg,1.0)',
  '  with sess["lock"]: sess["closed"]=True',
  '  close_session_queue(sess["q"],"PTY session closed")',
  '  pty_release_fd(sess)',
  '  with PTY_LOCK: PTYS.pop(pid_id,None)',
  '  emit_notif("pty/exit",{"ptyId":pid_id,"exitCode":rc})',
  'def mcp_writer(sess):',
  ' q=sess["q"]; proc=sess["proc"]',
  ' try:',
  '  while True:',
  '   item=q.get()',
  '   if item is None: break',
  '   w_req_id,line_b=item',
  '   try:',
  '    if sess["closed"] or proc.stdin is None or proc.stdin.closed: raise OSError("MCP session is closed")',
  '    proc.stdin.write(line_b); proc.stdin.flush()',
  '    emit_res(w_req_id,{"output":"sent","mcpId":sess["id"]})',
  '   except Exception as we:',
  '    emit_err(w_req_id,-32000,str(we))',
  ' finally:',
  '  try:',
  '   if proc.stdin is not None and not proc.stdin.closed: proc.stdin.close()',
  '  except OSError: pass',
  '  while True:',
  '   try: rem=q.get_nowait()',
  '   except queue.Empty: break',
  '   if rem is not None: emit_err(rem[0],-32000,"MCP session closed")',
  'def mcp_stderr_reader(sess):',
  ' buf=bytearray(); cap=16*1024; pipe=sess["proc"].stderr',
  ' try:',
  '  while True:',
  '   chunk=pipe.read(4096)',
  '   if not chunk: break',
  '   buf.extend(chunk)',
  '   if len(buf)>cap: del buf[:len(buf)-cap]',
  ' except OSError: pass',
  ' finally:',
  '  try: pipe.close()',
  '  except OSError: pass',
  '  sess["stderr_tail"]=bytes(buf).decode("utf-8",errors="replace")',
  'def mcp_stdout_reader(sess):',
  ' proc=sess["proc"]; mid=sess["id"]; max_ln=sess["max_line"]; pg=sess["pg"]',
  ' try:',
  '  while True:',
  '   raw_ln=proc.stdout.readline(max_ln+1)',
  '   if not raw_ln: break',
  '   over=len(raw_ln)>max_ln and not raw_ln.endswith((b"\\n",b"\\r"))',
  '   if over:',
  '    raw_ln=raw_ln[:max_ln]',
  '    while True:',
  '     disc=proc.stdout.readline(65536)',
  '     if not disc or disc.endswith((b"\\n",b"\\r")): break',
  '   txt=raw_ln.decode("utf-8",errors="replace").strip()',
  '   if not txt: continue',
  '   if over:',
  '    emit_notif("mcp/message",{"mcpId":mid,"raw":txt,"malformed":True,"truncated":True})',
  '    continue',
  '   try:',
  '    msg=json.loads(txt)',
  '    emit_notif("mcp/message",{"mcpId":mid,"message":msg})',
  '   except Exception:',
  '    emit_notif("mcp/message",{"mcpId":mid,"raw":txt,"malformed":True})',
  ' except OSError: pass',
  ' finally:',
  '  try: proc.stdout.close()',
  '  except OSError: pass',
  '  sess["closed"]=True',
  '  close_session_queue(sess["q"],"MCP session closed")',
  '  rc=wait_pg(pg,2.0)',
  '  if rc is None:',
  '   kill_pg(pg)',
  '   rc=wait_pg(pg,1.0)',
  '  sess["err_thread"].join(timeout=1.0)',
  '  with MCP_LOCK: MCPS.pop(mid,None)',
  '  payload={"mcpId":mid,"exitCode":rc}',
  '  if sess.get("stderr_tail"): payload["stderr"]=sess["stderr_tail"]',
  '  emit_notif("mcp/exit",payload)',
  'def handle_tool(req_id,m,p,active_entry):',
  '  try:',
  '   raw_cwd=p.get("cwd")',
  '   if raw_cwd is None or raw_cwd=="": cwd=BASE_CWD',
  '   elif isinstance(raw_cwd,str) and raw_cwd.strip(): cwd=rp(raw_cwd,BASE_CWD)',
  '   else: raise ValueError("Invalid cwd")',
  '   if m=="read":',
  '    if isinstance(p.get("files"),list):',
  '     oo=p.get("output") if isinstance(p.get("output"),dict) else {}',
  '     ln=bool(oo.get("include_line_numbers",True))',
  '     mp=oo.get("max_per_item")',
  '     items=[]; ok_cnt=0',
  '     for it in p["files"]:',
  '      it_d=it if isinstance(it,dict) else {}',
  '      pt=str(it_d.get("path") or "")',
  '      try:',
  '       items.append(read_one(pt,cwd,it_d.get("range"),bool(it_d.get("force_text")),ln,mp)); ok_cnt+=1',
  '      except Exception as ie:',
  '       items.append({"path":pt,"error":str(ie)})',
  '     out={"output":json.dumps({"files":items,"summary":{"total":len(items),"read":ok_cnt,"failed":len(items)-ok_cnt}})}',
  '     if len(items)>0 and ok_cnt==0: out["exitCode"]=1',
  '    else:',
  '     pt=str(p.get("path") or p.get("file_path") or "")',
  '     r1=read_one(pt,cwd,p.get("range"),bool(p.get("force_text")),False,None)',
  '     out={"output":r1["content"]}',
  '   elif m=="write":',
  '    dry=bool(p.get("dry_run"))',
  '    VALID_WRITE_MODES=("overwrite","fail_if_exists","backup","append")',
  '    def write_nofollow(full,mode,bts):',
  '     check_gv_path(full,False,True)',
  '     if os.path.islink(full): raise PermissionError(f"Refusing to write through symlink: {full}")',
  '     os.makedirs(os.path.dirname(full) or ".",exist_ok=True)',
  '     if mode=="backup" and os.path.exists(full):',
  '      bak=full+".bak"; check_gv_path(bak,False,True)',
  '      if os.path.islink(bak): raise PermissionError("Refusing to write backup through symlink")',
  '      with open(full,"rb") as sf:',
  '       fd_b=os.open(bak,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|getattr(os,"O_NOFOLLOW",0),0o600)',
  '       try: df=os.fdopen(fd_b,"wb")',
  '       except Exception:',
  '        try: os.close(fd_b)',
  '        except OSError: pass',
  '        raise',
  '       with df: shutil.copyfileobj(sf,df)',
  '     nfl=getattr(os,"O_NOFOLLOW",0)',
  '     if mode=="fail_if_exists": flags=os.O_WRONLY|os.O_CREAT|os.O_EXCL|nfl',
  '     elif mode=="append": flags=os.O_WRONLY|os.O_CREAT|os.O_APPEND|nfl',
  '     else: flags=os.O_WRONLY|os.O_CREAT|os.O_TRUNC|nfl',
  '     fd_w=os.open(full,flags,0o644)',
  '     try: f=os.fdopen(fd_w,"wb")',
  '     except Exception:',
  '      try: os.close(fd_w)',
  '      except OSError: pass',
  '      raise',
  '     with f: f.write(bts)',
  '    if isinstance(p.get("files"),list):',
  '     tx=(p.get("transaction") or {}).get("mode","none") if isinstance(p.get("transaction"),dict) else "none"',
  '     planned=[]; results=[]; failed=0; planned_paths=set()',
  '     for it in p["files"]:',
  '      it_d=it if isinstance(it,dict) else {}',
  '      pt=str(it_d.get("path") or it_d.get("file_path") or "")',
  '      try:',
  '       full=rp(pt,cwd); check_gv_path(full,False,True); mode=str(it_d.get("mode") or "fail_if_exists")',
  '       if mode not in VALID_WRITE_MODES: raise ValueError(f"Unsupported write mode: {mode}")',
  '       if os.path.isdir(full): raise IsADirectoryError(f"Path is a directory: {pt}")',
  '       if os.path.islink(full): raise PermissionError(f"Refusing to write through symlink: {pt}")',
  '       if mode=="fail_if_exists" and (os.path.lexists(full) or full in planned_paths): raise FileExistsError(f"File already exists: {pt}")',
  '       if mode=="backup": check_gv_path(full+".bak",False,True)',
  '       bts=write_bytes_of(it_d)',
  '       planned.append((pt,full,mode,bts)); planned_paths.add(full)',
  '      except Exception as ie:',
  '       failed+=1; results.append({"path":pt,"ok":False,"error":str(ie)})',
  '     if tx=="atomic" and failed>0:',
  '      out={"output":json.dumps({"files":results,"rolled_back":True}),"exitCode":1}',
  '     else:',
  '      written_snapshots=[]; rolled_back=False',
  '      for pt,full,mode,bts in planned:',
  '       try:',
  '        if not dry:',
  '         if tx=="atomic":',
  '          if mode=="backup":',
  '           bak=full+".bak"; bak_existed=os.path.lexists(bak); bak_prev=None',
  '           if bak_existed and os.path.isfile(bak) and not os.path.islink(bak):',
  '            with open(bak,"rb") as bf: bak_prev=bf.read()',
  '           written_snapshots.append((bak,bak_existed,bak_prev))',
  '          existed=os.path.lexists(full); prev_bytes=None',
  '          if existed and os.path.isfile(full) and not os.path.islink(full):',
  '           with open(full,"rb") as pf: prev_bytes=pf.read()',
  '          written_snapshots.append((full,existed,prev_bytes))',
  '         write_nofollow(full,mode,bts)',
  '        results.append({"path":pt,"ok":True,"bytes":len(bts),"dry_run":dry})',
  '       except Exception as ie:',
  '        failed+=1; results.append({"path":pt,"ok":False,"error":str(ie)})',
  '        if tx=="atomic" and not dry:',
  '         rolled_back=True',
  '         for r_full,r_existed,r_prev in reversed(written_snapshots):',
  '          try:',
  '           if r_existed and r_prev is not None: write_nofollow(r_full,"overwrite",r_prev)',
  '           elif not r_existed and os.path.lexists(r_full) and not os.path.islink(r_full): os.unlink(r_full)',
  '          except Exception: pass',
  '         break',
  '      out={"output":json.dumps({"files":results,**({"rolled_back":True} if rolled_back else {})})}',
  '      if failed>0: out["exitCode"]=1',
  '    else:',
  '     pt=str(p.get("path") or p.get("file_path") or "")',
  '     full=rp(pt,cwd); check_gv_path(full,False,True); mode=str(p.get("mode") or "overwrite")',
  '     if mode not in VALID_WRITE_MODES: raise ValueError(f"Unsupported write mode: {mode}")',
  '     if os.path.isdir(full): raise IsADirectoryError(f"Path is a directory: {pt}")',
  '     if os.path.islink(full): raise PermissionError(f"Refusing to write through symlink: {pt}")',
  '     if mode=="fail_if_exists" and os.path.lexists(full): raise FileExistsError(f"File already exists: {pt}")',
  '     bts=write_bytes_of(p)',
  '     if not dry: write_nofollow(full,mode,bts)',
  '     out={"output":f"Wrote {full}"}',
  '   elif m=="edit":',
  '    dry=bool(p.get("dry_run"))',
  '    def edit_write_nofollow(full,text_val):',
  '     check_gv_path(full,False,True)',
  '     if os.path.islink(full): raise PermissionError(f"Refusing to edit through symlink: {full}")',
  '     fd_e=os.open(full,os.O_WRONLY|os.O_TRUNC|getattr(os,"O_NOFOLLOW",0),0o644)',
  '     try: f=os.fdopen(fd_e,"wb")',
  '     except Exception:',
  '      try: os.close(fd_e)',
  '      except OSError: pass',
  '      raise',
  '     with f: f.write(text_val.encode("utf-8"))',
  '    if isinstance(p.get("edits"),list):',
  '     tx=(p.get("transaction") or {}).get("mode","atomic") if isinstance(p.get("transaction"),dict) else "atomic"',
  '     staged={}; originals={}; dirty=[]; dirty_set=set(); results=[]; failed=0',
  '     for it in p["edits"]:',
  '      it_d=it if isinstance(it,dict) else {}',
  '      pt=str(it_d.get("path") or it_d.get("file_path") or "")',
  '      try:',
  '       full=rp(pt,cwd); check_gv_path(full,False,True)',
  '       if full not in staged:',
  '        orig_txt=read_utf8_edit(full,pt)',
  '        staged[full]=orig_txt; originals[full]=orig_txt',
  '       old=dec_field(it_d,("find","oldText","old_string"),"find_base64",True)',
  '       new=dec_field(it_d,("replace","newText","new_string"),"replace_base64",True)',
  '       occ=it_d.get("occurrence") if it_d.get("occurrence") is not None else ("all" if it_d.get("replace_all") is True else None)',
  '       updated,repl=apply_edit(staged[full],old,new,occ,True)',
  '       staged[full]=updated',
  '       if full not in dirty_set: dirty_set.add(full); dirty.append(full)',
  '       results.append({"path":pt,"status":"applied","replacements":repl})',
  '      except Exception as ie:',
  '       failed+=1; results.append({"path":pt,"status":"failed","error":str(ie)})',
  '     if tx=="atomic" and failed>0:',
  '      out={"output":json.dumps({"edits":results,"rolled_back":True}),"exitCode":1}',
  '     else:',
  '      rolled_back=False',
  '      if not dry:',
  '       written_edits=[]',
  '       for full in dirty:',
  '        try:',
  '         if tx=="atomic": written_edits.append(full)',
  '         edit_write_nofollow(full,staged[full])',
  '        except Exception as we:',
  '         failed+=1; results.append({"path":full,"status":"failed","error":str(we)})',
  '         if tx=="atomic":',
  '          rolled_back=True',
  '          for r_full in reversed(written_edits):',
  '           try: edit_write_nofollow(r_full,originals[r_full])',
  '           except Exception: pass',
  '          break',
  '      out={"output":json.dumps({"edits":results,**({"rolled_back":True} if rolled_back else {})})}',
  '      if failed>0: out["exitCode"]=1',
  '    else:',
  '     pt=str(p.get("path") or p.get("file_path") or "")',
  '     full=rp(pt,cwd); check_gv_path(full,False,True)',
  '     data=read_utf8_edit(full,pt)',
  '     old=dec_field(p,("find","oldText","old_string"),"find_base64",True)',
  '     new=dec_field(p,("replace","newText","new_string"),"replace_base64",True)',
  '     occ=p.get("occurrence") if p.get("occurrence") is not None else ("all" if p.get("replace_all") is True else None)',
  '     updated,_=apply_edit(data,old,new,occ,False)',
  '     if not dry: edit_write_nofollow(full,updated)',
  '     out={"output":f"Edited {full}"}',
  '   elif m=="find":',
  '    if isinstance(p.get("queries"),list):',
  '     oo=p.get("output") if isinstance(p.get("output"),dict) else {}',
  '     max_res=min(int(oo.get("max_results") or 100),500)',
  '     max_m=min(int(oo.get("max_total_matches") or 100),500)',
  '     qres={}',
  '     for q in p["queries"]:',
  '      qd=q if isinstance(q,dict) else {}',
  '      qid=str(qd.get("id") or "q"); qmode=str(qd.get("mode") or "files")',
  '      qroot=rp(str(qd["path"]),cwd) if qd.get("path") else cwd',
  '      check_gv_path(qroot,True,False)',
  '      inc_h=bool(qd.get("include_hidden")); fl=bool(qd.get("follow_symlinks"))',
  '      ex=qd.get("exclude") if isinstance(qd.get("exclude"),list) else []',
  '      all_f=walk_files(qroot,inc_h,fl,ex)',
  '      if qmode=="files":',
  '       pats=qd.get("patterns") if isinstance(qd.get("patterns"),list) and qd.get("patterns") else ["*"]',
  '       min_s=qd.get("min_size"); max_s=qd.get("max_size")',
  '       matched=[]',
  '       for rel,full in all_f:',
  '        if not any(match_glob(rel,pt) for pt in pats): continue',
  '        if isinstance(min_s,int) or isinstance(max_s,int):',
  '         try: sz=os.path.getsize(full)',
  '         except OSError: continue',
  '         if isinstance(min_s,int) and sz<min_s: continue',
  '         if isinstance(max_s,int) and sz>max_s: continue',
  '        matched.append(rel)',
  '       qres[qid]={"mode":"files","files":matched[:max_res],"total":len(matched)}',
  '      else:',
  '       raw_pat=dec_field(qd,("pattern","symbol","query"),"pattern_base64",False) or ""',
  '       if not raw_pat: qres[qid]={"mode":qmode,"matches":[],"total":0}; continue',
  '       if qd.get("whole_word"): raw_pat=r"\\b(?:"+raw_pat+r")\\b"',
  '       flags=0 if qd.get("case_sensitive",True) else re.IGNORECASE',
  '       rx=re.compile(raw_pat,flags)',
  '       fglob=str(qd.get("glob") or "")',
  '       found=[]',
  '       for rel,full in all_f:',
  '        if fglob and not match_glob(rel,fglob): continue',
  '        try:',
  '         if os.path.getsize(full)>MAX_READ_BYTES: continue',
  '         with open(full,"rb") as f: raw_b=f.read(MAX_READ_BYTES)',
  '         if b"\\x00" in raw_b[:8192]: continue',
  '         for ln_no,line in enumerate(raw_b.decode("utf-8",errors="replace").splitlines(),1):',
  '          if rx.search(line):',
  '           found.append({"file":rel,"line":ln_no,"text":line[:400]})',
  '           if len(found)>=max_m: break',
  '        except OSError: continue',
  '        if len(found)>=max_m: break',
  '       qres[qid]={"mode":qmode,"matches":found,"total":len(found)}',
  '     out={"output":json.dumps({"results":qres})}',
  '    else:',
  '     base=rp(str(p["path"]),cwd) if p.get("path") else cwd',
  '     check_gv_path(base,True,False)',
  '     pat=str(p.get("pattern") or p.get("glob") or "*")',
  '     if os.path.isfile(base):',
  '      matches=[base] if (not is_prot_gv(base) and not is_prot_gv(os.path.realpath(base)) and match_glob(os.path.basename(base),pat)) else []',
  '     else:',
  '      matches=[m for m in sorted(glob.glob(os.path.join(base,pat),recursive=True)) if not is_prot_gv(m) and not is_prot_gv(os.path.realpath(m))][:500]',
  '     out={"output":"\\n".join(matches)}',
  '   elif m=="exec":',
  '    stream_chunks=p.get("stream",True) is not False',
  '    cap=clamp_max_output(p.get("max_output_bytes"))',
  '    budget={"cap":cap,"used":0,"truncated":False,"lock":threading.Lock()}',
  '    if isinstance(p.get("commands"),list):',
  '     top_cwd=rp(str(p["working_dir"]),cwd) if p.get("working_dir") else cwd',
  '     check_gv_path(top_cwd,True,False)',
  '     top_to=p.get("timeout_ms")',
  '     stop_err=bool(p.get("stop_on_error") or p.get("fail_fast"))',
  '     results=[]; halted=False; overall_exit=0; was_cancelled=False',
  '     for idx,it in enumerate(p["commands"]):',
  '      it_d=it if isinstance(it,dict) else {}',
  '      cmd_s=dec_field(it_d,("cmd","command"),"cmd_base64",False) or ""',
  '      if halted or (active_entry is not None and active_entry["cancel"].is_set()):',
  '       was_cancelled=was_cancelled or (active_entry is not None and active_entry["cancel"].is_set())',
  '       results.append({"cmd":cmd_s,"skipped":True,"success":False}); continue',
  '      c_dir=rp(str(it_d.get("working_dir") or it_d.get("cwd")),top_cwd) if (it_d.get("working_dir") or it_d.get("cwd")) else top_cwd',
  '      c_to=it_d.get("timeout_ms") if it_d.get("timeout_ms") is not None else top_to',
  '      r=run_one_cmd(cmd_s,c_dir,c_to,it_d.get("env"),it_d.get("expect"),req_id,stream_chunks,budget,active_entry,idx)',
  '      results.append(r)',
  '      if r.get("cancelled"): was_cancelled=True; halted=True',
  '      if not r.get("success"):',
  '       if overall_exit==0: overall_exit=r["exit_code"] if r.get("exit_code") else 1',
  '       if stop_err: halted=True',
  '     out={"output":json.dumps({"commands":results}),"exitCode":overall_exit}',
  '     if budget["truncated"]: out["truncated"]=True',
  '     if was_cancelled: out["cancelled"]=True',
  '    else:',
  '     cmd_s=dec_field(p,("command","cmd"),"cmd_base64",True)',
  '     c_dir=rp(str(p["working_dir"]),cwd) if p.get("working_dir") else cwd',
  '     r=run_one_cmd(cmd_s,c_dir,p.get("timeout_ms"),p.get("env"),None,req_id,stream_chunks,budget,active_entry,None)',
  '     combined=(r["stdout"] or "")+(r["stderr"] or "")',
  '     if r.get("timed_out"): combined=(combined+"\\n" if combined else "")+"Command timed out"',
  '     elif r.get("cancelled"): combined=(combined+"\\n" if combined else "")+"Command cancelled"',
  '     out={"output":combined,"exitCode":r["exit_code"]}',
  '     if r.get("truncated"): out["truncated"]=True',
  '     if r.get("cancelled"): out["cancelled"]=True',
  '   elif m=="pty_open":',
  '    global PTY_SEQ',
  '    check_gv_path(cwd,True,False)',
  '    rows=int(p.get("rows") or 24); cols=int(p.get("cols") or 80)',
  '    raw_argv=p.get("argv")',
  '    raw_command=p.get("command")',
  '    raw_cmd_alt=p.get("cmd")',
  '    if raw_command is not None and raw_cmd_alt is not None:',
  '     raise ValueError("pty_open accepts either command or cmd, not both")',
  '    raw_cmd=raw_command if raw_command is not None else raw_cmd_alt',
  '    if raw_argv is not None and raw_cmd is not None:',
  '     raise ValueError("pty_open accepts either command or argv, not both")',
  '    if raw_argv is not None:',
  '     if not isinstance(raw_argv,list) or not raw_argv:',
  '      raise ValueError("pty_open argv must be a non-empty list")',
  '     cmd_argv=[str(a) for a in raw_argv]',
  '    elif raw_cmd is not None and str(raw_cmd).strip():',
  '     cmd_argv=["/bin/sh","-c",str(raw_cmd)]',
  '    else:',
  '     cmd_argv=[os.environ.get("SHELL") or "/bin/sh"]',
  '    env_map=dict(os.environ)',
  '    env_map.setdefault("TERM","xterm-256color")',
  '    apply_extra_env(env_map,p.get("env"))',
  '    with PTY_LOCK:',
  '     PTY_SEQ+=1',
  '     pty_id=str(p.get("ptyId") or f"pty_{PTY_SEQ}")',
  '     if pty_id in PTYS: raise ValueError(f"Duplicate ptyId: {pty_id}")',
  '     PTYS[pty_id]=None',
  '    master_fd=None; slave_fd=None; pg=None',
  '    try:',
  '     if active_entry is not None and active_entry["cancel"].is_set():',
  '      raise RuntimeError("PTY open cancelled")',
  '     master_fd,slave_fd=pty.openpty()',
  '     rows,cols=set_winsize(slave_fd,rows,cols)',
  '     if active_entry is not None and active_entry["cancel"].is_set():',
  '      raise RuntimeError("PTY open cancelled")',
  '     proc=subprocess.Popen(cmd_argv,stdin=slave_fd,stdout=slave_fd,stderr=slave_fd,cwd=cwd,env=env_map,start_new_session=True,close_fds=True)',
  '     pg=make_proc_guard(proc)',
  '     if active_entry is not None:',
  '      with ACTIVE_LOCK:',
  '       active_entry["proc"]=pg',
  '       already_cancelled=active_entry["cancel"].is_set()',
  '      if already_cancelled: raise RuntimeError("PTY open cancelled")',
  '     try: os.close(slave_fd)',
  '     except OSError: pass',
  '     slave_fd=None',
  '     if active_entry is not None:',
  '      with ACTIVE_LOCK:',
  '       already_cancelled=active_entry["cancel"].is_set()',
  '       if active_entry.get("proc") is pg: active_entry["proc"]=None',
  '      if already_cancelled: raise RuntimeError("PTY open cancelled")',
  '     sess={"id":pty_id,"master_fd":master_fd,"proc":proc,"pg":pg,"q":queue.Queue(maxsize=MAX_SESSION_QUEUE),"closed":False,"fd_closed":False,"refs":2,"lock":threading.Lock()}',
  '     with PTY_LOCK: PTYS[pty_id]=sess',
  '    except Exception:',
  '     if active_entry is not None:',
  '      with ACTIVE_LOCK:',
  '       if active_entry.get("proc") is pg: active_entry["proc"]=None',
  '     if pg is not None:',
  '      kill_pg(pg); wait_pg(pg,1.0)',
  '     if slave_fd is not None:',
  '      try: os.close(slave_fd)',
  '      except OSError: pass',
  '     if master_fd is not None:',
  '      try: os.close(master_fd)',
  '      except OSError: pass',
  '     with PTY_LOCK:',
  '      if PTYS.get(pty_id) is None: PTYS.pop(pty_id,None)',
  '     raise',
  '    emit_res(req_id,{"output":json.dumps({"ptyId":pty_id,"pid":proc.pid,"rows":rows,"cols":cols}),"ptyId":pty_id,"pid":proc.pid,"rows":rows,"cols":cols})',
  '    threading.Thread(target=pty_writer,args=(sess,),daemon=True).start()',
  '    threading.Thread(target=pty_reader,args=(sess,),daemon=True).start()',
  '    return',
  '   elif m=="mcp_spawn":',
  '    global MCP_SEQ',
  '    check_gv_path(cwd,True,False)',
  '    cmd=str(p.get("command") or "").strip()',
  '    if not cmd: raise ValueError("Missing MCP server command")',
  '    args=[str(a) for a in p.get("args")] if isinstance(p.get("args"),list) else []',
  '    env_map=dict(os.environ)',
  '    apply_extra_env(env_map,p.get("env"))',
  '    raw_max_ln=p.get("maxLineBytes")',
  '    max_ln=max(1024,min(int(raw_max_ln),16*1024*1024)) if isinstance(raw_max_ln,int) and raw_max_ln>0 else DEFAULT_MCP_MAX_LINE',
  '    with MCP_LOCK:',
  '     MCP_SEQ+=1',
  '     mid=str(p.get("mcpId") or f"mcp_{MCP_SEQ}")',
  '     if mid in MCPS: raise ValueError(f"Duplicate mcpId: {mid}")',
  '     MCPS[mid]=None',
  '    proc=None; pg=None',
  '    try:',
  '     if active_entry is not None and active_entry["cancel"].is_set():',
  '      raise RuntimeError("MCP spawn cancelled")',
  '     proc=subprocess.Popen([cmd,*args],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,cwd=cwd,env=env_map,start_new_session=True)',
  '     pg=make_proc_guard(proc)',
  '     if active_entry is not None:',
  '      with ACTIVE_LOCK:',
  '       active_entry["proc"]=pg',
  '       already_cancelled=active_entry["cancel"].is_set()',
  '      if already_cancelled: raise RuntimeError("MCP spawn cancelled")',
  '      with ACTIVE_LOCK:',
  '       already_cancelled=active_entry["cancel"].is_set()',
  '       if active_entry.get("proc") is pg: active_entry["proc"]=None',
  '      if already_cancelled: raise RuntimeError("MCP spawn cancelled")',
  '     sess={"id":mid,"proc":proc,"pg":pg,"q":queue.Queue(maxsize=MAX_SESSION_QUEUE),"closed":False,"max_line":max_ln,"stderr_tail":""}',
  '     with MCP_LOCK: MCPS[mid]=sess',
  '    except Exception:',
  '     if active_entry is not None:',
  '      with ACTIVE_LOCK:',
  '       if active_entry.get("proc") is pg: active_entry["proc"]=None',
  '     if pg is not None:',
  '      kill_pg(pg); wait_pg(pg,1.0)',
  '     if proc is not None:',
  '      for _st in (proc.stdin,proc.stdout,proc.stderr):',
  '       try:',
  '        if _st is not None and not _st.closed: _st.close()',
  '       except OSError: pass',
  '     with MCP_LOCK:',
  '      if MCPS.get(mid) is None: MCPS.pop(mid,None)',
  '     raise',
  '    emit_res(req_id,{"output":json.dumps({"mcpId":mid,"pid":proc.pid}),"mcpId":mid,"pid":proc.pid})',
  '    err_t=threading.Thread(target=mcp_stderr_reader,args=(sess,),daemon=True)',
  '    sess["err_thread"]=err_t',
  '    err_t.start()',
  '    threading.Thread(target=mcp_writer,args=(sess,),daemon=True).start()',
  '    threading.Thread(target=mcp_stdout_reader,args=(sess,),daemon=True).start()',
  '    return',
  '   else: raise ValueError(f"Unsupported tool: {m}")',
  '   emit_res(req_id,out)',
  '  except Exception as e:',
  '   emit_err(req_id,-32000,str(e))',
  '  finally:',
  '   if active_entry is not None:',
  '    with ACTIVE_LOCK: ACTIVE_REQS.pop(req_id,None)',
  'def handle_cancel(req_id,p):',
  ' try:',
  '  target_id=str(p.get("targetId") or p.get("id") or "")',
  '  if not target_id: raise ValueError("Missing targetId")',
  '  with ACTIVE_LOCK:',
  '   entry=ACTIVE_REQS.get(target_id)',
  '   pg=entry.get("proc") if entry is not None else None',
  '   if entry is not None: entry["cancel"].set()',
  '  if entry is None:',
  '   emit_res(req_id,{"output":"not_found","cancelled":False,"targetId":target_id})',
  '   return',
  '  if pg is not None: kill_pg(pg)',
  '  emit_res(req_id,{"output":"cancelled","cancelled":True,"targetId":target_id})',
  ' except Exception as e:',
  '  emit_err(req_id,-32000,str(e))',
  'def handle_pty_resize(req_id,p):',
  ' try:',
  '  pty_id=str(p.get("ptyId") or "")',
  '  with PTY_LOCK: sess=PTYS.get(pty_id)',
  '  if sess is None: raise ValueError(f"Unknown PTY: {pty_id}")',
  '  with sess["lock"]:',
  '   if sess["closed"] or sess["fd_closed"]: raise ValueError(f"PTY is closed: {pty_id}")',
  '   rows,cols=set_winsize(sess["master_fd"],p.get("rows") or 24,p.get("cols") or 80)',
  '  signal_pg(sess["pg"],signal.SIGWINCH)',
  '  emit_res(req_id,{"output":"ok","ptyId":pty_id,"rows":rows,"cols":cols})',
  ' except Exception as e:',
  '  emit_err(req_id,-32000,str(e))',
  'def handle_pty_close(req_id,p):',
  ' try:',
  '  pty_id=str(p.get("ptyId") or "")',
  '  with PTY_LOCK: sess=PTYS.get(pty_id)',
  '  if sess is None:',
  '   emit_res(req_id,{"output":"closed","ptyId":pty_id})',
  '   return',
  '  with sess["lock"]: sess["closed"]=True',
  '  close_session_queue(sess["q"],"PTY session closed")',
  '  kill_pg(sess["pg"])',
  '  rc=wait_pg(sess["pg"],1.0)',
  '  emit_res(req_id,{"output":"closed","ptyId":pty_id,**({"exitCode":rc} if rc is not None else {})})',
  ' except Exception as e:',
  '  emit_err(req_id,-32000,str(e))',
  'def handle_mcp_close(req_id,p):',
  ' try:',
  '  mid=str(p.get("mcpId") or "")',
  '  with MCP_LOCK: sess=MCPS.get(mid)',
  '  if sess is None:',
  '   emit_res(req_id,{"output":"closed","mcpId":mid})',
  '   return',
  '  sess["closed"]=True',
  '  close_session_queue(sess["q"],"MCP session closed")',
  '  kill_pg(sess["pg"])',
  '  rc=wait_pg(sess["pg"],1.0)',
  '  emit_res(req_id,{"output":"closed","mcpId":mid,**({"exitCode":rc} if rc is not None else {})})',
  ' except Exception as e:',
  '  emit_err(req_id,-32000,str(e))',
  'def cleanup_all():',
  ' with ACTIVE_LOCK: active_list=list(ACTIVE_REQS.values())',
  ' for entry in active_list:',
  '  entry["cancel"].set()',
  '  pg=entry.get("proc")',
  '  if pg is not None: kill_pg(pg,0.1)',
  ' with PTY_LOCK: pty_list=list(PTYS.values())',
  ' for sess in pty_list:',
  '  if sess is None: continue',
  '  with sess["lock"]: sess["closed"]=True',
  '  close_session_queue(sess["q"],"PTY session closed")',
  '  kill_pg(sess["pg"],0.1)',
  ' with MCP_LOCK: mcp_list=list(MCPS.values())',
  ' for sess in mcp_list:',
  '  if sess is None: continue',
  '  sess["closed"]=True',
  '  close_session_queue(sess["q"],"MCP session closed")',
  '  kill_pg(sess["pg"],0.1)',
  'WAKE_R,WAKE_W=os.pipe()',
  'os.set_blocking(WAKE_R,False)',
  'os.set_blocking(WAKE_W,False)',
  'SHUTDOWN_FLAG=False',
  'def on_term(s,f):',
  ' global SHUTDOWN_FLAG',
  ' SHUTDOWN_FLAG=True',
  ' try: os.write(WAKE_W,b"1")',
  ' except OSError: pass',
  'signal.signal(signal.SIGTERM,on_term)',
  'if hasattr(signal,"SIGHUP"): signal.signal(signal.SIGHUP,on_term)',
  'def dispatch_line(raw):',
  ' raw=raw.strip()',
  ' if not raw: return',
  ' req_id=""',
  ' try:',
  '  req=json.loads(raw); req_id=str(req.get("id","")); m=str(req.get("method","")); p=req.get("params") or {}',
  '  if not isinstance(p,dict): raise ValueError("params must be an object")',
  '  if m=="ping":',
  '   emit_res(req_id,{"output":"pong"})',
  '  elif m=="cancel":',
  '   CTRL_POOL.submit(handle_cancel,req_id,p)',
  '  elif m=="pty_write":',
  '   pty_id=str(p.get("ptyId") or "")',
  '   with PTY_LOCK: sess=PTYS.get(pty_id)',
  '   if sess is None:',
  '    emit_err(req_id,-32000,f"Unknown or closed PTY: {pty_id}")',
  '   else:',
  '    with sess["lock"]: is_closed=sess["closed"]',
  '    if is_closed:',
  '     emit_err(req_id,-32000,f"Unknown or closed PTY: {pty_id}")',
  '    else:',
  '     if "data_base64" in p and p["data_base64"] is not None: bts=base64.b64decode(str(p["data_base64"]))',
  '     elif "data" in p and p["data"] is not None: bts=str(p["data"]).encode("utf-8")',
  '     else: raise ValueError("Missing data or data_base64")',
  '     try: sess["q"].put_nowait((req_id,bts))',
  '     except queue.Full: emit_err(req_id,-32000,f"PTY write queue full: {pty_id}")',
  '  elif m=="pty_resize":',
  '   CTRL_POOL.submit(handle_pty_resize,req_id,p)',
  '  elif m=="pty_close":',
  '   CTRL_POOL.submit(handle_pty_close,req_id,p)',
  '  elif m=="mcp_send":',
  '   mid=str(p.get("mcpId") or "")',
  '   with MCP_LOCK: sess=MCPS.get(mid)',
  '   if sess is None or sess["closed"]:',
  '    emit_err(req_id,-32000,f"Unknown or closed MCP server: {mid}")',
  '   else:',
  '    if "message" not in p or p["message"] is None: raise ValueError("Missing MCP message")',
  '    msg=p["message"]',
  '    line=(msg if isinstance(msg,str) else json.dumps(msg,separators=(",",":"))).rstrip("\\r\\n")+"\\n"',
  '    try: sess["q"].put_nowait((req_id,line.encode("utf-8")))',
  '    except queue.Full: emit_err(req_id,-32000,f"MCP write queue full: {mid}")',
  '  elif m=="mcp_close":',
  '   CTRL_POOL.submit(handle_mcp_close,req_id,p)',
  '  else:',
  '   entry=None',
  '   if req_id:',
  '    entry={"cancel":threading.Event(),"proc":None}',
  '    with ACTIVE_LOCK: ACTIVE_REQS[req_id]=entry',
  '   EXEC_POOL.submit(handle_tool,req_id,m,p,entry)',
  ' except Exception as e:',
  '  emit_err(req_id,-32000,str(e))',
  'try:',
  ' stdin_fd=sys.stdin.fileno()',
  ' in_buf=bytearray()',
  ' while not SHUTDOWN_FLAG:',
  '  try: rlist,_,_=select.select([stdin_fd,WAKE_R],[],[])',
  '  except OSError:',
  '   if SHUTDOWN_FLAG: break',
  '   raise',
  '  if SHUTDOWN_FLAG or WAKE_R in rlist: break',
  '  if stdin_fd in rlist:',
  '   try: chunk=os.read(stdin_fd,65536)',
  '   except OSError: break',
  '   if not chunk:',
  '    if in_buf and not SHUTDOWN_FLAG:',
  '     dispatch_line(bytes(in_buf).decode("utf-8",errors="replace"))',
  '    break',
  '   in_buf.extend(chunk)',
  '   while not SHUTDOWN_FLAG:',
  '    nl=in_buf.find(b"\\n")',
  '    if nl==-1:',
  '     if len(in_buf)>MAX_IN_LINE:',
  '      in_buf.clear()',
  '      emit_err("",-32000,"Incoming RPC frame exceeded maximum size")',
  '     break',
  '    raw_b=bytes(in_buf[:nl])',
  '    del in_buf[:nl+1]',
  '    dispatch_line(raw_b.decode("utf-8",errors="replace"))',
  'finally:',
  ' cleanup_all()',
  ' EXEC_POOL.shutdown(wait=False,cancel_futures=True)',
  ' CTRL_POOL.shutdown(wait=False,cancel_futures=True)',
  ' for _fd in (WAKE_R,WAKE_W):',
  '  try: os.close(_fd)',
  '  except OSError: pass',
  ' if SHUTDOWN_FLAG:',
  '  try: sys.stdout.flush()',
  '  except OSError: pass',
  '  os._exit(0)',
].join('\n');

/** Build the remote shell command string that launches the zero-install multiplexed stdio tool shim. */
export function buildSshToolShimRemoteCommand(remoteCwd?: string): string {
  const b64 = Buffer.from(REMOTE_SHIM_PYTHON, 'utf-8').toString('base64');
  const cdPrefix = remoteCwd
    ? `cd ${posixSingleQuote(validateRemoteCwd(remoteCwd, remoteCwd))} && `
    : '';
  return `${cdPrefix}python3 -u -c "import base64;exec(base64.b64decode('${b64}').decode())"`;
}

const MAX_SSH_STDERR_CHARS = 16 * 1024;
const MAX_SHIM_READ_BUFFER_CHARS = 32 * 1024 * 1024;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && typeof value === 'object' && 'then' in value && typeof (value as PromiseLike<unknown>).then === 'function';
}

/**
 * Pure stream-based multiplexed JSON-RPC 2.0 transport over stdio pipes.
 * Supports concurrent out-of-order RPCs, streaming `exec/chunk` progress callbacks,
 * `AbortSignal` -> remote `cancel` RPC forwarding, remote PTY handles, and remote MCP
 * stdio forwarding. Contains zero process-spawning calls; {@link createSshStdioTransport}
 * binds this transport onto `ssh -T`.
 */
export function createMultiplexedShimTransport(adapter: SshStdioStreamAdapter): SshStdioTransport {
  const pending = new Map<
    string,
    {
      readonly resolve: (line: string) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  const chunkListeners = new Map<string, (chunk: SshExecChunkNotification) => void>();
  const notificationListeners = new Set<(notification: SshShimNotification) => void>();
  const ptyDataListeners = new Map<string, Set<(chunk: string) => void>>();
  const ptyExitListeners = new Map<string, Set<(exitCode: number | null) => void>>();
  const mcpMessageListeners = new Map<string, Set<(notification: SshMcpMessageNotification) => void>>();
  const mcpExitListeners = new Map<string, Set<(exitCode: number | null, stderr?: string) => void>>();

  let closed = false;
  let readBuffer = '';
  let stderrTail = '';
  let reqSeq = 0;
  let cancelSeq = 0;
  let pingSeq = 0;
  let ptySeq = 0;
  let mcpSeq = 0;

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
    if (closed) return;
    closed = true;
    const message = withStderrContext(reason);
    for (const waiter of pending.values()) {
      waiter.reject(new Error(message));
    }
    pending.clear();
    chunkListeners.clear();

    const ptyExits = [...ptyExitListeners.values()];
    ptyDataListeners.clear();
    ptyExitListeners.clear();
    for (const listeners of ptyExits) {
      for (const listener of [...listeners]) {
        try { listener(-1); } catch { /* isolate callback errors */ }
      }
    }

    const mcpExits = [...mcpExitListeners.values()];
    mcpMessageListeners.clear();
    mcpExitListeners.clear();
    for (const listeners of mcpExits) {
      for (const listener of [...listeners]) {
        try { listener(-1, message); } catch { /* isolate callback errors */ }
      }
    }
  };

  const safeEndStdin = (): void => {
    try {
      const endResult = adapter.stdin.end?.();
      if (isPromiseLike(endResult)) {
        void Promise.resolve(endResult).catch(() => { /* ignore shutdown stdin errors */ });
      }
    } catch { /* ignore */ }
  };

  const teardown = (reason: string): void => {
    if (closed) return;
    failAll(reason);
    safeEndStdin();
    try { adapter.onClose?.(); } catch { /* ignore */ }
  };

  const handleStdinError = (error: unknown): void => {
    teardown(
      `SSH remote tool shim on ${adapter.label} stdin write failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  };

  const writeRaw = (frame: string): void => {
    const writeResult = adapter.stdin.write(frame);
    if (isPromiseLike(writeResult)) {
      void Promise.resolve(writeResult).catch(handleStdinError);
    }
    if (adapter.stdin.flush) {
      const flushResult = adapter.stdin.flush();
      if (isPromiseLike(flushResult)) {
        void Promise.resolve(flushResult).catch(handleStdinError);
      }
    }
  };

  const sendBestEffortCancel = (targetId: string): void => {
    if (closed) return;
    const cancelFrame = encodeShimFrame({
      jsonrpc: '2.0',
      id: `ssh_cancel_${++cancelSeq}`,
      method: 'cancel',
      params: { targetId },
    });
    try {
      writeRaw(cancelFrame);
    } catch {
      // Best-effort cancellation on abort; transport may already be closing.
    }
  };

  const dispatchNotification = (notification: SshShimNotification): void => {
    if (notification.method === 'exec/chunk') {
      const cb = chunkListeners.get(notification.params.id);
      if (cb) {
        try { cb(notification.params); } catch { /* isolate callback errors */ }
      }
    } else if (notification.method === 'pty/data') {
      const listeners = ptyDataListeners.get(notification.params.ptyId);
      if (listeners) {
        for (const listener of [...listeners]) {
          try { listener(notification.params.data); } catch { /* isolate callback errors */ }
        }
      }
    } else if (notification.method === 'pty/exit') {
      const listeners = ptyExitListeners.get(notification.params.ptyId);
      if (listeners) {
        for (const listener of [...listeners]) {
          try { listener(notification.params.exitCode); } catch { /* isolate callback errors */ }
        }
      }
      ptyDataListeners.delete(notification.params.ptyId);
      ptyExitListeners.delete(notification.params.ptyId);
    } else if (notification.method === 'mcp/message') {
      const listeners = mcpMessageListeners.get(notification.params.mcpId);
      if (listeners) {
        for (const listener of [...listeners]) {
          try { listener(notification.params); } catch { /* isolate callback errors */ }
        }
      }
    } else if (notification.method === 'mcp/exit') {
      const listeners = mcpExitListeners.get(notification.params.mcpId);
      if (listeners) {
        for (const listener of [...listeners]) {
          try { listener(notification.params.exitCode, notification.params.stderr); } catch { /* isolate callback errors */ }
        }
      }
      mcpMessageListeners.delete(notification.params.mcpId);
      mcpExitListeners.delete(notification.params.mcpId);
    }

    for (const listener of [...notificationListeners]) {
      try { listener(notification); } catch { /* isolate callback errors */ }
    }
  };

  const stderrDone = adapter.stderr
    ? (async () => {
        const reader = adapter.stderr!.getReader();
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
      })()
    : Promise.resolve();

  void (async () => {
    const reader = adapter.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        readBuffer += decoder.decode(value, { stream: true });
        if (readBuffer.length > MAX_SHIM_READ_BUFFER_CHARS) {
          readBuffer = '';
          teardown(
            `SSH remote tool shim on ${adapter.label} exceeded maximum read buffer size (${MAX_SHIM_READ_BUFFER_CHARS} chars).`,
          );
          try { await reader.cancel(); } catch { /* ignore */ }
          break;
        }
        let nl = readBuffer.indexOf('\n');
        while (nl !== -1) {
          const line = readBuffer.slice(0, nl).trim();
          readBuffer = readBuffer.slice(nl + 1);
          if (line) {
            try {
              const decoded = decodeShimIncomingFrame(line);
              if (decoded?.kind === 'response') {
                const waiter = pending.get(decoded.frame.id);
                if (waiter) {
                  pending.delete(decoded.frame.id);
                  chunkListeners.delete(decoded.frame.id);
                  waiter.resolve(line);
                }
              } else if (decoded?.kind === 'notification') {
                dispatchNotification(decoded.frame);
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
        failAll(`SSH remote tool shim on ${adapter.label} closed.`);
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

  const sendFrameInternal = (
    frame: string,
    signal?: AbortSignal,
    onChunk?: (chunk: SshExecChunkNotification) => void,
  ): Promise<string> => {
    if (closed) {
      return Promise.reject(new Error(withStderrContext(`SSH remote tool shim on ${adapter.label} is closed.`)));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('SSH remote tool call aborted.'),
      );
    }
    let parsed: { readonly id?: unknown; readonly method?: unknown };
    try {
      parsed = JSON.parse(frame) as { readonly id?: unknown; readonly method?: unknown };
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
    const isCancelMethod = parsed.method === 'cancel';
    return new Promise<string>((resolve, reject) => {
      const onAbort = (): void => {
        pending.delete(id);
        chunkListeners.delete(id);
        if (!isCancelMethod) {
          sendBestEffortCancel(id);
        }
        reject(new Error(`SSH remote tool call ${id} aborted.`));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (onChunk) {
        chunkListeners.set(id, onChunk);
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
        writeRaw(frame);
      } catch (error) {
        pending.delete(id);
        chunkListeners.delete(id);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const sendRequest = async (
    method: SshShimMethod,
    params: Record<string, unknown>,
    options?: SshSendRequestOptions,
  ): Promise<SshToolShimResponse> => {
    const id = options?.id ?? `ssh_req_${++reqSeq}`;
    const frame = encodeShimFrame({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });
    const raw = await sendFrameInternal(frame, options?.signal, options?.onChunk);
    return decodeShimFrame(raw);
  };

  const cancel = async (targetId: string, signal?: AbortSignal): Promise<boolean> => {
    const reply = await sendRequest('cancel', { targetId }, {
      id: `ssh_cancel_${++cancelSeq}`,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (reply.error) {
      throw new Error(reply.error.message);
    }
    return reply.result?.cancelled === true;
  };

  const openPty = async (options?: SshPtyOpenOptions, signal?: AbortSignal): Promise<SshRemotePtyHandle> => {
    validatePtyOpenOptions(options);
    const ptyId = `pty_${++ptySeq}`;
    const dataSet = new Set<(chunk: string) => void>();
    const exitSet = new Set<(exitCode: number | null) => void>();
    if (options?.onData) dataSet.add(options.onData);
    if (options?.onExit) exitSet.add(options.onExit);
    ptyDataListeners.set(ptyId, dataSet);
    ptyExitListeners.set(ptyId, exitSet);

    const cleanedEnv = sanitizeRemoteEnv(options?.env);
    const params: Record<string, unknown> = {
      ptyId,
      ...(options?.command !== undefined ? { command: options.command } : {}),
      ...(options?.argv !== undefined ? { argv: [...options.argv] } : {}),
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options?.rows !== undefined ? { rows: options.rows } : {}),
      ...(options?.cols !== undefined ? { cols: options.cols } : {}),
      ...(cleanedEnv !== undefined ? { env: cleanedEnv } : {}),
    };

    let reply: SshToolShimResponse;
    try {
      reply = await sendRequest('pty_open', params, { ...(signal !== undefined ? { signal } : {}) });
    } catch (error) {
      ptyDataListeners.delete(ptyId);
      ptyExitListeners.delete(ptyId);
      throw error;
    }
    if (reply.error) {
      ptyDataListeners.delete(ptyId);
      ptyExitListeners.delete(ptyId);
      throw new Error(reply.error.message);
    }

    const pid = reply.result?.pid ?? 0;
    const rows = reply.result?.rows ?? options?.rows ?? 24;
    const cols = reply.result?.cols ?? options?.cols ?? 80;

    return {
      ptyId,
      pid,
      rows,
      cols,
      async write(data: string | Uint8Array, writeSignal?: AbortSignal): Promise<void> {
        const writeParams: Record<string, unknown> = typeof data === 'string'
          ? { ptyId, data }
          : { ptyId, data_base64: Buffer.from(data).toString('base64') };
        const res = await sendRequest('pty_write', writeParams, {
          ...(writeSignal !== undefined ? { signal: writeSignal } : {}),
        });
        if (res.error) throw new Error(res.error.message);
      },
      async resize(nextRows: number, nextCols: number, resizeSignal?: AbortSignal): Promise<void> {
        const res = await sendRequest('pty_resize', { ptyId, rows: nextRows, cols: nextCols }, {
          ...(resizeSignal !== undefined ? { signal: resizeSignal } : {}),
        });
        if (res.error) throw new Error(res.error.message);
      },
      async close(closeSignal?: AbortSignal): Promise<void> {
        const res = await sendRequest('pty_close', { ptyId }, {
          ...(closeSignal !== undefined ? { signal: closeSignal } : {}),
        });
        if (res.error) throw new Error(res.error.message);
      },
      onData(listener: (chunk: string) => void): () => void {
        dataSet.add(listener);
        return () => { dataSet.delete(listener); };
      },
      onExit(listener: (exitCode: number | null) => void): () => void {
        exitSet.add(listener);
        return () => { exitSet.delete(listener); };
      },
    };
  };

  const spawnMcp = async (options: SshMcpSpawnOptions, signal?: AbortSignal): Promise<SshRemoteMcpHandle> => {
    const mcpId = `mcp_${++mcpSeq}`;
    const msgSet = new Set<(notification: SshMcpMessageNotification) => void>();
    const exitSet = new Set<(exitCode: number | null, stderr?: string) => void>();
    if (options.onMessage) msgSet.add(options.onMessage);
    if (options.onExit) exitSet.add(options.onExit);
    mcpMessageListeners.set(mcpId, msgSet);
    mcpExitListeners.set(mcpId, exitSet);

    const cleanedEnv = sanitizeRemoteEnv(options.env);
    const params: Record<string, unknown> = {
      mcpId,
      command: options.command,
      ...(options.args !== undefined ? { args: [...options.args] } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(cleanedEnv !== undefined ? { env: cleanedEnv } : {}),
      ...(options.maxLineBytes !== undefined ? { maxLineBytes: options.maxLineBytes } : {}),
    };

    let reply: SshToolShimResponse;
    try {
      reply = await sendRequest('mcp_spawn', params, { ...(signal !== undefined ? { signal } : {}) });
    } catch (error) {
      mcpMessageListeners.delete(mcpId);
      mcpExitListeners.delete(mcpId);
      throw error;
    }
    if (reply.error) {
      mcpMessageListeners.delete(mcpId);
      mcpExitListeners.delete(mcpId);
      throw new Error(reply.error.message);
    }

    const pid = reply.result?.pid ?? 0;

    return {
      mcpId,
      pid,
      async send(message: Record<string, unknown> | string, sendSignal?: AbortSignal): Promise<void> {
        const res = await sendRequest('mcp_send', { mcpId, message }, {
          ...(sendSignal !== undefined ? { signal: sendSignal } : {}),
        });
        if (res.error) throw new Error(res.error.message);
      },
      async close(closeSignal?: AbortSignal): Promise<void> {
        const res = await sendRequest('mcp_close', { mcpId }, {
          ...(closeSignal !== undefined ? { signal: closeSignal } : {}),
        });
        if (res.error) throw new Error(res.error.message);
      },
      onMessage(listener: (notification: SshMcpMessageNotification) => void): () => void {
        msgSet.add(listener);
        return () => { msgSet.delete(listener); };
      },
      onExit(listener: (exitCode: number | null, stderr?: string) => void): () => void {
        exitSet.add(listener);
        return () => { exitSet.delete(listener); };
      },
    };
  };

  return {
    sendFrame: (frame, signal) => sendFrameInternal(frame, signal),
    sendRequest,
    cancel,
    onNotification(listener) {
      notificationListeners.add(listener);
      return () => { notificationListeners.delete(listener); };
    },
    openPty,
    spawnMcp,
    async ping(signal?: AbortSignal): Promise<void> {
      const reply = await sendRequest('ping', {}, {
        id: `ssh_ping_${++pingSeq}`,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (reply.error) {
        throw new Error(reply.error.message);
      }
      if (reply.result?.output !== 'pong') {
        throw new Error('Unexpected response from SSH remote tool shim health check.');
      }
    },
    close(): void {
      teardown('SSH remote tool shim closed by host.');
    },
  };
}
