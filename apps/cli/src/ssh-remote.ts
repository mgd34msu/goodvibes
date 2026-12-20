import { isIP } from 'node:net';
import { redactLocalText } from '@goodvibes/redaction';
import {
  DANGEROUS_INJECTION_ENV_KEYS,
  spawnContainedProcess,
  stripDynamicLinkerEnv,
  type ContainedProcessHandle,
} from '@goodvibes/sandbox';
import { resolveEditText, type CoreToolDefinition, type ToolRegistry } from '@goodvibes/tools-core';

/**
 * `--ssh [user@]host[:port][:/remote/dir]` remote tool execution transport:
 * - Zero remote install (base64 Python 3 JSON-RPC 2.0 shim over SSH stdio)
 * - 100% local credentials, PolicyGate, and transcripts; every remote tool/PTY/MCP call
 *   passes local `authorize(...)` BEFORE any JSON-RPC frame is written to SSH stdin
 * - Strict option-injection defense (`--`, blocks leading `-` on host/user, POSIX-quoted remoteCwd)
 * - Remote env scrubbing (`LD_*`, `DYLD_*`, 15 code-injection vars), `.goodvibes/` confinement,
 *   `O_NOFOLLOW` symlink protection, bounded output/frame caps, `os.killpg` cancellation,
 *   streaming `exec/chunk` + `pty/data`, and `mcp_spawn`/`mcp_send`/`mcp_close`.
 *
 * Lifted from `main@0793f5bee:platform/runtime/remote/ssh-*.ts`.
 */

export const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
export const SAFE_SSH_USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;
export const MAX_SSH_STDOUT_BUFFER_BYTES = 32 * 1024 * 1024;
export const MAX_SSH_STDERR_CAPTURE_BYTES = 8 * 1024;
export const DEFAULT_SSH_EXEC_MAX_OUTPUT_BYTES = 256 * 1024;

const EXTRA_SCRUBBED_REMOTE_ENV_VARS: readonly string[] = [
  'PATH',
  'LOCPATH',
  'GETCONF_DIR',
  'RES_OPTIONS',
  'NLSPATH',
  'RESOLV_HOST_CONF',
  'LOCALDOMAIN',
  'TZDIR',
];

export const SCRUBBED_REMOTE_ENV_VARS: ReadonlySet<string> = new Set([
  ...DANGEROUS_INJECTION_ENV_KEYS,
  ...EXTRA_SCRUBBED_REMOTE_ENV_VARS,
]);

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
 * Blocks OpenSSH option injection (leading `-` on host/user), embedded credentials/query/hash
 * in `ssh://` URLs, trailing garbage after IPv6 literals, and control characters.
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
    if (u.password) {
      throw new Error('Embedded passwords in ssh:// targets are forbidden; use SSH keys or ssh-agent.');
    }
    if (u.search || u.hash) {
      throw new Error('ssh:// targets must not include query strings or URL fragments.');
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
    // Only split `user@` when `@` precedes any `:` or `[` (never split on `@` inside remote paths like `host:/srv/@org/app` or `[::1]:/a@b`).
    if (!rest.startsWith('[')) {
      const atIdx = rest.indexOf('@');
      const firstColon = rest.indexOf(':');
      const firstBracket = rest.indexOf('[');
      const beforeColon = firstColon === -1 || atIdx < firstColon;
      const beforeBracket = firstBracket === -1 || atIdx < firstBracket;
      if (atIdx >= 0 && beforeColon && beforeBracket) {
        user = rest.slice(0, atIdx);
        rest = rest.slice(atIdx + 1);
      }
    }
    if (rest.startsWith('[')) {
      const close = rest.indexOf(']');
      if (close === -1) throw new Error(`Unclosed IPv6 bracket in SSH target "${raw}"`);
      host = rest.slice(1, close);
      rest = rest.slice(close + 1);
      if (rest.length > 0 && !rest.startsWith(':')) {
        throw new Error(`Unexpected trailing characters "${rest}" after IPv6 address in SSH target "${raw}"`);
      }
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

  const destination = user ? `${user}@${host}` : host;
  return {
    ...(user !== undefined ? { user } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
    ...(remoteCwd !== undefined ? { remoteCwd } : {}),
    destination,
  };
}

/** Scrub dynamic-linker, PATH, malformed keys, and code-injection variables before passing env to remote exec/PTY/MCP. */
export function sanitizeRemoteEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  if (!env) return {};
  const validEntries: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (!VALID_ENV_KEY_RE.test(k)) continue;
    const upper = k.toUpperCase();
    if (SCRUBBED_REMOTE_ENV_VARS.has(upper)) continue;
    validEntries[k] = v;
  }
  return stripDynamicLinkerEnv(validEntries);
}

