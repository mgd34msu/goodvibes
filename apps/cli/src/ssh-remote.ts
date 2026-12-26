import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { NdjsonLineBuffer, readJsonLine, tooLargeText } from '@goodvibes/driver-core';
import {
  DANGEROUS_INJECTION_ENV_KEYS,
  SILENCE_MS,
  spawnContainedProcess,
  stripDynamicLinkerEnv,
  type ContainedProcessHandle,
} from '@goodvibes/sandbox';
import {
  ATTACHMENT_PATH,
  MAX_EXEC_OUTPUT_BYTES,
  remoteExecInput,
  resolveEditText,
  type CoreToolDefinition,
  type ToolActivityContext,
  type ToolExecutionContext,
  type ToolRegistry,
  type ToolRunOutput,
} from '@goodvibes/tools-core';
import { firstChars, lastChars, unrefTimer } from '@goodvibes/contracts';
import { createRemoteReader, placeThere, PYTHON_SSH_FILES, throughLinks, type JudgedCall, type PlaceThere } from './ssh-files.ts';
import {
  PYTHON_SSH_COMMANDS,
  readRemoteCommand,
  RemoteCommandError,
  type RemoteCommandAnswer,
  type RemoteCommandResult,
  type RemoteOutputListener,
  unsureWords,
} from './ssh-commands.ts';
import {
  PYTHON_SSH_PTY_KEEPER_DISPATCH,
  PYTHON_SSH_PTY_KEEPER_HELPERS,
} from './ssh-pty-keeper.ts';
import {
  parseSshTarget,
  SAFE_SSH_HOST_RE,
  SAFE_SSH_USER_RE,
  type ParsedSshTarget,
} from './ssh-target.ts';

export { parseSshTarget, SAFE_SSH_HOST_RE, SAFE_SSH_USER_RE, type ParsedSshTarget };
export { RemoteCommandError, type RemoteCommandResult, type RemoteOutputListener };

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

export const MAX_SSH_STDERR_CAPTURE_BYTES = 8 * 1024;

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

export function posixSingleQuote(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Remote path contains illegal control characters.');
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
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
  readonly keepAlive?: boolean | undefined;
  readonly ptyId?: string | undefined;
  readonly idleTtlSec?: number | undefined;
  readonly replayMaxBytes?: number | undefined;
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
import base64, codecs, errno, fcntl, fnmatch, json, math, os, pty, re, select, shutil, signal, stat, struct, subprocess, sys, tempfile, termios, threading, time

SEND_LOCK = threading.Lock()
STATE_LOCK = threading.RLock()
SHUTDOWN_EVENT = threading.Event()
IN_CLEANUP = False
PTYS = {}
MCPS = {}
PTY_SEQ = 0
MCP_SEQ = 0
SCRUB = set(${JSON.stringify([...SCRUBBED_REMOTE_ENV_VARS].filter((k) => k !== 'PATH'))})
VALID_ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ROOT = os.path.realpath(os.getcwd())

${PYTHON_SSH_PTY_KEEPER_HELPERS}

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

${PYTHON_SSH_FILES}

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

${PYTHON_SSH_COMMANDS}

def handle(req):
  global PTY_SEQ, MCP_SEQ
  rid = req.get("id")
  method = req.get("method")
  params = req.get("params") or {}
  try:
    if method == "ping":
      open_outputs(params.get("outputs"))
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True, "cwd": ROOT, "runId": RUN_ID, "pid": os.getpid()}})
      return
    if method == "cancel":
      if params.get("requestId") in READS:
        READS[params["requestId"]] = True
      end_command(params.get("requestId"), "stopped")
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "end_run":
      send({"jsonrpc": "2.0", "id": rid, "result": end_run(params["runId"], int(params["pid"]), params["requests"], float(params["seconds"]))})
      return
    if method == "place":
      raise Behind(look_behind(params["path"]))
    if method == "read":
      THIS_READ.rid = rid
      try:
        full = kept_output(params["path"]) or place_of(params)
        result = read_path(full, params)
      except OSError as err:
        raise NotRead(why_not_read(params, err))
      finally:
        READS.pop(rid, None)
      send({"jsonrpc": "2.0", "id": rid, "result": result})
      return
    if method == "write":
      full = place_of(params)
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
      full = place_of(params)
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
      full = place_of(params)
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
${PYTHON_SSH_PTY_KEEPER_DISPATCH}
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
      run_command(rid, params)
      return
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"Unknown method {method}"}})
  except Behind as e:
    send({"jsonrpc": "2.0", "id": rid, "result": {"behind": e.args[0], "root": ROOT}})
  except Exception as e:
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": str(e)}})

