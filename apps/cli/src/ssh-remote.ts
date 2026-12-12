import { isIP } from 'node:net';
import { redactLocalText } from '@goodvibes/redaction';
import { spawnContainedProcess, type ContainedProcessHandle } from '@goodvibes/sandbox';

/**
 * `--ssh [user@]host[:port][:/remote/dir]` remote tool execution transport:
 * - Zero remote install (base64 Python 3 JSON-RPC 2.0 shim over SSH stdio)
 * - 100% local credentials, PolicyGate, and transcripts; every remote tool/PTY/MCP call
 *   passes local `authorize(...)` BEFORE any JSON-RPC frame is written to SSH stdin
 * - Strict option-injection defense (`--`, blocks leading `-` on host/user, POSIX-quoted remoteCwd)
 * - Remote env scrubbing (`LD_*`, `DYLD_*`, 15 code-injection vars), `.goodvibes/` confinement,
 *   `O_NOFOLLOW` symlink protection, and `os.killpg` process-group cancellation.
 *
 * Lifted from `main@0793f5bee:platform/runtime/remote/ssh-*.ts`.
 */

export const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
export const SAFE_SSH_USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;

export const SCRUBBED_REMOTE_ENV_VARS: ReadonlySet<string> = new Set([
  'BASH_ENV', 'ENV', 'PYTHONSTARTUP', 'PYTHONPATH', 'NODE_OPTIONS',
  'GCONV_PATH', 'LOCPATH', 'GETCONF_DIR', 'HOSTALIASES', 'RES_OPTIONS',
  'NLSPATH', 'GLIBC_TUNABLES', 'RESOLV_HOST_CONF', 'LOCALDOMAIN', 'TZDIR',
]);

export interface ParsedSshTarget {
  readonly user?: string | undefined;
  readonly host: string;
  readonly port?: number | undefined;
  readonly remoteCwd?: string | undefined;
  readonly destination: string;
}