export interface RemotePtyOpenOptions {
  readonly command?: string | undefined;
  readonly argv?: readonly string[] | undefined;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stream?: boolean | undefined;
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
 * scrubbed env, bounded `exec` output with streaming `exec/chunk`, streaming `pty/data`,
 * `mcp_spawn`/`mcp_send`/`mcp_close`, and process-group cancellation via `os.killpg`.
 */
export const PYTHON_SSH_TOOL_SHIM = `
import errno, fcntl, fnmatch, json, math, os, pty, re, select, signal, stat, struct, subprocess, sys, termios, threading, time

SEND_LOCK = threading.Lock()
STATE_LOCK = threading.RLock()
SHUTDOWN_EVENT = threading.Event()
IN_CLEANUP = False
PROCS = {}
PTYS = {}
MCPS = {}
PTY_SEQ = 0
MCP_SEQ = 0
SCRUB = set(${JSON.stringify([...SCRUBBED_REMOTE_ENV_VARS].filter((k) => k !== 'PATH'))})
VALID_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ROOT = os.path.realpath(os.getcwd())

def is_dangerous_env_key(k, is_extra=False):
  if not isinstance(k, str):
    return True
  if is_extra and not VALID_ENV_KEY_RE.match(k):
    return True
  upper = k.upper()
  if is_extra and upper == "PATH":
    return True
  if upper in SCRUB:
    return True
  if upper.startswith((
    "LD_", "DYLD_", "BASH_FUNC_", "BUN_INSPECT", "BUN_JSC_", "JSC_",
    "NODE_INSPECT", "GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_", "CORECLR_PROFILER", "LUA_INIT_",
  )):
    return True
  if upper.startswith("CARGO_TARGET_") and upper.endswith(("_LINKER", "_RUNNER", "_RUSTFLAGS")):
    return True
  return False

def send(obj):
  if SHUTDOWN_EVENT.is_set():
    return
  with SEND_LOCK:
    if SHUTDOWN_EVENT.is_set():
      return
    try:
      sys.stdout.write(json.dumps(obj) + "\\n")
      sys.stdout.flush()
    except (BrokenPipeError, OSError, ValueError):
      pass

def is_prot_gv(path_str):
  if "\\x00" in path_str:
    return True
  norm = os.path.normpath(path_str)
  parts = [seg.lower() for seg in norm.split(os.sep) if seg and seg != "."]
  for i, seg in enumerate(parts):
    if seg == ".goodvibes":
      if i + 2 >= len(parts) or parts[i + 1] not in ("worktrees", ".worktrees"):
        return True
      if ".goodvibes" in parts[i + 2:]:
        return True
  return False

def is_within_root(path_str):
  try:
    return os.path.commonpath([ROOT, os.path.normpath(path_str)]) == ROOT
  except ValueError:
    return False

def check_gv_path(p):
  if not isinstance(p, str) or not p or "\\x00" in p:
    raise PermissionError("Invalid path")
  full = os.path.abspath(os.path.join(ROOT, p))
  if not is_within_root(full):
    raise PermissionError("Refused access outside remote workspace root")
  if is_prot_gv(full):
    raise PermissionError("Refused access inside .goodvibes/")
  real_full = os.path.realpath(full)
  if not is_within_root(real_full):
    raise PermissionError("Refused symlink escape outside remote workspace root")
  if is_prot_gv(real_full):
    raise PermissionError("Refused symlink escape into .goodvibes/")
  if full != ROOT:
    parent = os.path.dirname(full)
    real_parent = os.path.realpath(parent)
    if not is_within_root(real_parent):
      raise PermissionError("Refused parent symlink escape outside remote workspace root")
    if is_prot_gv(real_parent):
      raise PermissionError("Refused parent symlink escape into .goodvibes/")
  cur = full
  while True:
    if os.path.islink(cur):
      real_cur = os.path.realpath(cur)
      if not is_within_root(real_cur):
        raise PermissionError("Refused symlink escape outside remote workspace root")
      if is_prot_gv(real_cur):
        raise PermissionError("Refused symlink escape into .goodvibes/")
    if cur == ROOT:
      break
    nxt = os.path.dirname(cur)
    if nxt == cur:
      break
    cur = nxt
  return full

def scrub_env(extra):
  env = {k: v for k, v in os.environ.items() if not is_dangerous_env_key(k, is_extra=False)}
  for k, v in (extra or {}).items():
    if not is_dangerous_env_key(k, is_extra=True):
      env[str(k)] = str(v)
  return env

def kill_proc_group(proc, wait_s=1.0):
  try:
    os.killpg(proc.pid, signal.SIGTERM)
  except Exception:
    pass
  try:
    proc.wait(timeout=wait_s)
  except Exception:
    try:
      os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
      pass
    try:
      proc.wait(timeout=min(wait_s, 0.5))
    except Exception:
      pass

def close_pty_entry_fds(entry):
  with entry["cond"]:
    for key in ("fd", "wake_r", "wake_w"):
      fd_val = entry.get(key)
      if fd_val is not None:
        entry[key] = None
        try:
          os.close(fd_val)
        except OSError:
          pass

def pty_stream_loop(pty_id, entry):
  proc = entry["proc"]
  try:
    while True:
      with entry["cond"]:
        if entry["closed"] or entry["fd"] is None or pty_id not in PTYS:
          break
        fd = entry["fd"]
        wake_r = entry["wake_r"]
        entry["active_io"] += 1
      try:
        try:
          watch = [fd, wake_r] if wake_r is not None else [fd]
          r, _, _ = select.select(watch, [], [], 0.25)
        except (OSError, ValueError):
          break
        if entry["closed"] or (wake_r is not None and wake_r in r):
          break
        if fd in r:
          try:
            data = os.read(fd, 8192)
          except (OSError, ValueError):
            break
          if not data:
            break
          send({"jsonrpc": "2.0", "method": "pty/data", "params": {"ptyId": pty_id, "data": data.decode("utf-8", errors="replace")}})
        elif proc.poll() is not None:
          break
      finally:
        with entry["cond"]:
          entry["active_io"] -= 1
          if entry["active_io"] == 0:
            entry["cond"].notify_all()
  finally:
    send({"jsonrpc": "2.0", "method": "pty/exit", "params": {"ptyId": pty_id, "exitCode": proc.poll()}})

def mcp_stream_loop(mcp_id, proc):
  try:
    for line in proc.stdout:
      if mcp_id not in MCPS:
        break
      send({"jsonrpc": "2.0", "method": "mcp/data", "params": {"mcpId": mcp_id, "data": line}})
  except Exception:
    pass
  finally:
    code = proc.poll()
    send({"jsonrpc": "2.0", "method": "mcp/exit", "params": {"mcpId": mcp_id, "exitCode": code}})

def write_regular_file(full, content, create=False):
  real_parent = os.path.realpath(os.path.dirname(full))
  if not is_within_root(real_parent) or is_prot_gv(real_parent):
    raise PermissionError("Refused write outside remote workspace root")
  real_full = os.path.realpath(full)
  if not is_within_root(real_full) or is_prot_gv(real_full):
    raise PermissionError("Refused symlink write outside remote workspace root")
  try:
    lst = os.lstat(full)
    if stat.S_ISLNK(lst.st_mode):
      raise PermissionError("Refused symlink write")
    if not stat.S_ISREG(lst.st_mode):
      raise PermissionError("Refused non-regular file write")
  except FileNotFoundError:
    if not create:
      raise
  flags = os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
  if create:
    flags |= os.O_CREAT
  fd_w = os.open(full, flags, 0o600)
  try:
    st_w = os.fstat(fd_w)
    if not stat.S_ISREG(st_w.st_mode):
      raise PermissionError("Refused non-regular file write")
    os.ftruncate(fd_w, 0)
    with os.fdopen(fd_w, "w", encoding="utf-8") as f:
      fd_w = -1
      f.write(content)
  finally:
    if fd_w >= 0:
      try:
        os.close(fd_w)
      except Exception:
        pass

def handle(req):
  global PTY_SEQ, MCP_SEQ
  rid = req.get("id")
  method = req.get("method")
  params = req.get("params") or {}
  try:
    if method == "ping":
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "cwd": ROOT}})
      return
    if method == "cancel":
      target = params.get("requestId")
      with STATE_LOCK:
        proc = PROCS.get(target)
      if proc and proc.poll() is None:
        kill_proc_group(proc)
      send({"jsonrpc": "2.0", "id": rid, "result": {"cancelled": bool(proc)}})
      return
    if method == "read":
      full = check_gv_path(params["path"])
      if os.path.islink(full):
        raise PermissionError("Refused symlink read")
      raw_start = params.get("startLine")
      raw_end = params.get("endLine")
      start_line = int(raw_start) if isinstance(raw_start, int) and not isinstance(raw_start, bool) and raw_start >= 1 else None
      end_line = int(raw_end) if isinstance(raw_end, int) and not isinstance(raw_end, bool) and raw_end >= 1 else None
      raw_max = params.get("maxBytes", 131072)
      try:
        max_bytes = max(1024, min(1048576, int(raw_max)))
      except Exception:
        max_bytes = 131072
      fd = os.open(full, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
      selected_parts = []
      selected_bytes = 0
      total_lines = 0
      truncated = False
      try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
          raise PermissionError("Refused non-regular file read")
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace", newline="") as f:
          fd = -1
          if start_line is None and end_line is None:
            raw_chunk = f.read(max_bytes + 1)
            if len(raw_chunk) > max_bytes:
              data = raw_chunk[:max_bytes]
              truncated = True
              total_newlines = raw_chunk.count("\\n")
              last_char = raw_chunk[-1]
              while True:
                more = f.read(65536)
                if not more:
                  break
                total_newlines += more.count("\\n")
                last_char = more[-1]
              total_lines = total_newlines + (0 if last_char == "\\n" else 1)
            else:
              data = raw_chunk
              if not data:
                total_lines = 0
              else:
                total_lines = data.count("\\n") + (0 if data.endswith("\\n") else 1)
          else:
            eff_start = start_line or 1
            for line_no, raw_line in enumerate(f, start=1):
              total_lines = line_no
              if line_no < eff_start:
                continue
              if end_line is not None and line_no > end_line:
                continue
              if truncated:
                continue
              line_bytes = len(raw_line.encode("utf-8", errors="replace"))
              if selected_bytes + line_bytes > max_bytes:
                remaining = max(0, max_bytes - selected_bytes)
                if remaining > 0:
                  selected_parts.append(raw_line.encode("utf-8", errors="replace")[:remaining].decode("utf-8", errors="ignore"))
                  selected_bytes = max_bytes
                truncated = True
              else:
                selected_parts.append(raw_line)
                selected_bytes += line_bytes
            data = "".join(selected_parts)
            if data.endswith("\\n"):
              data = data[:-1]
            if data.endswith("\\r"):
              data = data[:-1]
      finally:
        if fd >= 0:
          try:
            os.close(fd)
          except Exception:
            pass
      send({"jsonrpc": "2.0", "id": rid, "result": {
        "content": data,
        "totalLines": total_lines,
        "truncated": truncated,
        **({"startLine": start_line} if start_line is not None else {}),
        **({"endLine": end_line} if end_line is not None else {}),
      }})
      return
    if method == "write":
      full = check_gv_path(params["path"])
      try:
        lst = os.lstat(full)
        if stat.S_ISLNK(lst.st_mode):
          raise PermissionError("Refused symlink write")
        if not stat.S_ISREG(lst.st_mode):
          raise PermissionError("Refused non-regular file write")
      except FileNotFoundError:
        pass
      os.makedirs(os.path.dirname(full), exist_ok=True)
      check_gv_path(params["path"])
      write_regular_file(full, params.get("content", ""), create=True)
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
      max_edit_bytes = 2 * 1024 * 1024
      fd = os.open(full, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
      try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
          raise PermissionError("Refused non-regular file edit")
        if st.st_size > max_edit_bytes:
          raise ValueError(f"Target file exceeds {max_edit_bytes} byte edit limit")
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as f:
          fd = -1
          orig = f.read(max_edit_bytes + 1)
      finally:
        if fd >= 0:
          try:
            os.close(fd)
          except Exception:
            pass
      if len(orig.encode("utf-8")) > max_edit_bytes:
        raise ValueError(f"Target file exceeds {max_edit_bytes} byte edit limit")
      count = orig.count(old_str)
      if count == 0:
        raise ValueError("oldString not found in target file")
      if count > 1 and not replace_all:
        raise ValueError(f"oldString matched {count} times; pass replaceAll=True to replace all")
      updated = orig.replace(old_str, new_str) if replace_all else orig.replace(old_str, new_str, 1)
      write_regular_file(full, updated, create=False)
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "replacements": count if replace_all else 1}})
      return
    if method == "multi_edit":
      full = check_gv_path(params["path"])
      if os.path.islink(full):
        raise PermissionError("Refused symlink multi_edit")
      edits = params.get("edits")
      if not isinstance(edits, list) or len(edits) == 0:
        raise ValueError("multi_edit requires a non-empty edits list")
      max_edit_bytes = 2 * 1024 * 1024
      fd = os.open(full, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
      try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
          raise PermissionError("Refused non-regular file multi_edit")
        if st.st_size > max_edit_bytes:
          raise ValueError(f"Target file exceeds {max_edit_bytes} byte edit limit")
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as f:
          fd = -1
          orig = f.read(max_edit_bytes + 1)
      finally:
        if fd >= 0:
          try:
            os.close(fd)
          except Exception:
            pass
      if len(orig.encode("utf-8")) > max_edit_bytes:
        raise ValueError(f"Target file exceeds {max_edit_bytes} byte edit limit")
      working = orig
      total_replacements = 0
      for idx, raw_e in enumerate(edits):
        if not isinstance(raw_e, dict):
          raise ValueError(f"Edit #{idx + 1} must be an object; no edits applied")
        old_str = raw_e.get("oldString", "")
        new_str = raw_e.get("newString", "")
        replace_all = bool(raw_e.get("replaceAll", False))
        if not isinstance(old_str, str) or not old_str:
          raise ValueError(f"Edit #{idx + 1} requires non-empty target; no edits applied")
        if not isinstance(new_str, str):
          raise ValueError(f"Edit #{idx + 1} replacement must be a string; no edits applied")
        count = working.count(old_str)
        if count == 0:
          raise ValueError(f"Edit #{idx + 1} target not found; no edits applied")
        if count > 1 and not replace_all:
          raise ValueError(f"Edit #{idx + 1} matched {count} times; pass replaceAll=True; no edits applied")
        working = working.replace(old_str, new_str) if replace_all else working.replace(old_str, new_str, 1)
        total_replacements += count if replace_all else 1
      write_regular_file(full, working, create=False)
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "replacements": total_replacements}})
      return
    if method == "find":
      base = check_gv_path(params.get("path", "."))
      if os.path.islink(base):
        raise PermissionError("Refused symlink find")
      pattern = params.get("pattern", "*")
      limit = max(1, min(500, int(params.get("limit", 100))))
      matches = []
      for root_dir, dirs, files in os.walk(base, followlinks=False):
        if not is_within_root(os.path.realpath(root_dir)):
          dirs[:] = []
          continue
        dirs[:] = [d for d in dirs if not is_prot_gv(os.path.join(root_dir, d)) and not os.path.islink(os.path.join(root_dir, d))]
        for name in files:
          full_item = os.path.join(root_dir, name)
          if is_prot_gv(full_item) or os.path.islink(full_item) or not is_within_root(os.path.realpath(full_item)):
            continue
          rel_item = os.path.relpath(full_item, ROOT)
          rel_base = os.path.relpath(full_item, base)
          if (
            fnmatch.fnmatch(name, pattern)
            or fnmatch.fnmatch(rel_item, pattern)
            or fnmatch.fnmatch(rel_base, pattern)
            or (pattern.startswith("**/") and fnmatch.fnmatch(rel_base, pattern[3:]))
          ):
            matches.append(rel_item)
            if len(matches) >= limit:
              break
        if len(matches) >= limit:
          break
      send({"jsonrpc": "2.0", "id": rid, "result": {"files": matches}})
      return
    if method == "grep":
      base = check_gv_path(params.get("path", "."))
      if os.path.islink(base):
        raise PermissionError("Refused symlink grep")
      pattern = params.get("pattern", "")
      if not isinstance(pattern, str) or not pattern:
        raise ValueError("grep requires non-empty pattern")
      use_regex = bool(params.get("regex", False))
      glob_filter = params.get("glob")
      if glob_filter is not None and not isinstance(glob_filter, str):
        glob_filter = None
      limit = max(1, min(500, int(params.get("limit", 200))))
      max_file_bytes = 512 * 1024
      try:
        rx = re.compile(pattern if use_regex else re.escape(pattern))
      except re.error as re_err:
        raise ValueError(f"Invalid grep pattern: {re_err}")
      matches = []
      def matches_glob(full_item):
        if not glob_filter:
          return True
        name = os.path.basename(full_item)
        rel_root = os.path.relpath(full_item, ROOT)
        rel_base = os.path.relpath(full_item, base) if os.path.isdir(base) else name
        if (
          fnmatch.fnmatch(name, glob_filter)
          or fnmatch.fnmatch(rel_root, glob_filter)
          or fnmatch.fnmatch(rel_base, glob_filter)
          or (glob_filter.startswith("**/") and fnmatch.fnmatch(rel_base, glob_filter[3:]))
        ):
          return True
        return False
      def scan_file(full_item):
        if is_prot_gv(full_item) or os.path.islink(full_item) or not is_within_root(os.path.realpath(full_item)):
          return
        if not matches_glob(full_item):
          return
        try:
          fd = os.open(full_item, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        except OSError:
          return
        try:
          st = os.fstat(fd)
          if not stat.S_ISREG(st.st_mode) or st.st_size > max_file_bytes:
            return
          with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as f:
            fd = -1
            content = f.read(max_file_bytes)
        except Exception:
          return
        finally:
          if fd >= 0:
            try:
              os.close(fd)
            except Exception:
              pass
        rel_item = os.path.relpath(full_item, ROOT)
        for lineno, line in enumerate(content.splitlines(), 1):
          if rx.search(line):
            matches.append(f"{rel_item}:{lineno}:{line[:400]}")
            if len(matches) >= limit:
              return
      if os.path.isfile(base):
        scan_file(base)
      else:
        for root_dir, dirs, files in os.walk(base, followlinks=False):
          dirs[:] = [d for d in dirs if not is_prot_gv(os.path.join(root_dir, d)) and not os.path.islink(os.path.join(root_dir, d))]
          for name in files:
            scan_file(os.path.join(root_dir, name))
            if len(matches) >= limit:
              break
          if len(matches) >= limit:
            break
      send({"jsonrpc": "2.0", "id": rid, "result": {"matches": matches}})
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
      wake_r, wake_w = os.pipe()
      entry = {
        "proc": proc,
        "fd": master_fd,
        "wake_r": wake_r,
        "wake_w": wake_w,
        "cond": threading.Condition(),
        "active_io": 0,
        "closed": False,
        "thread": None,
      }
      should_abort = False
      with STATE_LOCK:
        if SHUTDOWN_EVENT.is_set():
          should_abort = True
        else:
          PTY_SEQ += 1
          pty_id = f"pty-{PTY_SEQ}"
          PTYS[pty_id] = entry
      if should_abort:
        try:
          kill_proc_group(proc, wait_s=0.2)
        finally:
          close_pty_entry_fds(entry)
        return
      if bool(params.get("stream", False)):
        t = threading.Thread(target=pty_stream_loop, args=(pty_id, entry), daemon=True)
        entry["thread"] = t
        t.start()
      send({"jsonrpc": "2.0", "id": rid, "result": {"ptyId": pty_id, "pid": proc.pid}})
      return
    if method == "pty_write":
      pty_id = params.get("ptyId")
      entry = PTYS.get(pty_id)
      if not entry:
        raise ValueError(f"Unknown ptyId {pty_id}")
      with entry["cond"]:
        if entry["closed"] or entry["fd"] is None:
          raise ValueError(f"PTY {pty_id} is closed")
        fd = entry["fd"]
        entry["active_io"] += 1
      try:
        os.write(fd, str(params.get("data", "")).encode("utf-8"))
      finally:
        with entry["cond"]:
          entry["active_io"] -= 1
          if entry["active_io"] == 0:
            entry["cond"].notify_all()
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "pty_read":
      pty_id = params.get("ptyId")
      entry = PTYS.get(pty_id)
      if not entry:
        raise ValueError(f"Unknown ptyId {pty_id}")
      timeout_s = max(0.01, min(5.0, float(params.get("timeoutMs", 200)) / 1000.0))
      chunk = ""
      with entry["cond"]:
        if entry["closed"] or entry["fd"] is None:
          raise ValueError(f"PTY {pty_id} is closed")
        fd = entry["fd"]
        wake_r = entry["wake_r"]
        entry["active_io"] += 1
      try:
        try:
          watch = [fd, wake_r] if wake_r is not None else [fd]
          r, _, _ = select.select(watch, [], [], timeout_s)
        except (OSError, ValueError):
          r = []
        if not entry["closed"] and fd in r:
          try:
            chunk = os.read(fd, 16384).decode("utf-8", errors="replace")
          except OSError as oe:
            if oe.errno != errno.EIO and not entry["closed"]:
              raise
      finally:
        with entry["cond"]:
          entry["active_io"] -= 1
          if entry["active_io"] == 0:
            entry["cond"].notify_all()
      send({"jsonrpc": "2.0", "id": rid, "result": {"data": chunk, "exited": entry["proc"].poll() is not None}})
      return
    if method == "pty_resize":
      pty_id = params.get("ptyId")
      entry = PTYS.get(pty_id)
      if not entry:
        raise ValueError(f"Unknown ptyId {pty_id}")
      cols = max(1, min(1000, int(params.get("cols", 80))))
      rows = max(1, min(500, int(params.get("rows", 24))))
      with entry["cond"]:
        if entry["closed"] or entry["fd"] is None:
          raise ValueError(f"PTY {pty_id} is closed")
        fd = entry["fd"]
        entry["active_io"] += 1
      try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
      finally:
        with entry["cond"]:
          entry["active_io"] -= 1
          if entry["active_io"] == 0:
            entry["cond"].notify_all()
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "pty_close":
      pty_id = params.get("ptyId")
      with STATE_LOCK:
        entry = PTYS.pop(pty_id, None)
      if entry:
        with entry["cond"]:
          entry["closed"] = True
          wake_w = entry.get("wake_w")
        if wake_w is not None:
          try:
            os.write(wake_w, b"x")
          except OSError:
            pass
        if entry["proc"].poll() is None:
          kill_proc_group(entry["proc"])
        with entry["cond"]:
          entry["cond"].wait_for(lambda: entry["active_io"] == 0, timeout=1.5)
        t = entry.get("thread")
        if t is not None:
          t.join(timeout=1.0)
        close_pty_entry_fds(entry)
      send({"jsonrpc": "2.0", "id": rid, "result": {"closed": bool(entry)}})
      return
    if method == "mcp_spawn":
      argv = params.get("argv")
      if not isinstance(argv, list) or len(argv) == 0:
        raise ValueError("mcp_spawn requires non-empty argv")
      cwd = check_gv_path(params.get("cwd", "."))
      proc = subprocess.Popen(
        [str(x) for x in argv],
        cwd=cwd,
        env=scrub_env(params.get("env")),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        start_new_session=True,
        close_fds=True,
      )
      should_abort = False
      with STATE_LOCK:
        if SHUTDOWN_EVENT.is_set():
          should_abort = True
        else:
          MCP_SEQ += 1
          mcp_id = f"mcp-{MCP_SEQ}"
          MCPS[mcp_id] = {"proc": proc, "lock": threading.Lock()}
      if should_abort:
        try:
          if proc.stdin:
            proc.stdin.close()
        except Exception:
          pass
        kill_proc_group(proc, wait_s=0.2)
        return
      threading.Thread(target=mcp_stream_loop, args=(mcp_id, proc), daemon=True).start()
      send({"jsonrpc": "2.0", "id": rid, "result": {"mcpId": mcp_id, "pid": proc.pid}})
      return
    if method == "mcp_send":
      mcp_id = params.get("mcpId")
      with STATE_LOCK:
        entry = MCPS.get(mcp_id)
      if not entry:
        raise ValueError(f"Unknown mcpId {mcp_id}")
      payload = str(params.get("data", ""))
      if not payload.endswith("\\n"):
        payload += "\\n"
      with entry["lock"]:
        proc = entry["proc"]
        if not proc or not proc.stdin or proc.stdin.closed:
          raise ValueError(f"MCP process {mcp_id} stdin is closed")
        proc.stdin.write(payload)
        proc.stdin.flush()
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "mcp_close":
      mcp_id = params.get("mcpId")
      with STATE_LOCK:
        entry = MCPS.pop(mcp_id, None)
      if entry:
        proc = entry["proc"]
        with entry["lock"]:
          try:
            if proc.stdin:
              proc.stdin.close()
          except Exception:
            pass
        if proc.poll() is None:
          kill_proc_group(proc)
      send({"jsonrpc": "2.0", "id": rid, "result": {"closed": bool(entry)}})
      return
    if method == "exec":
      cmd = params.get("command", "")
      cwd = check_gv_path(params.get("cwd", "."))
      raw_timeout = params.get("timeoutMs", 60000)
      try:
        timeout_ms = float(raw_timeout)
      except Exception:
        raise ValueError("exec timeoutMs must be a finite positive number")
      if not math.isfinite(timeout_ms) or timeout_ms <= 0:
        raise ValueError("exec timeoutMs must be a finite positive number")
      timeout_s = min(600.0, timeout_ms / 1000.0)
      raw_max = params.get("maxOutputBytes", 262144)
      try:
        max_bytes = max(1024, min(4194304, int(raw_max)))
      except Exception:
        max_bytes = 262144
      stream_chunks = bool(params.get("stream", False))
      proc = subprocess.Popen(
        ["/bin/sh", "-c", cmd],
        cwd=cwd,
        env=scrub_env(params.get("env")),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
        close_fds=True,
      )
      should_abort = False
      with STATE_LOCK:
        if SHUTDOWN_EVENT.is_set():
          should_abort = True
        else:
          PROCS[rid] = proc
      if should_abort:
        kill_proc_group(proc, wait_s=0.2)
        return
      out_buf = bytearray()
      err_buf = bytearray()
      truncated = False
      deadline = time.monotonic() + timeout_s
      fds = {proc.stdout.fileno(): ("stdout", out_buf), proc.stderr.fileno(): ("stderr", err_buf)}
      for fd_num in list(fds.keys()):
        fl = fcntl.fcntl(fd_num, fcntl.F_GETFL)
        fcntl.fcntl(fd_num, fcntl.F_SETFL, fl | os.O_NONBLOCK)
      try:
        while fds:
          remaining = deadline - time.monotonic()
          if remaining <= 0:
            kill_proc_group(proc)
            raise TimeoutError("Remote exec timed out and process group was terminated")
          ready, _, _ = select.select(list(fds.keys()), [], [], min(0.1, remaining))
          for fd_num in ready:
            stream_name, target_buf = fds[fd_num]
            try:
              chunk = os.read(fd_num, 8192)
            except BlockingIOError:
              continue
            except OSError:
              chunk = b""
            if not chunk:
              del fds[fd_num]
              continue
            if stream_chunks:
              send({"jsonrpc": "2.0", "method": "exec/chunk", "params": {"requestId": rid, "stream": stream_name, "data": chunk.decode("utf-8", errors="replace")}})
            room = max_bytes - (len(out_buf) + len(err_buf))
            if room > 0:
              target_buf.extend(chunk[:room])
              if len(chunk) > room:
                truncated = True
            else:
              truncated = True
        remaining = max(0.05, deadline - time.monotonic())
        proc.wait(timeout=remaining)
      except subprocess.TimeoutExpired:
        kill_proc_group(proc)
        raise TimeoutError("Remote exec timed out and process group was terminated")
      finally:
        with STATE_LOCK:
          PROCS.pop(rid, None)
        try:
          proc.stdout.close()
        except Exception:
          pass
        try:
          proc.stderr.close()
        except Exception:
          pass
      send({
        "jsonrpc": "2.0",
        "id": rid,
        "result": {
          "exitCode": proc.returncode,
          "stdout": out_buf.decode("utf-8", errors="replace"),
          "stderr": err_buf.decode("utf-8", errors="replace"),
          "truncated": truncated,
        },
      })
      return
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"Unknown method {method}"}})
  except Exception as e:
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": str(e)}})

def cleanup_all_children():
  global IN_CLEANUP
  IN_CLEANUP = True
  SHUTDOWN_EVENT.set()
  with STATE_LOCK:
    procs_snapshot = list(PROCS.values())
    PROCS.clear()
    ptys_snapshot = list(PTYS.values())
    PTYS.clear()
    mcps_snapshot = list(MCPS.values())
    MCPS.clear()
  live_procs = []
  for proc in procs_snapshot:
    if proc.poll() is None:
      try:
        os.killpg(proc.pid, signal.SIGTERM)
      except Exception:
        pass
      live_procs.append(proc)
  for entry in ptys_snapshot:
    try:
      with entry["cond"]:
        entry["closed"] = True
        wake_w = entry.get("wake_w")
      if wake_w is not None:
        try:
          os.write(wake_w, b"x")
        except OSError:
          pass
      if entry["proc"].poll() is None:
        try:
          os.killpg(entry["proc"].pid, signal.SIGTERM)
        except Exception:
          pass
        live_procs.append(entry["proc"])
    except Exception:
      pass
  for entry in mcps_snapshot:
    proc = entry["proc"]
    with entry["lock"]:
      try:
        if proc.stdin:
          proc.stdin.close()
      except Exception:
        pass
    if proc.poll() is None:
      try:
        os.killpg(proc.pid, signal.SIGTERM)
      except Exception:
        pass
      live_procs.append(proc)
  deadline = time.monotonic() + 0.25
  for proc in live_procs:
    rem = max(0.0, deadline - time.monotonic())
    if proc.poll() is None:
      try:
        proc.wait(timeout=rem)
      except Exception:
        pass
    if proc.poll() is None:
      try:
        os.killpg(proc.pid, signal.SIGKILL)
      except Exception:
        pass
      try:
        proc.wait(timeout=0.1)
      except Exception:
        pass
  for entry in ptys_snapshot:
    try:
      t = entry.get("thread")
      if t is not None:
        t.join(timeout=0.1)
      close_pty_entry_fds(entry)
    except Exception:
      pass

def _on_shutdown_signal(signum, frame):
  SHUTDOWN_EVENT.set()
  if not IN_CLEANUP:
    raise SystemExit(0)

for _sig_name in ("SIGTERM", "SIGHUP", "SIGINT"):
  _sig = getattr(signal, _sig_name, None)
  if _sig is not None:
    try:
      signal.signal(_sig, _on_shutdown_signal)
    except Exception:
      pass

try:
  for line in sys.stdin:
    if SHUTDOWN_EVENT.is_set():
      break
    line = line.strip()
    if not line:
      continue
    try:
      req = json.loads(line)
    except Exception:
      continue
    threading.Thread(target=handle, args=(req,), daemon=True).start()
finally:
  cleanup_all_children()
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

export interface SshNotification {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export type SshToolMethod =
  | 'read'
  | 'write'
  | 'edit'
  | 'multi_edit'
  | 'find'
  | 'grep'
  | 'exec'
  | 'pty_open'
  | 'pty_write'
  | 'pty_read'
  | 'pty_resize'
  | 'pty_close'
  | 'mcp_spawn'
  | 'mcp_send'
  | 'mcp_close';

/**
 * Local-policy-gated SSH JSON-RPC 2.0 remote tool transport.
 * Every remote call MUST pass `authorize(...)` locally BEFORE any frame is written to SSH stdin.
 */
export class SshToolShimClient {
  private proc?: ContainedProcessHandle | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void }>();
  private readonly notificationListeners = new Set<(note: SshNotification) => void>();
  private stderrTail = '';
  private closed = false;

  constructor(
    readonly target: ParsedSshTarget,
    private readonly authorize: SshLocalAuthorizer,
    private readonly options?: {
      readonly cwd?: string | undefined;
      readonly connectTimeoutSec?: number | undefined;
      readonly pingTimeoutMs?: number | undefined;
      readonly defaultCallTimeoutMs?: number | undefined;
      readonly spawnImpl?: ((argv: readonly string[]) => ContainedProcessHandle) | undefined;
      readonly onNotification?: ((note: SshNotification) => void) | undefined;
    },
  ) {
    if (options?.onNotification) {
      this.notificationListeners.add(options.onNotification);
    }
  }

  onNotification(listener: (note: SshNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  getLastStderr(): string {
    return this.stderrTail;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    this.closed = false;
    this.stderrTail = '';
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
    void this.readStderrLoop(proc);
    try {
      const pingTimeout = this.options?.pingTimeoutMs ?? ((this.options?.connectTimeoutSec ?? 15) * 1000 + 2_000);
      await this.callRaw('ping', {}, pingTimeout);
    } catch (err) {
      if (this.proc !== proc) {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      }
      await this.close();
      const suffix = this.stderrTail.trim() ? ` (${redactLocalText(this.stderrTail.trim()).slice(0, 300)})` : '';
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`${msg}${suffix}`);
    }
  }

  private async readStderrLoop(proc: ContainedProcessHandle): Promise<void> {
    if (!proc.stderr) return;
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (!this.closed && this.proc === proc) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        this.stderrTail += decoder.decode(value, { stream: true });
        if (this.stderrTail.length > MAX_SSH_STDERR_CAPTURE_BYTES) {
          this.stderrTail = this.stderrTail.slice(-MAX_SSH_STDERR_CAPTURE_BYTES);
        }
      }
    } catch { /* ignore */ } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  private async readLoop(proc: ContainedProcessHandle): Promise<void> {
    if (!proc.stdout) return;
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let overflowed = false;
    try {
      while (!this.closed && this.proc === proc) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        buf += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buf, 'utf8') > MAX_SSH_STDOUT_BUFFER_BYTES) {
          overflowed = true;
          break;
        }
        while (true) {
          const idx = buf.indexOf('\n');
          if (idx === -1) break;
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as {
              id?: number;
              method?: string;
              params?: Record<string, unknown>;
              result?: unknown;
              error?: { message?: string };
            };
            if (typeof msg.id === 'number') {
              const p = this.pending.get(msg.id);
              if (p) {
                this.pending.delete(msg.id);
                if (msg.error) p.reject(new Error(redactLocalText(msg.error.message ?? 'SSH remote tool error')));
                else p.resolve(msg.result);
              }
            } else if (typeof msg.method === 'string') {
              const note: SshNotification = {
                method: msg.method,
                params: msg.params && typeof msg.params === 'object' ? msg.params : {},
              };
              for (const fn of [...this.notificationListeners]) {
                try { fn(note); } catch { /* isolate listener errors */ }
              }
            }
          } catch { /* ignore non-JSON diagnostic line */ }
        }
      }
    } catch { /* stream closed */ } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
      const detail = overflowed
        ? `SSH transport to "${this.target.destination}" exceeded ${MAX_SSH_STDOUT_BUFFER_BYTES} byte stdout frame cap`
        : `SSH transport to "${this.target.destination}" disconnected${this.stderrTail.trim() ? `: ${redactLocalText(this.stderrTail.trim()).slice(0, 240)}` : ''}`;
      for (const p of this.pending.values()) {
        p.reject(new Error(detail));
      }
      this.pending.clear();
      if (overflowed) {
        // Keep `this.proc` intact so `this.close()` runs full SIGTERM -> 1s -> SIGKILL escalation.
        void this.close();
      } else if (this.proc === proc) {
        this.proc = undefined;
      }
    }
  }

  private sendCancelBestEffort(requestId: number): void {
    if (!this.proc?.stdin || this.closed) return;
    try {
      const cancelId = this.nextId++;
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: cancelId, method: 'cancel', params: { requestId } })}\n`);
    } catch { /* ignore */ }
  }

  private async callRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.proc?.stdin) throw new Error('SSH remote tool transport is not started.');
    if (signal?.aborted) {
      throw new Error(`SSH remote "${method}" aborted`);
    }
    const effectiveTimeout = timeoutMs ?? this.options?.defaultCallTimeoutMs ?? 60_000;
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (this.pending.delete(id)) {
          cleanup();
          this.sendCancelBestEffort(id);
          reject(new Error(`SSH remote "${method}" aborted`));
        }
      };
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          cleanup();
          this.sendCancelBestEffort(id);
          reject(new Error(`SSH remote "${method}" timed out after ${effectiveTimeout}ms`));
        }
      }, effectiveTimeout);
      (timer as unknown as { unref?: () => void }).unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => { cleanup(); resolve(v); },
        reject: (e) => { cleanup(); reject(e); },
      });
      try {
        this.proc!.stdin!.write(payload);
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Authorize locally first, scrub env on exec/pty/mcp, honor AbortSignal cancellation, then dispatch over SSH stdio. */
  async invokeTool(
    tool: SshToolMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new Error(`Remote SSH tool "${tool}" aborted`);
    }
    if (tool === 'pty_open') {
      validatePtyOpenOptions(params as RemotePtyOpenOptions);
    }
    if (tool === 'exec' && params['timeoutMs'] !== undefined) {
      const t = Number(params['timeoutMs']);
      if (!Number.isFinite(t) || t <= 0) {
        throw new Error(`Remote SSH exec timeoutMs must be a finite positive number (got ${String(params['timeoutMs'])})`);
      }
    }
    const decision = await this.authorize(tool, params, signal);
    if (!decision.allowed) {
      throw new Error(`Remote SSH tool "${tool}" denied locally: ${decision.reason ?? 'policy refusal'}`);
    }
    const safeParams =
      (tool === 'exec' || tool === 'pty_open' || tool === 'mcp_spawn') && params['env'] && typeof params['env'] === 'object'
        ? { ...params, env: sanitizeRemoteEnv(params['env'] as Record<string, string | undefined>) }
        : params;
    const callTimeout =
      tool === 'exec' && typeof safeParams['timeoutMs'] === 'number' && Number.isFinite(safeParams['timeoutMs'])
        ? Math.min(610_000, Math.max(5_000, safeParams['timeoutMs'] + 5_000))
        : undefined;
    return this.callRaw(tool, safeParams, callTimeout, signal);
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
      if (proc.exited && typeof proc.exited.then === 'function') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let exitedCleanly = false;
        try {
          await Promise.race([
            proc.exited.then(() => { exitedCleanly = true; }, () => { exitedCleanly = true; }),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 1000);
              (timer as unknown as { unref?: () => void }).unref?.();
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (!exitedCleanly) {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
  }
}

/**
 * Strict allowlist of tools permitted in an `--ssh` remote session:
 * - Workspace/shell tools (`read`, `write`, `edit`, `multi_edit`, `exec`, `glob`, `grep`) are
 *   rewritten below to dispatch exclusively through `sshClient` on the remote host.
 * - `fetch`, `web_search`, and `todo` have no local filesystem or shell execution surface.
 * Every other registered tool (local builtins, restored MCP tools, plugin tools, opt-in module
 * tools) is unregistered fail-closed so `--ssh` can NEVER silently execute locally.
 */
const SSH_SAFE_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'multi_edit',
  'exec',
  'glob',
  'grep',
  'fetch',
  'web_search',
  'todo',
]);