def cleanup_all_children():
  global IN_CLEANUP
  IN_CLEANUP = True
  SHUTDOWN_EVENT.set()
  ending_commands = threading.Thread(target=end_all_commands, daemon=True)
  ending_commands.start()
  cleanup_keeper_attachments()
  with STATE_LOCK:
    ptys_snapshot = list(PTYS.values())
    PTYS.clear()
    mcps_snapshot = list(MCPS.values())
    MCPS.clear()
  live_procs = []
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
  ending_commands.join()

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
    if req.get("method") == "goodbye":
      OUTPUTS["are_done"] = True
      break
    if req.get("method") == "exec/taken":
      output_taken(**req["params"])
      continue
    if req.get("method") == "exec":
      COMMANDS[req.get("id")] = new_command()
    if req.get("method") == "read":
      READS[req.get("id")] = False
    threading.Thread(target=handle, args=(req,), daemon=True).start()
finally:
  cleanup_all_children()
  # A thread that still waits for a line that is gone must not hold up the end
  os._exit(0)
`.trim();

export function buildSshToolShimRemoteCommand(remoteCwd?: string): string {
  // One argument can have 128 KB, which the program would soon not fit into as it is.
  const packed = deflateSync(PYTHON_SSH_TOOL_SHIM).toString('base64');
  const pyCmd = `python3 -u -c "import base64, zlib; exec(zlib.decompress(base64.b64decode('${packed}')))"`;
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
    // Whether the connection lives, not how much a command says, decides about how long is waited for it
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=4',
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
  | 'pty_list'
  | 'pty_attach'
  | 'pty_detach'
  | 'pty_write'
  | 'pty_read'
  | 'pty_resize'
  | 'pty_close'
  | 'mcp_spawn'
  | 'mcp_send'
  | 'mcp_close';

/** So long the connection may say nothing after a stop. Then the command is ended over another one. */
const ANSWERS_A_STOP_WITHIN_MS = 10_000;

/** After so much of an output has been taken, the program there is told. It sends no more than 2 MB ahead of that. */
const TELLS_AFTER_BYTES = 256 * 1024;

/** One connection to the other machine. */
interface Line {
  readonly proc: ContainedProcessHandle;
  lastHeardAt: number;
  /** What its program there is called, once it has answered. */
  run?: { readonly runId: string; readonly pid: number } | undefined;
  /** What became of the commands it was lost with. */
  afterLoss?: Promise<AfterLoss> | undefined;
}

/** The commands of a lost connection. Whether they have ended is undefined when it couldn't be asked. */
interface AfterLoss {
  readonly ended?: boolean | undefined;
  readonly unsure: readonly string[];
}

/** The program of a lost connection, and which of its commands are to be ended. The first of them began at `since`. */
interface LeftRun {
  readonly runId: string;
  readonly pid: number;
  readonly requests: readonly number[];
  readonly since: number;
}

interface PendingCall {
  readonly line: Line;
  readonly resolve: (v: unknown) => void;
  readonly reject: (e: Error) => void;
  readonly isCommand: boolean;
  readonly sentAt: number;
  readonly onOutput?: RemoteOutputListener | undefined;
  /** Until the listener has taken all that came so far. */
  passed: Promise<void>;
  /** How much it has taken that the program there has not been told of. */
  taken: number;
}

class LostLineError extends Error {}

/**
 * Local-policy-gated SSH JSON-RPC 2.0 remote tool transport.
 * Every remote call MUST pass `authorize(...)` locally BEFORE any frame is written to SSH stdin. Only `placeOf` comes
 * earlier: it says what the call is about.
 */
export class SshToolShimClient {
  private line?: Line | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly notificationListeners = new Set<(note: SshNotification) => void>();
  private stderrTail = '';
  private closed = false;
  private hasConnected = false;
  private connecting: Promise<void> | undefined;
  /** Commands of lost connections, to be ended as soon as there is another one. */
  private left: LeftRun[] = [];
  /** The folder there for outputs that are too long to be shown. It goes when this is closed. */
  private readonly outputs = randomUUID();

  constructor(
    readonly target: ParsedSshTarget,
    private readonly authorize: SshLocalAuthorizer,
    private readonly options?: {
      readonly cwd?: string | undefined;
      readonly connectTimeoutSec?: number | undefined;
      readonly pingTimeoutMs?: number | undefined;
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
    if (this.line) return;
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
    const line: Line = { proc, lastHeardAt: Date.now() };
    this.line = line;
    void this.readLoop(line);
    void this.readStderrLoop(line);
    try {
      // SSH itself gives up a computer that can't be reached. This is for one that lets it in and then says nothing.
      const givenUpAfter = this.options?.pingTimeoutMs ?? (this.options?.connectTimeoutSec ?? 15) * 1000 + SILENCE_MS;
      const { runId, pid } = await this.callRaw('ping', { outputs: this.outputs }, givenUpAfter) as { readonly runId?: string; readonly pid?: number };
      if (runId !== undefined && pid !== undefined) line.run = { runId, pid };
    } catch (err) {
      await this.leave(line);
      const suffix = this.stderrTail.trim() ? ` (${firstChars(this.stderrTail.trim(), 300)})` : '';
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`${msg}${suffix}`);
    }
    this.hasConnected = true;
    for (const run of this.left.splice(0)) void this.endRun(run).catch(() => {});
  }

  private async endRun(run: LeftRun): Promise<AfterLoss> {
    const { since, ...left } = run;
    try {
      return await this.callRaw('end_run', { ...left, seconds: (Date.now() - since) / 1_000 }) as AfterLoss;
    } catch (err) {
      this.left.push(run);
      throw err;
    }
  }

  /** Has a connection again after one was lost. */
  private connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.line || !this.hasConnected || this.closed) return Promise.resolve();
    this.connecting = this.start().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  /** Ends the commands of a lost connection. */
  private async endLeft({ run }: Line, requests: readonly number[], since: number): Promise<AfterLoss> {
    const unknown = { unsure: [] };
    if (!run || this.closed) return unknown;
    const left = { ...run, requests, since };
    try {
      await this.connect();
    } catch {
      this.left.push(left);
      return unknown;
    }
    return this.endRun(left).catch(() => unknown);
  }

  private async readStderrLoop(line: Line): Promise<void> {
    if (!line.proc.stderr) return;
    const reader = line.proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (!this.closed && this.line === line) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        this.stderrTail += decoder.decode(value, { stream: true });
        if (this.stderrTail.length > MAX_SSH_STDERR_CAPTURE_BYTES) {
          this.stderrTail = lastChars(this.stderrTail, MAX_SSH_STDERR_CAPTURE_BYTES);
        }
      }
    } catch { /* ignore */ } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  private async readLoop(line: Line): Promise<void> {
    if (!line.proc.stdout) return;
    const reader = line.proc.stdout.getReader();
    const decoder = new TextDecoder();
    // One answer that is too large ends its own call, and the connection goes on.
    const buffer = new NdjsonLineBuffer((answer) => {
      if (answer.answers !== undefined) {
        this.takePending(answer.answers)?.reject(new Error(`${tooLargeText(this.target.destination, answer)} Ask it for less at once.`));
      }
    });
    const take = (message: unknown): void => this.take(message);
    try {
      while (!this.closed && this.line === line) {
        const { value, done } = await reader.read();
        if (done) break;
        line.lastHeardAt = Date.now();
        for (const said of buffer.push(decoder.decode(value, { stream: true }))) {
          const reading = readJsonLine(said, take);
          if (reading) await reading;
          line.lastHeardAt = Date.now();
        }
      }
    } catch { /* stream closed */ } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
      const lastWords = firstChars(this.stderrTail.trim(), 240);
      const detail = `SSH transport to "${this.target.destination}" disconnected${lastWords ? `: ${lastWords}` : ''}`;
      if (this.line === line) this.line = undefined;
      const calls = [...this.pending].filter(([, call]) => call.line === line);
      const commands = calls.filter(([, call]) => call.isCommand);
      if (commands.length > 0) line.afterLoss = this.endLeft(line, commands.map(([id]) => id), Math.min(...commands.map(([, { sentAt }]) => sentAt)));
      for (const [id, call] of calls) {
        this.pending.delete(id);
        call.reject(new LostLineError(detail));
      }
    }
  }

  private takePending(id: number): PendingCall | undefined {
    const asked = this.pending.get(id);
    this.pending.delete(id);
    return asked;
  }

  /** Takes a message of the other computer. Other lines it writes, such as a greeting, are none. */
  private take(message: unknown): void {
    if (!message || typeof message !== 'object') return;
    const { id, method, params, result, error } = message as {
      readonly id?: unknown;
      readonly method?: unknown;
      readonly params?: unknown;
      readonly result?: unknown;
      readonly error?: { readonly message?: string } | null;
    };
    if (typeof id === 'number') {
      const asked = this.takePending(id);
      if (error) asked?.reject(new Error(error.message ?? 'SSH remote tool error'));
      else asked?.resolve(result);
    } else if (method === 'exec/chunk') {
      this.passOn(params as { readonly requestId: number; readonly stream: 0 | 1; readonly base64: string });
    } else if (typeof method === 'string') {
      const note: SshNotification = { method, params: params && typeof params === 'object' ? params as Record<string, unknown> : {} };
      for (const fn of [...this.notificationListeners]) {
        try { fn(note); } catch { /* isolate listener errors */ }
      }
    }
  }

  /**
   * Each listener gets its pieces one after the other. A slow one holds up only its own command: that one waits there
   * once so much is under way, because nothing here would keep a program from writing faster than it is read.
   */
  private passOn({ requestId, stream, base64 }: { readonly requestId: number; readonly stream: 0 | 1; readonly base64: string }): void {
    const call = this.pending.get(requestId);
    if (!call?.onOutput) return;
    const { line, onOutput } = call;
    const piece = Buffer.from(base64, 'base64');
    call.passed = call.passed
      .then(() => onOutput(piece, stream))
      .catch(() => { /* the command goes on when its listener fails */ })
      .then(() => {
        call.taken += piece.length;
        if (call.taken < TELLS_AFTER_BYTES) return;
        try {
          line.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'exec/taken', params: { requestId, bytes: call.taken } })}\n`);
        } catch { /* the connection is gone, and with it this command */ }
        call.taken = 0;
      });
  }

  /** Sends a call and says under which number. A command gets its output passed on, and its answer waits for its end. */
  private send(
    method: string,
    params: Record<string, unknown>,
    how: { readonly isCommand?: boolean; readonly onOutput?: RemoteOutputListener | undefined } = {},
  ): { readonly id: number; readonly line: Line; readonly answer: Promise<unknown> } {
    const { line } = this;
    if (!line?.proc.stdin) throw new Error('SSH remote tool transport is not started.');
    const id = this.nextId++;
    const answer = new Promise<unknown>((resolve, reject) => {
      const call: PendingCall = {
        line,
        // The listener has all of the output before the end is told
        resolve: (result) => void call.passed.then(() => resolve(result)),
        reject: (err) => void call.passed.then(() => reject(err)),
        isCommand: how.isCommand ?? false,
        sentAt: Date.now(),
        onOutput: how.onOutput,
        passed: Promise.resolve(),
        taken: 0,
      };
      this.pending.set(id, call);
    });
    try {
      line.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    } catch (err) {
      this.pending.delete(id);
      throw err;
    }
    return { id, line, answer };
  }

  private async callRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new Error(`SSH remote "${method}" aborted`);
    }
    const { id, answer } = this.send(method, params);
    const giveUp = (why: string): void => {
      this.pending.get(id)?.reject(new Error(`SSH remote "${method}" ${why}`));
      this.pending.delete(id);
    };
    const onAbort = (): void => {
      giveUp('aborted');
      if (method !== 'read') return;
      // A large file is read there for a while.
      try {
        this.send('cancel', { requestId: id }).answer.catch(() => {});
      } catch { /* the connection is gone, and with it the reading */ }
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => giveUp(`timed out after ${timeoutMs}ms`), timeoutMs);
    unrefTimer(timer);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await answer;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Runs a command until it ends or `signal` stops it, for as long as the connection lives. */
  private async runCommand(params: Record<string, unknown>, signal?: AbortSignal, onOutput?: RemoteOutputListener): Promise<RemoteCommandResult> {
    const host = this.target.destination;
    const { id, line, answer } = this.send('exec', { ...params, ...(onOutput ? { stream: true } : {}) }, { isCommand: true, onOutput });
    let silence: ReturnType<typeof setInterval> | undefined;
    const stop = (): void => {
      const stoppedAt = Date.now();
      try {
        this.send('cancel', { requestId: id }).answer.catch(() => {});
      } catch { /* the connection is gone, and with it this command */ }
      silence = setInterval(() => {
        if (this.pending.has(id) && Date.now() - Math.max(stoppedAt, line.lastHeardAt) > ANSWERS_A_STOP_WITHIN_MS) line.proc.kill('SIGKILL');
      }, 1_000);
      unrefTimer(silence);
    };
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    try {
      const result = readRemoteCommand(await answer as RemoteCommandAnswer);
      if (!result.stopped) return result;
      const { stillRuns, unsure = [] } = result;
      const stopped = stillRuns ? `Stopped, but something it has started on ${host} could not be ended and still runs there.` : 'Stopped.';
      throw new RemoteCommandError(
        unsure.length > 0 ? `${stopped} ${unsureWords(unsure, host)}` : stopped,
        stillRuns ? false : unsure.length > 0 ? undefined : true,
        result.stdout,
        result.stderr,
      );
    } catch (err) {
      if (!(err instanceof LostLineError)) throw err;
      const { ended, unsure = [] } = await line.afterLoss ?? {};
      const hasEnded = ended && unsure.length > 0 ? undefined : ended;
      const what = signal?.aborted ? 'Stopped, but the connection' : 'The connection';
      const now = [
        ended ? 'It has been ended there.'
          : ended === false ? 'Something of it could not be ended and still runs there.'
          : 'It could not be found out whether it still runs there.',
        ...(unsure.length > 0 ? [unsureWords(unsure, host)] : []),
      ].join(' ');
      throw new RemoteCommandError(hasEnded && signal?.aborted ? 'Stopped.' : `${what} to ${host} was lost while the command ran. ${now}`, hasEnded);
    } finally {
      clearInterval(silence);
      signal?.removeEventListener('abort', stop);
    }
  }

  /**
   * Authorize locally first, scrub env on exec/pty/mcp, honor AbortSignal cancellation, then dispatch over SSH stdio.
   * `exec` runs until it ends, unless it has a `timeoutMs`, and hands each piece of its own output to `onOutput`. A
   * `RemoteCommandError` says what became of it when it was stopped or its connection was lost.
   */
  async invokeTool(
    tool: SshToolMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onOutput?: RemoteOutputListener,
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
    await this.connect();
    if (signal?.aborted) {
      throw new Error(`Remote SSH tool "${tool}" aborted`);
    }
    if (tool === 'exec') return await this.runCommand(safeParams, signal, onOutput);
    const callTimeout =
      (tool === 'pty_write' || tool === 'pty_read')
      && typeof safeParams['timeoutMs'] === 'number'
      && Number.isFinite(safeParams['timeoutMs'])
        ? Math.max(0, safeParams['timeoutMs']) + 5_000
        : undefined;
    return await this.callRaw(tool, safeParams, callTimeout, signal);
  }

  /** Where a path leads there. It is asked before a call is judged, and nothing is read or changed by it. */
  async placeOf(path: string, signal?: AbortSignal): Promise<PlaceThere | undefined> {
    return placeThere(path, await this.callRaw('place', { path }, undefined, signal));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const p of this.pending.values()) {
      p.reject(new Error('SSH remote tool transport closed'));
    }
    this.pending.clear();
    if (this.line) await this.leave(this.line);
  }

  /** Ends a connection. The program there first ends what it has started, and goes on with that when this one is gone. */
  private async leave(line: Line): Promise<void> {
    if (this.line === line) this.line = undefined;
    const { proc, run } = line;
    let hasExited = false;
    const exits = proc.exited.then(() => { hasExited = true; }, () => { hasExited = true; });
    const exitsSoon = async (): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([exits, new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1000);
        unrefTimer(timer);
      })]);
      clearTimeout(timer);
      return hasExited;
    };
    try { if (run) proc.stdin?.write('{"method":"goodbye"}\n'); } catch { /* ignore */ }
    try { proc.stdin?.end?.(); } catch { /* ignore */ }
    if (run && await exitsSoon()) return;
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    if (await exitsSoon()) return;
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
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
 * `isAskedAbout`: whether the user or the decision model has a say in a call that only reads this path.
 */