export function posixSingleQuote(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Remote path contains illegal control characters.');
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Parse and strictly validate `--ssh` target strings (`host`, `user@host`, `user@host:/dir`,
 * `user@host:2222:/dir`, `[user@][::1][:2222][:/dir]`, `ssh://user@host:2222/dir`).
 * Blocks OpenSSH option injection (leading `-` on host/user) and control characters.
 */
export function parseSshTarget(rawInput: string): ParsedSshTarget {
  const raw = rawInput.trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('SSH target must be non-empty and contain no control characters.');
  }

  let user: string | undefined;
  let host = '';
  let port: number | undefined;
  let remoteCwd: string | undefined;

  if (raw.toLowerCase().startsWith('ssh://')) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`Invalid ssh:// target "${raw}"`);
    }
    if (u.username) user = decodeURIComponent(u.username);
    host = u.hostname.replace(/^\[|\]$/g, '');
    if (u.port) {
      const p = Number.parseInt(u.port, 10);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid SSH port "${u.port}"`);
      port = p;
    }
    if (u.pathname && u.pathname !== '/') {
      remoteCwd = decodeURIComponent(u.pathname);
    }
  } else {
    let rest = raw;
    const atIdx = rest.indexOf('@');
    if (atIdx >= 0) {
      user = rest.slice(0, atIdx);
      rest = rest.slice(atIdx + 1);
    }
    if (rest.startsWith('[')) {
      const close = rest.indexOf(']');
      if (close === -1) throw new Error(`Unclosed IPv6 bracket in SSH target "${raw}"`);
      host = rest.slice(1, close);
      rest = rest.slice(close + 1);
      if (rest.startsWith(':')) {
        rest = rest.slice(1);
        const colon = rest.indexOf(':');
        if (colon >= 0) {
          const maybePort = rest.slice(0, colon);
          if (/^\d+$/.test(maybePort)) {
            port = Number.parseInt(maybePort, 10);
            remoteCwd = rest.slice(colon + 1);
          } else {
            remoteCwd = rest;
          }
        } else if (/^\d+$/.test(rest)) {
          port = Number.parseInt(rest, 10);
        } else if (rest.length > 0) {
          remoteCwd = rest;
        }
      }
    } else {
      const firstColon = rest.indexOf(':');
      if (firstColon === -1) {
        host = rest;
      } else {
        host = rest.slice(0, firstColon);
        const after = rest.slice(firstColon + 1);
        const secondColon = after.indexOf(':');
        if (secondColon >= 0 && /^\d+$/.test(after.slice(0, secondColon))) {
          port = Number.parseInt(after.slice(0, secondColon), 10);
          remoteCwd = after.slice(secondColon + 1);
        } else if (/^\d+$/.test(after)) {
          port = Number.parseInt(after, 10);
        } else if (after.length > 0) {
          remoteCwd = after;
        }
      }
    }
  }

  if (user !== undefined) {
    if (!user || user.startsWith('-') || /\s/.test(user) || !SAFE_SSH_USER_RE.test(user)) {
      throw new Error(`Invalid SSH username "${user}"`);
    }
  }
  if (!host || host.startsWith('-') || /\s/.test(host)) {
    throw new Error(`Invalid SSH host "${host}"`);
  }
  const isV6 = isIP(host) === 6;
  if (!isV6 && !SAFE_SSH_HOST_RE.test(host)) {
    throw new Error(`Invalid SSH hostname "${host}"`);
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`SSH port must be 1..65535 (got ${port})`);
  }
  if (remoteCwd !== undefined) {
    if (/[\x00-\x1f\x7f]/.test(remoteCwd)) {
      throw new Error('SSH remote working directory must not contain control characters.');
    }
    if (remoteCwd.trim().length === 0) {
      remoteCwd = undefined;
    }
  }

  const destHost = isV6 ? host : host;
  const destination = user ? `${user}@${destHost}` : destHost;
  return {
    ...(user !== undefined ? { user } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
    ...(remoteCwd !== undefined ? { remoteCwd } : {}),
    destination,
  };
}

/** Scrub dynamic-linker and code-injection variables before passing env to remote exec/PTY/MCP. */
export function sanitizeRemoteEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper.startsWith('LD_') || upper.startsWith('DYLD_') || SCRUBBED_REMOTE_ENV_VARS.has(upper)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

export interface RemotePtyOpenOptions {
  readonly command?: string | undefined;
  readonly argv?: readonly string[] | undefined;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Reject specifying both `command` and `argv`, empty `argv`, or out-of-range dimensions/lengths. */
export function validatePtyOpenOptions(opts: RemotePtyOpenOptions): void {
  if (opts.command !== undefined && opts.argv !== undefined) {
    throw new Error('PTY open options must not set both "command" and "argv".');
  }
  if (opts.argv !== undefined && opts.argv.length === 0) {
    throw new Error('PTY open options "argv" must be non-empty when specified.');
  }
  if (opts.command !== undefined && opts.command.length > 4096) {
    throw new Error('PTY open options "command" exceeds maximum length of 4096 characters.');
  }
  if (opts.cols !== undefined && (!Number.isInteger(opts.cols) || opts.cols < 1 || opts.cols > 1000)) {
    throw new Error(`PTY open options "cols" must be an integer 1..1000 (got ${opts.cols}).`);
  }
  if (opts.rows !== undefined && (!Number.isInteger(opts.rows) || opts.rows < 1 || opts.rows > 500)) {
    throw new Error(`PTY open options "rows" must be an integer 1..500 (got ${opts.rows}).`);
  }
}

/**
 * Zero-install Python 3 JSON-RPC 2.0 remote tool shim executed over SSH stdio:
 * concurrent worker threads, stdout lock, `.goodvibes/` containment, `O_NOFOLLOW` symlink guard,
 * scrubbed env, and process-group cancellation via `os.killpg`.
 */
export const PYTHON_SSH_TOOL_SHIM = `
import errno, fcntl, fnmatch, json, os, pty, select, signal, struct, subprocess, sys, termios, threading

LOCK = threading.Lock()
PROCS = {}
PTYS = {}
PTY_SEQ = 0
SCRUB = {
  "BASH_ENV","ENV","PYTHONSTARTUP","PYTHONPATH","NODE_OPTIONS",
  "GCONV_PATH","LOCPATH","GETCONF_DIR","HOSTALIASES","RES_OPTIONS",
  "NLSPATH","GLIBC_TUNABLES","RESOLV_HOST_CONF","LOCALDOMAIN","TZDIR"
}
ROOT = os.path.realpath(os.getcwd())

def send(obj):
  with LOCK:
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

def is_prot_gv(path_str):
  if "\\x00" in path_str:
    return True
  norm = os.path.normpath(path_str)
  parts = [seg.lower() for seg in norm.split(os.sep) if seg and seg != "."]
  for i, seg in enumerate(parts):
    if seg == ".goodvibes":
      # Only allow a nested child inside .goodvibes/worktrees/<child> or .goodvibes/.worktrees/<child>
      if i + 2 >= len(parts) or parts[i + 1] not in ("worktrees", ".worktrees"):
        return True
      # Any deeper nested .goodvibes inside a worktree is still protected
      if ".goodvibes" in parts[i + 2:]:
        return True
  return False

def check_gv_path(p):
  if not isinstance(p, str) or not p or "\\x00" in p:
    raise PermissionError("Invalid path")
  full = os.path.abspath(os.path.join(ROOT, p))
  if is_prot_gv(full):
    raise PermissionError("Refused access inside .goodvibes/")
  # Check realpath of target and every existing ancestor so intermediate symlinks cannot escape into .goodvibes
  real_full = os.path.realpath(full)
  if is_prot_gv(real_full):
    raise PermissionError("Refused symlink escape into .goodvibes/")
  parent = os.path.dirname(full)
  real_parent = os.path.realpath(parent)
  if is_prot_gv(real_parent):
    raise PermissionError("Refused parent symlink escape into .goodvibes/")
  cur = full
  while True:
    if os.path.islink(cur):
      if is_prot_gv(os.path.realpath(cur)):
        raise PermissionError("Refused symlink escape into .goodvibes/")
    nxt = os.path.dirname(cur)
    if nxt == cur:
      break
    cur = nxt
  return full

def scrub_env(extra):
  env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("LD_", "DYLD_")) and k.upper() not in SCRUB}
  for k, v in (extra or {}).items():
    if not k.upper().startswith(("LD_", "DYLD_")) and k.upper() not in SCRUB:
      env[str(k)] = str(v)
  return env