/**
 * Override daemon `ToolRegistry` workspace/shell tools (`read`, `write`, `edit`, `multi_edit`,
 * `exec`, `glob`, `grep`) so EVERY LLM turn routes through `sshClient` on the remote host
 * and removes local-only disk/shell tools so `--ssh` can NEVER silently fall back to local execution.
 */
export function installSshToolOverrides(registry: ToolRegistry, sshClient: SshToolShimClient): readonly string[] {
  const overridden: string[] = [];
  const wrapTool = (
    name: string,
    handler: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<{ readonly ok: boolean; readonly output: string; readonly summary?: string; readonly error?: string }>,
  ): void => {
    const existing = registry.get(name);
    if (!existing) return;
    const wrapped: CoreToolDefinition = {
      ...existing,
      description: `${existing.description} [SSH remote: ${sshClient.target.destination}]`,
      execute: async (rawInput, ctx) => {
        const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
        try {
          const res = await handler(input, ctx.signal);
          const extraSecrets = ctx.secretValuesProvider?.();
          return {
            ok: res.ok,
            output: redactLocalText(res.output, extraSecrets),
            ...(res.summary ? { summary: redactLocalText(res.summary, extraSecrets) } : {}),
            ...(res.error ? { error: redactLocalText(res.error, extraSecrets) } : {}),
          };
        } catch (err) {
          const msg = redactLocalText(err instanceof Error ? err.message : String(err), ctx.secretValuesProvider?.());
          return { ok: false, output: msg, error: msg };
        }
      },
    };
    registry.register(wrapped);
    overridden.push(name);
  };

  wrapTool('read', async (input, signal) => {
    const path = String(input['path'] ?? '');
    const start =
      typeof input['startLine'] === 'number' && input['startLine'] > 0
        ? Math.floor(input['startLine'])
        : typeof input['offset'] === 'number' && input['offset'] > 0
          ? Math.floor(input['offset'])
          : 1;
    const end =
      typeof input['endLine'] === 'number' && input['endLine'] > 0
        ? Math.floor(input['endLine'])
        : typeof input['limit'] === 'number' && input['limit'] > 0
          ? start + Math.floor(input['limit']) - 1
          : start + 399;
    const res = await sshClient.invokeTool('read', { path, startLine: start, endLine: end }, signal) as {
      content?: string;
      totalLines?: number;
      truncated?: boolean;
    };
    const content = typeof res?.content === 'string' ? res.content : '';
    const totalLines = typeof res?.totalLines === 'number' && Number.isFinite(res.totalLines)
      ? res.totalLines
      : (content ? content.split('\n').length : 0);
    const truncated = Boolean(res?.truncated);
    const lines = content.length > 0 ? content.split('\n') : [];
    const numbered = start <= end && lines.length > 0
      ? lines.map((l, i) => `${start + i}: ${l}`).join('\n')
      : '';
    const output = truncated
      ? `${numbered}${numbered ? '\n' : ''}[Truncated at 128 KiB byte cap — narrow startLine/endLine to read more]`
      : numbered;
    return {
      ok: true,
      output,
      summary: `Read ${path} (${totalLines} total lines${truncated ? ', truncated' : ''}) over SSH`,
    };
  });

  wrapTool('write', async (input, signal) => {
    const path = String(input['path'] ?? '');
    const content = String(input['content'] ?? '');
    await sshClient.invokeTool('write', { path, content }, signal);
    return { ok: true, output: `Wrote ${content.length} bytes to ${path} on ${sshClient.target.destination}`, summary: `Wrote ${path} over SSH` };
  });

  wrapTool('edit', async (input, signal) => {
    const path = String(input['path'] ?? '');
    const rawTarget = typeof input['target'] === 'string'
      ? input['target']
      : typeof input['oldString'] === 'string'
        ? input['oldString']
        : typeof input['old_string'] === 'string'
          ? input['old_string']
          : undefined;
    const rawReplacement = typeof input['replacement'] === 'string'
      ? input['replacement']
      : typeof input['newString'] === 'string'
        ? input['newString']
        : typeof input['new_string'] === 'string'
          ? input['new_string']
          : undefined;
    const resolved = resolveEditText({
      find: rawTarget,
      find_base64: typeof input['find_base64'] === 'string' ? input['find_base64'] : undefined,
      replace: rawReplacement,
      replace_base64: typeof input['replace_base64'] === 'string' ? input['replace_base64'] : undefined,
    });
    if (!resolved.ok) {
      return { ok: false, output: resolved.error, error: resolved.error };
    }
    const replaceAll = Boolean(input['replaceAll'] ?? input['replace_all'] ?? (input['occurrence'] === 'all'));
    const res = await sshClient.invokeTool('edit', {
      path,
      oldString: resolved.find,
      newString: resolved.replace,
      replaceAll,
    }, signal) as { replacements?: number };
    const count = typeof res?.replacements === 'number' ? res.replacements : 1;
    return { ok: true, output: `Edited ${path} (${count} replacement${count === 1 ? '' : 's'}) on ${sshClient.target.destination}`, summary: `Edited ${path} over SSH` };
  });

  wrapTool('multi_edit', async (input, signal) => {
    const path = String(input['path'] ?? '');
    const rawEdits = Array.isArray(input['edits']) ? input['edits'] : [];
    const edits = rawEdits.map((rawEdit) => {
      const e = (rawEdit && typeof rawEdit === 'object' ? rawEdit : {}) as Record<string, unknown>;
      return {
        oldString: String(e['target'] ?? e['oldString'] ?? e['old_string'] ?? ''),
        newString: String(e['replacement'] ?? e['newString'] ?? e['new_string'] ?? ''),
        replaceAll: Boolean(e['replaceAll'] ?? e['replace_all'] ?? false),
      };
    });
    const res = await sshClient.invokeTool('multi_edit', { path, edits }, signal) as { replacements?: number };
    const total = typeof res?.replacements === 'number' ? res.replacements : edits.length;
    return { ok: true, output: `Applied ${edits.length} edits (${total} replacements) to ${path} on ${sshClient.target.destination}`, summary: `Multi-edited ${path} over SSH` };
  });

  wrapTool('exec', async (input, signal) => {
    const command = String(input['command'] ?? '');
    const cwd = typeof input['cwd'] === 'string' && input['cwd'].trim() ? input['cwd'] : '.';
    const timeoutMs = typeof input['timeoutMs'] === 'number' && Number.isFinite(input['timeoutMs']) && input['timeoutMs'] > 0
      ? input['timeoutMs']
      : 60_000;
    const res = await sshClient.invokeTool('exec', {
      command,
      cwd,
      timeoutMs,
      maxOutputBytes: DEFAULT_SSH_EXEC_MAX_OUTPUT_BYTES,
    }, signal) as { stdout?: string; stderr?: string; exitCode?: number; truncated?: boolean };
    const stdout = typeof res?.stdout === 'string' ? res.stdout : '';
    const stderr = typeof res?.stderr === 'string' ? res.stderr : '';
    const exitCode = typeof res?.exitCode === 'number' ? res.exitCode : 0;
    const combined = [stdout, stderr ? `[stderr]\n${stderr}` : ''].filter(Boolean).join('\n');
    return {
      ok: exitCode === 0,
      output: combined || `(exit ${exitCode})`,
      summary: `exit ${exitCode}${res?.truncated ? ' (truncated)' : ''} over SSH`,
      ...(exitCode !== 0 ? { error: `Remote command exited with status ${exitCode}` } : {}),
    };
  });

  wrapTool('glob', async (input, signal) => {
    const pattern = String(input['pattern'] ?? '*');
    const rawDir = typeof input['dir'] === 'string' && input['dir'].trim()
      ? input['dir']
      : typeof input['path'] === 'string' && input['path'].trim()
        ? input['path']
        : '.';
    const rawLimit = typeof input['maxResults'] === 'number' && input['maxResults'] > 0
      ? Math.floor(input['maxResults'])
      : typeof input['limit'] === 'number' && input['limit'] > 0
        ? Math.floor(input['limit'])
        : 200;
    const res = await sshClient.invokeTool('find', { path: rawDir, pattern, limit: rawLimit }, signal) as { files?: string[] };
    const files = Array.isArray(res?.files) ? res.files : [];
    return { ok: true, output: files.join('\n') || '(no matches)', summary: `${files.length} files over SSH` };
  });

  wrapTool('grep', async (input, signal) => {
    const pattern = String(input['query'] ?? input['pattern'] ?? '');
    const rawDir = typeof input['dir'] === 'string' && input['dir'].trim()
      ? input['dir']
      : typeof input['path'] === 'string' && input['path'].trim()
        ? input['path']
        : '.';
    const regex = Boolean(input['regex'] ?? false);
    const glob = typeof input['glob'] === 'string' && input['glob'].trim() ? input['glob'] : undefined;
    const rawLimit = typeof input['maxMatches'] === 'number' && input['maxMatches'] > 0
      ? Math.floor(input['maxMatches'])
      : typeof input['limit'] === 'number' && input['limit'] > 0
        ? Math.floor(input['limit'])
        : 200;
    const res = await sshClient.invokeTool('grep', {
      path: rawDir,
      pattern,
      regex,
      ...(glob ? { glob } : {}),
      limit: rawLimit,
    }, signal) as { matches?: string[] };
    const matches = Array.isArray(res?.matches) ? res.matches : [];
    return { ok: true, output: matches.join('\n') || '(no matches)', summary: `${matches.length} matches over SSH` };
  });

  for (const tool of registry.list()) {
    if (!SSH_SAFE_TOOL_ALLOWLIST.has(tool.name)) {
      registry.unregister(tool.name);
    }
  }

  // Lock the ToolRegistry fail-closed so mid-session module activation, MCP server
  // registration, or plugin reloads can NEVER register local tools or overwrite remote
  // SSH tool wrappers after startup.
  const lockedRemoteTools = new Set<string>(overridden);
  const originalRegister = registry.register.bind(registry);
  registry.register = (tool: CoreToolDefinition): void => {
    if (!SSH_SAFE_TOOL_ALLOWLIST.has(tool.name) || lockedRemoteTools.has(tool.name)) {
      throw new Error(
        `Refused registering local tool "${tool.name}" while --ssh remote-only isolation is active`,
      );
    }
    originalRegister(tool);
  };
  registry.registerModuleTool = (reg): void => {
    throw new Error(
      `Refused registering module tool "${reg.name}" while --ssh remote-only isolation is active`,
    );
  };

  return overridden;
}