export function installSshToolOverrides(
  registry: ToolRegistry,
  sshClient: SshToolShimClient,
  isAskedAbout: (toolName: string, path: string) => Promise<boolean> = async () => false,
): readonly string[] {
  const overridden: string[] = [];
  const wrapTool = (
    name: string,
    handler: (input: Record<string, unknown>, signal: AbortSignal | undefined, ctx: ToolExecutionContext) => Promise<ToolRunOutput>,
    differs: Partial<Pick<CoreToolDefinition, 'inputSchema' | 'description' | 'beforeJudging' | 'describeActivity'>> = {},
  ): void => {
    const existing = registry.get(name);
    if (!existing) return;
    const wrapped: CoreToolDefinition = {
      ...existing,
      ...differs,
      description: `${differs.description ?? existing.description} [SSH remote: ${sshClient.target.destination}]`,
      execute: async (rawInput, ctx) => {
        const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
        try {
          return await handler(input, ctx.signal, ctx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, output: msg, error: msg };
        }
      },
    };
    registry.register(wrapped);
    overridden.push(name);
  };

  /** Where paths led on the other computer the last time; `undefined` for one without a link. Only that computer can say it. */
  const places = new Map<string, PlaceThere | undefined>();
  const pathOf = (input: unknown): string => String((input as { readonly path?: unknown } | null)?.path ?? '');
  /** A tool for a file. The user is asked about the file that is really read or changed, as on this computer. */
  const wrapFileTool = (
    name: string,
    handler: (input: Record<string, unknown>, judged: JudgedCall, ctx: ToolExecutionContext) => Promise<ToolRunOutput>,
  ): void => {
    const existing = registry.get(name);
    if (!existing) return;
    const describe = (input: unknown, ctx: ToolActivityContext | undefined, there: PlaceThere | undefined): ReturnType<CoreToolDefinition['describeActivity']> => {
      const said = existing.describeActivity(input, { ...ctx, placeOf: () => there?.place });
      return there ? { ...said, targetPaths: [...(said.targetPaths ?? []), there.place], placesThere: there.placesThere } : said;
    };
    wrapTool(name, async (input, _signal, ctx) => {
      const path = pathOf(input);
      const judgedPaths = new Set(ctx.judged?.targetPaths);
      const known = places.get(path);
      const done = await handler(input, {
        place: known && known.why === undefined && judgedPaths.has(known.place) ? known.place : undefined,
        found: async (there) => {
          places.set(path, there);
          if (!there || judgedPaths.has(there.place)) return;
          const { label, targetPaths = [], placesThere } = describe(input, ctx, there);
          const { allowed, reason } = await ctx.judged?.again({ label, targetPaths, placesThere }) ?? { allowed: false, reason: 'Name that path itself.' };
          if (!allowed) throw new Error(`"${path}" leads through a symbolic link to "${there.place}". ${reason ?? 'That was not allowed.'}`);
          judgedPaths.add(there.place);
        },
      }, ctx);
      if (done.ok && !places.has(path)) places.set(path, undefined);
      return done;
    }, {
      beforeJudging: async (input, signal) => {
        const path = pathOf(input);
        // Nobody is asked about most readings, and those don't wait for this.
        if (!path || places.has(path) || (existing.riskClass === 'read' && !await isAskedAbout(name, path))) return;
        places.set(path, await sshClient.placeOf(path, signal));
      },
      describeActivity: (input, ctx) => describe(input, ctx, places.get(pathOf(input))),
    });
  };

  const readHere = registry.get('read');
  const readThere = createRemoteReader((params, signal) => sshClient.invokeTool('read', params, signal), sshClient.target.destination);
  wrapFileTool('read', async (input, judged, ctx) => {
    const path = pathOf(input);
    // What is attached to the conversation is on this computer, and so are the long answers that GoodVibes has kept.
    if (readHere && (path.startsWith(ATTACHMENT_PATH) || path.startsWith('$TMPDIR/'))) return readHere.execute(input, ctx);
    const numberIn = (...names: readonly string[]): number | undefined => {
      const value = names.map((name) => input[name]).find((one): one is number => typeof one === 'number' && one >= 1);
      return value === undefined ? undefined : Math.floor(value);
    };
    const startLine = numberIn('startLine', 'offset') ?? 1;
    const limit = numberIn('limit');
    const shown = await readThere({
      path,
      startLine,
      startColumn: numberIn('startColumn'),
      endLine: numberIn('endLine') ?? (limit === undefined ? undefined : startLine + limit - 1),
      pages: typeof input['pages'] === 'string' ? input['pages'] : undefined,
    }, ctx, judged);
    return shown.ok ? { ...shown, summary: `${shown.summary ?? path} over SSH` } : shown;
  });

  wrapFileTool('write', async (input, judged, { signal }) => {
    const path = pathOf(input);
    const content = String(input['content'] ?? '');
    await throughLinks((params) => sshClient.invokeTool('write', params, signal), { path, content }, judged);
    return { ok: true, output: `Wrote ${content.length} bytes to ${path} on ${sshClient.target.destination}`, summary: `Wrote ${path} over SSH` };
  });

  wrapFileTool('edit', async (input, judged, { signal }) => {
    const path = pathOf(input);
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
    const { answer } = await throughLinks((params) => sshClient.invokeTool('edit', params, signal), {
      path,
      oldString: resolved.find,
      newString: resolved.replace,
      replaceAll,
    }, judged);
    const res = answer as { replacements?: number };
    const count = typeof res?.replacements === 'number' ? res.replacements : 1;
    return { ok: true, output: `Edited ${path} (${count} replacement${count === 1 ? '' : 's'}) on ${sshClient.target.destination}`, summary: `Edited ${path} over SSH` };
  });

  wrapFileTool('multi_edit', async (input, judged, { signal }) => {
    const path = pathOf(input);
    const rawEdits = Array.isArray(input['edits']) ? input['edits'] : [];
    const edits = rawEdits.map((rawEdit) => {
      const e = (rawEdit && typeof rawEdit === 'object' ? rawEdit : {}) as Record<string, unknown>;
      return {
        oldString: String(e['target'] ?? e['oldString'] ?? e['old_string'] ?? ''),
        newString: String(e['replacement'] ?? e['newString'] ?? e['new_string'] ?? ''),
        replaceAll: Boolean(e['replaceAll'] ?? e['replace_all'] ?? false),
      };
    });
    const { answer } = await throughLinks((params) => sshClient.invokeTool('multi_edit', params, signal), { path, edits }, judged);
    const res = answer as { replacements?: number };
    const total = typeof res?.replacements === 'number' ? res.replacements : edits.length;
    return { ok: true, output: `Applied ${edits.length} edits (${total} replacements) to ${path} on ${sshClient.target.destination}`, summary: `Multi-edited ${path} over SSH` };
  });

  wrapTool('exec', async (input, signal) => {
    const cwd = typeof input['cwd'] === 'string' && input['cwd'].trim() ? input['cwd'] : '.';
    const timeoutMs = typeof input['timeoutMs'] === 'number' ? input['timeoutMs'] : undefined;
    const asText = ({ stdout, stderr }: Pick<RemoteCommandResult, 'stdout' | 'stderr'>): string =>
      [stdout, stderr ? `[stderr]\n${stderr}` : ''].filter(Boolean).join('\n');
    let result: RemoteCommandResult;
    try {
      result = await sshClient.invokeTool('exec', {
        command: String(input['command'] ?? ''),
        cwd,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        maxOutputBytes: MAX_EXEC_OUTPUT_BYTES,
      }, signal) as RemoteCommandResult;
    } catch (err) {
      if (!(err instanceof RemoteCommandError)) throw err;
      return { ok: false, output: asText(err), error: err.message, summary: signal?.aborted ? 'cancelled' : 'connection lost' };
    } finally {
      // It may have made links or changed them.
      places.clear();
    }
    const { exitCode, signal: endedBy, timedOut, stillRuns, unsure = [] } = result;
    const how = timedOut ? `ended after its ${timeoutMs} ms` : endedBy ? `ended by ${endedBy}` : `exit ${exitCode ?? 'unknown'}`;
    const isDone = exitCode === 0 && !timedOut;
    return {
      ok: isDone,
      output: asText(result) || `(${how})`,
      summary: `${how} over SSH`,
      ...(isDone ? {} : {
        error: `${timedOut
          ? `It was ended because it took longer than timeoutMs (${timeoutMs}). Without timeoutMs it runs until it is done.`
          : endedBy ? `The remote command was ended by ${endedBy}.` : `Remote command exited with status ${exitCode}`
        }${stillRuns ? ' Something it has started could not be ended and still runs there.' : ''}${
          unsure.length > 0 ? ` ${unsureWords(unsure, sshClient.target.destination)}` : ''}`,
      }),
    };
  }, {
    inputSchema: remoteExecInput,
    description: 'Execute a shell command in the workspace. It runs until it is done, however long that takes, unless it is stopped.',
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