def kill_proc_group(proc):
  try:
    os.killpg(proc.pid, signal.SIGTERM)
  except Exception:
    pass
  try:
    proc.wait(timeout=1.0)
  except Exception:
    try:
      os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
      pass
    try:
      proc.wait(timeout=1.0)
    except Exception:
      pass

def handle(req):
  global PTY_SEQ
  rid = req.get("id")
  method = req.get("method")
  params = req.get("params") or {}
  try:
    if method == "ping":
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "cwd": ROOT}})
      return
    if method == "cancel":
      target = params.get("requestId")
      proc = PROCS.get(target)
      if proc and proc.poll() is None:
        kill_proc_group(proc)
      send({"jsonrpc": "2.0", "id": rid, "result": {"cancelled": bool(proc)}})
      return
    if method == "read":
      full = check_gv_path(params["path"])
      if os.path.islink(full):
        raise PermissionError("Refused symlink read")
      fd = os.open(full, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
      with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as f:
        data = f.read(131072)
      send({"jsonrpc": "2.0", "id": rid, "result": {"content": data}})
      return
    if method == "write":
      full = check_gv_path(params["path"])
      if os.path.islink(full):
        raise PermissionError("Refused symlink write")
      os.makedirs(os.path.dirname(full), exist_ok=True)
      check_gv_path(params["path"])
      fd = os.open(full, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
      with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(params.get("content", ""))
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "edit":
      full = check_gv_path(params["path"])
      if os.path.islink(full):
        raise PermissionError("Refused symlink edit")
      old_str = params.get("oldString", "")
      new_str = params.get("newString", "")
      replace_all = bool(params.get("replaceAll", False))
      if not old_str:
        raise ValueError("edit requires non-empty oldString")
      fd = os.open(full, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
      with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as f:
        orig = f.read()
      count = orig.count(old_str)
      if count == 0:
        raise ValueError("oldString not found in target file")
      if count > 1 and not replace_all:
        raise ValueError(f"oldString matched {count} times; pass replaceAll=True to replace all")
      updated = orig.replace(old_str, new_str) if replace_all else orig.replace(old_str, new_str, 1)
      fd_w = os.open(full, os.O_WRONLY | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
      with os.fdopen(fd_w, "w", encoding="utf-8") as f:
        f.write(updated)
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "replacements": count if replace_all else 1}})
      return
    if method == "find":
      base = check_gv_path(params.get("path", "."))
      pattern = params.get("pattern", "*")
      limit = max(1, min(500, int(params.get("limit", 100))))
      matches = []
      for root_dir, dirs, files in os.walk(base, followlinks=False):
        dirs[:] = [d for d in dirs if not is_prot_gv(os.path.join(root_dir, d)) and not os.path.islink(os.path.join(root_dir, d))]
        for name in files:
          full_item = os.path.join(root_dir, name)
          if is_prot_gv(full_item) or os.path.islink(full_item):
            continue
          rel_item = os.path.relpath(full_item, ROOT)
          if fnmatch.fnmatch(name, pattern) or fnmatch.fnmatch(rel_item, pattern):
            matches.append(rel_item)
            if len(matches) >= limit:
              break
        if len(matches) >= limit:
          break
      send({"jsonrpc": "2.0", "id": rid, "result": {"files": matches}})
      return
    if method == "pty_open":
      if params.get("command") is not None and params.get("argv") is not None:
        raise ValueError("pty_open must not specify both command and argv")
      cwd = check_gv_path(params.get("cwd", "."))
      cols = max(1, min(1000, int(params.get("cols", 80))))
      rows = max(1, min(500, int(params.get("rows", 24))))
      argv = params.get("argv")
      if argv is not None:
        if not isinstance(argv, list) or len(argv) == 0:
          raise ValueError("pty_open argv must be non-empty")
        cmd_argv = [str(x) for x in argv]
      else:
        cmd_argv = ["/bin/sh", "-c", str(params.get("command") or os.environ.get("SHELL", "/bin/sh"))]
      master_fd, slave_fd = pty.openpty()
      try:
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        proc = subprocess.Popen(
          cmd_argv,
          cwd=cwd,
          env=scrub_env(params.get("env")),
          stdin=slave_fd,
          stdout=slave_fd,
          stderr=slave_fd,
          start_new_session=True,
          close_fds=True,
        )
      except Exception:
        try:
          os.close(master_fd)
        except Exception:
          pass
        try:
          os.close(slave_fd)
        except Exception:
          pass
        raise
      os.close(slave_fd)
      with LOCK:
        PTY_SEQ += 1
        pty_id = f"pty-{PTY_SEQ}"
        PTYS[pty_id] = {"proc": proc, "fd": master_fd}
      send({"jsonrpc": "2.0", "id": rid, "result": {"ptyId": pty_id, "pid": proc.pid}})
      return
    if method == "pty_write":
      pty_id = params.get("ptyId")
      entry = PTYS.get(pty_id)
      if not entry:
        raise ValueError(f"Unknown ptyId {pty_id}")
      os.write(entry["fd"], str(params.get("data", "")).encode("utf-8"))
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "pty_read":
      pty_id = params.get("ptyId")
      entry = PTYS.get(pty_id)
      if not entry:
        raise ValueError(f"Unknown ptyId {pty_id}")
      timeout_s = max(0.01, min(5.0, float(params.get("timeoutMs", 200)) / 1000.0))
      r, _, _ = select.select([entry["fd"]], [], [], timeout_s)
      chunk = ""
      if r:
        try:
          chunk = os.read(entry["fd"], 16384).decode("utf-8", errors="replace")
        except OSError as oe:
          if oe.errno != errno.EIO:
            raise
      send({"jsonrpc": "2.0", "id": rid, "result": {"data": chunk, "exited": entry["proc"].poll() is not None}})
      return
    if method == "pty_resize":
      pty_id = params.get("ptyId")
      entry = PTYS.get(pty_id)
      if not entry:
        raise ValueError(f"Unknown ptyId {pty_id}")
      cols = max(1, min(1000, int(params.get("cols", 80))))
      rows = max(1, min(500, int(params.get("rows", 24))))
      fcntl.ioctl(entry["fd"], termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "pty_close":
      pty_id = params.get("ptyId")
      entry = PTYS.pop(pty_id, None)
      if entry:
        try:
          os.close(entry["fd"])
        except Exception:
          pass
        if entry["proc"].poll() is None:
          kill_proc_group(entry["proc"])
      send({"jsonrpc": "2.0", "id": rid, "result": {"closed": bool(entry)}})
      return
    if method == "exec":
      cmd = params.get("command", "")
      cwd = check_gv_path(params.get("cwd", "."))
      proc = subprocess.Popen(
        ["/bin/sh", "-c", cmd],
        cwd=cwd,
        env=scrub_env(params.get("env")),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
      )
      PROCS[rid] = proc
      try:
        out, err = proc.communicate(timeout=float(params.get("timeoutMs", 60000)) / 1000.0)
      except subprocess.TimeoutExpired:
        kill_proc_group(proc)
        raise TimeoutError("Remote exec timed out and process group was terminated")
      finally:
        PROCS.pop(rid, None)
      send({"jsonrpc": "2.0", "id": rid, "result": {"exitCode": proc.returncode, "stdout": out, "stderr": err}})
      return
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"Unknown method {method}"}})
  except Exception as e:
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": str(e)}})

for line in sys.stdin:
  line = line.strip()
  if not line:
    continue
  try:
    req = json.loads(line)
  except Exception:
    continue
  threading.Thread(target=handle, args=(req,), daemon=True).start()
`.trim();

export function buildSshToolShimRemoteCommand(remoteCwd?: string): string {
  const b64 = Buffer.from(PYTHON_SSH_TOOL_SHIM, 'utf8').toString('base64');
  const pyCmd = `python3 -u -c "import base64; exec(base64.b64decode('${b64}').decode('utf-8'))"`;
  if (remoteCwd) {
    return `cd -- ${posixSingleQuote(remoteCwd)} && ${pyCmd}`;
  }
  return pyCmd;
}

export function buildSshSpawnArgv(target: ParsedSshTarget, connectTimeoutSec = 15): string[] {
  const timeout = Math.max(3, Math.floor(connectTimeoutSec));
  return [
    'ssh',
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${timeout}`,
    ...(target.port !== undefined ? ['-p', String(target.port)] : []),
    '--',
    target.destination,
    buildSshToolShimRemoteCommand(target.remoteCwd),
  ];
}

export type SshLocalAuthorizer = (
  tool: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<{ readonly allowed: boolean; readonly reason?: string | undefined }>;

/**
 * Local-policy-gated SSH JSON-RPC 2.0 remote tool transport.
 * Every remote call MUST pass `authorize(...)` locally BEFORE any frame is written to SSH stdin.
 */
export class SshToolShimClient {
  private proc?: ContainedProcessHandle | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void }>();
  private closed = false;

  constructor(
    readonly target: ParsedSshTarget,
    private readonly authorize: SshLocalAuthorizer,
    private readonly options?: {
      readonly cwd?: string | undefined;
      readonly connectTimeoutSec?: number | undefined;
      readonly spawnImpl?: ((argv: readonly string[]) => ContainedProcessHandle) | undefined;
    },
  ) {}

  async start(): Promise<void> {
    if (this.proc) return;
    this.closed = false;
    const argv = buildSshSpawnArgv(this.target, this.options?.connectTimeoutSec);
    const proc = this.options?.spawnImpl
      ? this.options.spawnImpl(argv)
      : spawnContainedProcess(argv, {
          cwd: this.options?.cwd ?? process.cwd(),
          sandboxPolicy: 'host',
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        });
    this.proc = proc;
    void this.readLoop(proc);
    await this.callRaw('ping', {});
  }

  private async readLoop(proc: ContainedProcessHandle): Promise<void> {
    if (!proc.stdout) return;
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (!this.closed && this.proc === proc) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        buf += decoder.decode(value, { stream: true });
        while (true) {
          const idx = buf.indexOf('\n');
          if (idx === -1) break;
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
            if (typeof msg.id === 'number') {
              const p = this.pending.get(msg.id);
              if (p) {
                this.pending.delete(msg.id);
                if (msg.error) p.reject(new Error(redactLocalText(msg.error.message ?? 'SSH remote tool error')));
                else p.resolve(msg.result);
              }
            }
          } catch { /* ignore non-JSON diagnostic line */ }
        }
      }
    } catch { /* stream closed */ } finally {
      reader.releaseLock();
      for (const p of this.pending.values()) {
        p.reject(new Error(`SSH transport to "${this.target.destination}" disconnected`));
      }
      this.pending.clear();
    }
  }

  private async callRaw(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (!this.proc?.stdin) throw new Error('SSH remote tool transport is not started.');
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`SSH remote "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc!.stdin!.write(payload);
    });
  }

  /** Authorize locally first, scrub env on exec/pty, then dispatch over SSH stdio. */
  async invokeTool(
    tool: 'read' | 'write' | 'edit' | 'find' | 'exec' | 'pty_open' | 'pty_write' | 'pty_read' | 'pty_resize' | 'pty_close',
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (tool === 'pty_open') {
      validatePtyOpenOptions(params as RemotePtyOpenOptions);
    }
    const decision = await this.authorize(tool, params, signal);
    if (!decision.allowed) {
      throw new Error(`Remote SSH tool "${tool}" denied locally: ${decision.reason ?? 'policy refusal'}`);
    }
    const safeParams =
      (tool === 'exec' || tool === 'pty_open') && params['env'] && typeof params['env'] === 'object'
        ? { ...params, env: sanitizeRemoteEnv(params['env'] as Record<string, string | undefined>) }
        : params;
    return this.callRaw(tool, safeParams);
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    this.proc = undefined;
    for (const p of this.pending.values()) {
      p.reject(new Error('SSH remote tool transport closed'));
    }
    this.pending.clear();
    if (proc) {
      try { proc.stdin?.end?.(); } catch { /* ignore */ }
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }
}
