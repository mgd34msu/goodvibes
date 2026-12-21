import { redactLocalText, StreamingSecretScrubber } from '@goodvibes/redaction';
import type { RemotePtyOpenOptions, SshNotification, SshToolShimClient } from './ssh-remote.ts';

/**
 * Persistent detached per-PTY remote keeper over SSH with a 4 MiB circular replay ring,
 * monotonic byte-sequence cursor (`seq`), mode-0700 per-user socket dir, mode-0600 Unix
 * domain sockets, `SO_PEERCRED` / `getpeereid` UID verification, idle TTL cleanup, and
 * mandatory client-side secret redaction via `@goodvibes/redaction`.
 */

export const PTY_KEEPER_REPLAY_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PTY_KEEPER_IDLE_TTL_SEC = 1800;
export const SAFE_KEEPER_PTY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface PersistentRemotePtyInfo {
  readonly ptyId: string;
  readonly pid: number;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly exited: boolean;
  readonly exitCode: number | null;
  readonly seq: number;
  readonly baseSeq: number;
  readonly replayBytes: number;
  readonly attachedCount: number;
  readonly idleTtlSec: number;
  readonly socketPath: string;
}

export interface PersistentPtyOpenOptions extends RemotePtyOpenOptions {
  readonly ptyId?: string | undefined;
  readonly idleTtlSec?: number | undefined;
  readonly replayMaxBytes?: number | undefined;
}

export interface PersistentPtyOpenResult {
  readonly ptyId: string;
  readonly pid: number;
  readonly keepAlive: true;
  readonly socketPath: string;
  readonly seq: number;
}

export interface PersistentPtyListResult {
  readonly ptys: readonly PersistentRemotePtyInfo[];
  readonly runtimeDir: string;
}

export interface PersistentPtyAttachOptions {
  readonly fromSeq?: number | undefined;
  readonly stream?: boolean | undefined;
  readonly onData?: ((chunk: string, seq: number) => void) | undefined;
  readonly onExit?: ((exitCode: number | null, seq: number) => void) | undefined;
}

export interface PersistentPtyAttachResult {
  readonly ptyId: string;
  readonly pid: number;
  readonly seq: number;
  readonly baseSeq: number;
  readonly replay: string;
  readonly replayTruncated: boolean;
  readonly exited: boolean;
  readonly exitCode: number | null;
  readonly cols: number;
  readonly rows: number;
}

export interface PersistentPtyReadResult {
  readonly data: string;
  readonly seq: number;
  readonly exited: boolean;
  readonly exitCode: number | null;
}

export function validateKeeperPtyId(ptyId: string): string {
  const trimmed = ptyId.trim();
  if (
    !SAFE_KEEPER_PTY_ID_RE.test(trimmed)
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('..')
  ) {
    throw new Error(
      `Invalid persistent PTY id "${ptyId}": must match ${SAFE_KEEPER_PTY_ID_RE.source} without path traversal`,
    );
  }
  return trimmed;
}

/**
 * Scrub a whole replayed PTY buffer before returning or displaying it to callers.
 */
export function scrubRemotePtyReplay(
  text: string,
  extraSecrets?: readonly string[],
): string {
  if (!text) return '';
  return redactLocalText(text, extraSecrets);
}

/**
 * Scrub an incremental PTY stream chunk using a per-PTY `StreamingSecretScrubber`
 * (falling back to `redactLocalText` if no scrubber instance is supplied).
 */
export function scrubRemotePtyChunk(
  text: string,
  scrubber?: StreamingSecretScrubber,
  extraSecrets?: readonly string[],
): string {
  if (!text) return '';
  if (scrubber) {
    return scrubber.push(text);
  }
  return redactLocalText(text, extraSecrets);
}

/**
 * Standalone detached Python 3 per-PTY keeper daemon spawned with `start_new_session=True`.
 * - Enforces mode-0600 Unix domain socket inside the mode-0700 per-user directory.
 * - Verifies client peer UID via `SO_PEERCRED` (Linux) or `getpeereid` (BSD/macOS) before
 *   accepting any attach/write/read/resize/info/close command.
 * - Maintains a bounded 4 MiB circular replay buffer with monotonic byte-sequence cursor (`seq`)
 *   and idle TTL cleanup.
 */
export const PYTHON_PTY_KEEPER_DAEMON_SCRIPT = `
import ctypes, errno, fcntl, json, os, pty, select, signal, socket, stat, struct, subprocess, sys, termios, time

MAX_REPLAY_CAP = ${PTY_KEEPER_REPLAY_MAX_BYTES}

def verify_peer_uid(conn):
  expected_uid = os.getuid()
  if hasattr(socket, "SO_PEERCRED"):
    try:
      creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
      _pid, uid, _gid = struct.unpack("3i", creds)
      return uid == expected_uid
    except OSError:
      return False
  try:
    libc = ctypes.CDLL(None, use_errno=True)
    euid = ctypes.c_uint32()
    egid = ctypes.c_uint32()
    rc = libc.getpeereid(conn.fileno(), ctypes.byref(euid), ctypes.byref(egid))
    if rc == 0:
      return euid.value == expected_uid
  except Exception:
    pass
  return False

def kill_group(proc, wait_s=0.5):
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
      proc.wait(timeout=0.2)
    except Exception:
      pass

def decode_ring_slice(ring, total_seq, from_seq):
  base_seq = total_seq - len(ring)
  eff = max(0, int(from_seq))
  truncated = eff < base_seq
  start = max(0, eff - base_seq)
  raw = bytes(ring[start:])
  if (truncated or start > 0) and raw:
    skip = 0
    while skip < 3 and skip < len(raw) and (raw[skip] & 0xC0) == 0x80:
      skip += 1
    if skip:
      raw = raw[skip:]
  return raw.decode("utf-8", errors="replace"), base_seq, truncated

def main():
  cfg_line = sys.stdin.readline()
  if not cfg_line:
    return
  cfg = json.loads(cfg_line)
  pty_id = str(cfg["ptyId"])
  sock_path = str(cfg["socketPath"])
  cwd = str(cfg["cwd"])
  cmd_argv = [str(x) for x in cfg["argv"]]
  cols = max(1, min(1000, int(cfg.get("cols", 80))))
  rows = max(1, min(500, int(cfg.get("rows", 24))))
  idle_ttl_sec = max(5.0, min(86400.0, float(cfg.get("idleTtlSec", ${DEFAULT_PTY_KEEPER_IDLE_TTL_SEC}))))
  replay_max = max(1024, min(MAX_REPLAY_CAP, int(cfg.get("replayMaxBytes", MAX_REPLAY_CAP))))
  child_env = cfg.get("env") or {}

  for sig_name in ("SIGHUP", "SIGPIPE"):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
      try:
        signal.signal(sig, signal.SIG_IGN)
      except Exception:
        pass

  shutdown_flag = False
  def _on_term(_signum, _frame):
    nonlocal shutdown_flag
    shutdown_flag = True
  for sig_name in ("SIGTERM", "SIGINT"):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
      try:
        signal.signal(sig, _on_term)
      except Exception:
        pass

  if os.path.islink(sock_path):
    sys.stdout.write(json.dumps({"ok": False, "error": "Refusing symlinked PTY keeper socket path"}) + "\\n")
    sys.stdout.flush()
    return
  if os.path.isdir(sock_path):
    sys.stdout.write(json.dumps({"ok": False, "error": "Refusing directory at PTY keeper socket path"}) + "\\n")
    sys.stdout.flush()
    return
  if os.path.exists(sock_path) and not os.path.isdir(sock_path):
    probe_live = False
    probe_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
      probe_sock.settimeout(0.5)
      probe_sock.connect(sock_path)
      probe_sock.sendall(b'{"op":"info"}\\n')
      if probe_sock.recv(1024):
        probe_live = True
    except OSError:
      probe_live = False
    finally:
      try:
        probe_sock.close()
      except OSError:
        pass
    if probe_live:
      sys.stdout.write(json.dumps({"ok": False, "error": f"PTY '{pty_id}' is already running"}) + "\\n")
      sys.stdout.flush()
      return
    try:
      if not os.path.islink(sock_path):
        os.unlink(sock_path)
    except OSError:
      pass

  old_umask = os.umask(0o177)
  server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
  try:
    server.bind(sock_path)
    os.chmod(sock_path, 0o600)
    server.listen(16)
    server.setblocking(False)
  finally:
    os.umask(old_umask)

  master_fd, slave_fd = pty.openpty()
  try:
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    proc = subprocess.Popen(
      cmd_argv,
      cwd=cwd,
      env=child_env,
      stdin=slave_fd,
      stdout=slave_fd,
      stderr=slave_fd,
      start_new_session=True,
      close_fds=True,
    )
  except Exception as err:
    try:
      os.close(master_fd)
    except OSError:
      pass
    try:
      os.close(slave_fd)
    except OSError:
      pass
    try:
      server.close()
    except OSError:
      pass
    try:
      os.unlink(sock_path)
    except OSError:
      pass
    sys.stdout.write(json.dumps({"ok": False, "error": str(err)}) + "\\n")
    sys.stdout.flush()
    return
  os.close(slave_fd)
  fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
  fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)

  sys.stdout.write(json.dumps({"ok": True, "ptyId": pty_id, "pid": proc.pid, "socketPath": sock_path}) + "\\n")
  sys.stdout.flush()

  # Detach inherited stdio so the SSH shim can exit without hanging on inherited pipes
  try:
    devnull_fd = os.open(os.devnull, os.O_RDWR)
    try:
      os.dup2(devnull_fd, 0)
      os.dup2(devnull_fd, 1)
      os.dup2(devnull_fd, 2)
    finally:
      if devnull_fd > 2:
        os.close(devnull_fd)
  except OSError:
    pass

  ring = bytearray()
  total_seq = 0
  created_at = int(time.time() * 1000)
  last_active_at = created_at
  last_active_mono = time.monotonic()
  exited = False
  exit_code = None
  exited_mono = None
  clients = {}

  def queue_msg(cl, obj, close_after=False):
    payload = (json.dumps(obj) + "\\n").encode("utf-8")
    cl["out"].extend(payload)
    if close_after:
      cl["close_after"] = True

  def drop_client(fd_num):
    cl = clients.pop(fd_num, None)
    if cl is not None:
      try:
        cl["conn"].close()
      except OSError:
        pass

  def build_info():
    attached_count = sum(1 for c in clients.values() if c["streaming"])
    return {
      "ptyId": pty_id,
      "pid": proc.pid,
      "cwd": cwd,
      "cols": cols,
      "rows": rows,
      "createdAt": created_at,
      "lastActiveAt": last_active_at,
      "exited": exited,
      "exitCode": exit_code,
      "seq": total_seq,
      "baseSeq": total_seq - len(ring),
      "replayBytes": len(ring),
      "attachedCount": attached_count,
      "idleTtlSec": idle_ttl_sec,
      "socketPath": sock_path,
    }

  def flush_pending_reads(force_exit=False):
    now_mono = time.monotonic()
    for cl in list(clients.values()):
      pr = cl.get("pending_read")
      if pr is None:
        continue
      if total_seq > pr["from_seq"] or exited or force_exit or now_mono >= pr["deadline"]:
        text, _base, _trunc = decode_ring_slice(ring, total_seq, pr["from_seq"])
        cl["pending_read"] = None
        queue_msg(cl, {"data": text, "seq": total_seq, "exited": exited, "exitCode": exit_code}, close_after=True)

  def handle_client_cmd(cl, msg):
    nonlocal cols, rows, last_active_at, last_active_mono, shutdown_flag
    op = msg.get("op")
    now_ms = int(time.time() * 1000)
    if op == "info":
      queue_msg(cl, build_info(), close_after=True)
      return
    last_active_at = now_ms
    last_active_mono = time.monotonic()
    if op == "attach":
      from_seq = max(0, int(msg.get("fromSeq", 0)))
      stream = bool(msg.get("stream", True))
      replay_text, base_seq, truncated = decode_ring_slice(ring, total_seq, from_seq)
      if stream:
        cl["streaming"] = True
      queue_msg(cl, {
        "type": "attached",
        "ptyId": pty_id,
        "pid": proc.pid,
        "seq": total_seq,
        "baseSeq": base_seq,
        "replay": replay_text,
        "replayTruncated": truncated,
        "exited": exited,
        "exitCode": exit_code,
        "cols": cols,
        "rows": rows,
      }, close_after=(not stream))
      return
    if op == "write":
      if master_fd is None or exited:
        queue_msg(cl, {"error": f"PTY {pty_id} is closed"}, close_after=True)
        return
      raw = str(msg.get("data", "")).encode("utf-8")
      write_timeout_s = max(0.05, min(10.0, float(msg.get("timeoutMs", 2000)) / 1000.0))
      deadline = time.monotonic() + write_timeout_s
      try:
        view = memoryview(raw)
        written = 0
        timed_out = False
        while written < len(raw):
          try:
            n = os.write(master_fd, view[written:])
            if n <= 0:
              break
            written += n
          except BlockingIOError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
              timed_out = True
              break
            _r, wready, _x = select.select([], [master_fd], [], min(0.1, remaining))
            if not wready and time.monotonic() >= deadline:
              timed_out = True
              break
        if timed_out:
          queue_msg(cl, {"error": f"Write to PTY {pty_id} timed out", "written": written}, close_after=True)
        else:
          queue_msg(cl, {"ok": True, "written": written}, close_after=True)
      except OSError as oe:
        queue_msg(cl, {"error": str(oe)}, close_after=True)
      return
    if op == "resize":
      if master_fd is None or exited:
        queue_msg(cl, {"error": f"PTY {pty_id} is closed"}, close_after=True)
        return
      cols = max(1, min(1000, int(msg.get("cols", cols))))
      rows = max(1, min(500, int(msg.get("rows", rows))))
      try:
        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        queue_msg(cl, {"ok": True}, close_after=True)
      except OSError as oe:
        queue_msg(cl, {"error": str(oe)}, close_after=True)
      return
    if op == "read":
      from_seq = max(0, int(msg.get("fromSeq", total_seq)))
      timeout_s = max(0.01, min(5.0, float(msg.get("timeoutMs", 200)) / 1000.0))
      if total_seq > from_seq or exited:
        text, _base, _trunc = decode_ring_slice(ring, total_seq, from_seq)
        queue_msg(cl, {"data": text, "seq": total_seq, "exited": exited, "exitCode": exit_code}, close_after=True)
      else:
        cl["pending_read"] = {"from_seq": from_seq, "deadline": time.monotonic() + timeout_s}
      return
    if op == "close":
      shutdown_flag = True
      queue_msg(cl, {"closed": True}, close_after=True)
      return
    queue_msg(cl, {"error": f"Unknown keeper op {op}"}, close_after=True)

  try:
    while True:
      if shutdown_flag and all(len(c["out"]) == 0 for c in clients.values()):
        break
      rlist = [server]
      if master_fd is not None:
        rlist.append(master_fd)
      wlist = []
      for fd_num, cl in list(clients.items()):
        rlist.append(fd_num)
        if len(cl["out"]) > 0:
          wlist.append(fd_num)
      try:
        r, w, _ = select.select(rlist, wlist, [], 0.05)
      except (OSError, ValueError):
        if shutdown_flag:
          break
        continue

      if server in r:
        while True:
          try:
            conn, _ = server.accept()
          except BlockingIOError:
            break
          except OSError:
            break
          if not verify_peer_uid(conn):
            try:
              conn.close()
            except OSError:
              pass
            continue
          conn.setblocking(False)
          clients[conn.fileno()] = {
            "conn": conn,
            "in": bytearray(),
            "out": bytearray(),
            "streaming": False,
            "close_after": False,
            "pending_read": None,
          }

      if master_fd is not None and master_fd in r:
        got_any = False
        read_chunks = []
        for _ in range(8):
          try:
            chunk = os.read(master_fd, 16384)
          except BlockingIOError:
            break
          except OSError as oe:
            if oe.errno == errno.EIO:
              chunk = b""
            else:
              chunk = b""
          if not chunk:
            try:
              os.close(master_fd)
            except OSError:
              pass
            master_fd = None
            break
          got_any = True
          read_chunks.append(chunk)
        if read_chunks:
          merged = b"".join(read_chunks)
          total_seq += len(merged)
          if len(merged) >= replay_max:
            ring[:] = merged[-replay_max:]
          else:
            ring.extend(merged)
            overflow = len(ring) - replay_max
            if overflow > 0:
              del ring[:overflow]
          last_active_at = int(time.time() * 1000)
          last_active_mono = time.monotonic()
          decoded = merged.decode("utf-8", errors="replace")
          for cl in list(clients.values()):
            if cl["streaming"]:
              queue_msg(cl, {"type": "data", "seq": total_seq, "data": decoded})
          flush_pending_reads()
        if not got_any and master_fd is None:
          if not exited:
            code = proc.poll()
            if code is None:
              try:
                code = proc.wait(timeout=0.05)
              except Exception:
                code = proc.poll()
            exited = True
            exit_code = code
            exited_mono = time.monotonic()
            for cl in list(clients.values()):
              if cl["streaming"]:
                queue_msg(cl, {"type": "exit", "seq": total_seq, "exitCode": exit_code})
            flush_pending_reads(force_exit=True)

      if not exited and proc.poll() is not None and master_fd is None:
        exited = True
        exit_code = proc.returncode
        exited_mono = time.monotonic()
        for cl in list(clients.values()):
          if cl["streaming"]:
            queue_msg(cl, {"type": "exit", "seq": total_seq, "exitCode": exit_code})
        flush_pending_reads(force_exit=True)

      for fd_num in list(clients.keys()):
        if fd_num not in r:
          continue
        cl = clients.get(fd_num)
        if cl is None:
          continue
        try:
          data = cl["conn"].recv(65536)
        except BlockingIOError:
          continue
        except OSError:
          drop_client(fd_num)
          continue
        if not data:
          drop_client(fd_num)
          continue
        cl["in"].extend(data)
        if len(cl["in"]) > 1048576:
          drop_client(fd_num)
          continue
        while True:
          nl = cl["in"].find(b"\\n")
          if nl < 0:
            break
          line = bytes(cl["in"][:nl]).strip()
          del cl["in"][:nl + 1]
          if not line:
            continue
          try:
            msg = json.loads(line.decode("utf-8"))
          except Exception:
            queue_msg(cl, {"error": "Invalid JSON command"}, close_after=True)
            continue
          handle_client_cmd(cl, msg)

      flush_pending_reads()

      for fd_num in list(clients.keys()):
        if fd_num not in w:
          continue
        cl = clients.get(fd_num)
        if cl is None or len(cl["out"]) == 0:
          continue
        try:
          sent = cl["conn"].send(cl["out"][:65536])
          if sent > 0:
            del cl["out"][:sent]
        except BlockingIOError:
          continue
        except OSError:
          drop_client(fd_num)
          continue
        if cl["close_after"] and len(cl["out"]) == 0:
          drop_client(fd_num)

      attached_count = sum(1 for c in clients.values() if c["streaming"])
      now_mono = time.monotonic()
      if attached_count == 0 and len(clients) == 0:
        if (now_mono - last_active_mono) >= idle_ttl_sec:
          break
        if exited and exited_mono is not None and (now_mono - exited_mono) >= min(idle_ttl_sec, 300.0):
          break
  finally:
    if proc.poll() is None:
      kill_group(proc)
    if master_fd is not None:
      try:
        os.close(master_fd)
      except OSError:
        pass
    for fd_num in list(clients.keys()):
      drop_client(fd_num)
    try:
      server.close()
    except OSError:
      pass
    try:
      if os.path.exists(sock_path):
        os.unlink(sock_path)
    except OSError:
      pass

if __name__ == "__main__":
  main()
`.trim();

/**
 * Helper definitions embedded inside `PYTHON_SSH_TOOL_SHIM` so the SSH shim can
 * spawn, list, attach, detach, write, read, resize, and close detached per-PTY keepers.
 */
export const PYTHON_SSH_PTY_KEEPER_HELPERS = `
import base64 as _gv_base64, secrets as _gv_secrets, socket as _gv_socket

KEEPER_ATTACHMENTS = {}
KEEPER_PTY_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
KEEPER_DAEMON_CODE_B64 = ${JSON.stringify(Buffer.from(PYTHON_PTY_KEEPER_DAEMON_SCRIPT, 'utf8').toString('base64'))}

def get_pty_runtime_dir():
  xdg = os.environ.get("XDG_RUNTIME_DIR", "").strip()
  if xdg and os.path.isabs(xdg):
    base = os.path.join(xdg, "goodvibes-pty")
  else:
    base = os.path.join(os.path.expanduser("~"), ".cache", "goodvibes", "pty")
  try:
    pre_st = os.lstat(base)
    if stat.S_ISLNK(pre_st.st_mode) or not stat.S_ISDIR(pre_st.st_mode):
      raise PermissionError("Refusing non-directory or symlinked PTY runtime dir")
    if pre_st.st_uid != os.getuid():
      raise PermissionError("Refusing PTY runtime dir not owned by current user")
  except FileNotFoundError:
    os.makedirs(base, mode=0o700, exist_ok=True)
  st = os.lstat(base)
  if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
    raise PermissionError("Refusing non-directory or symlinked PTY runtime dir")
  if st.st_uid != os.getuid():
    raise PermissionError("Refusing PTY runtime dir not owned by current user")
  if (st.st_mode & 0o077) != 0:
    os.chmod(base, 0o700)
    st = os.lstat(base)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
      raise PermissionError("Refusing non-directory or symlinked PTY runtime dir")
    if st.st_uid != os.getuid():
      raise PermissionError("Refusing PTY runtime dir not owned by current user")
    if (st.st_mode & 0o077) != 0:
      raise PermissionError("Refusing PTY runtime dir with group/world permissions")
  return base

def validate_keeper_pty_id(raw):
  if not isinstance(raw, str) or not KEEPER_PTY_ID_RE.match(raw) or raw in (".", "..") or ".." in raw:
    raise ValueError(f"Invalid persistent ptyId {raw!r}")
  return raw

def keeper_socket_path(pty_id):
  safe_id = validate_keeper_pty_id(pty_id)
  return os.path.join(get_pty_runtime_dir(), f"{safe_id}.sock")

def connect_keeper_socket(sock_path, timeout_s=5.0):
  st = os.lstat(sock_path)
  if stat.S_ISLNK(st.st_mode) or not stat.S_ISSOCK(st.st_mode):
    raise PermissionError("Refusing non-socket or symlinked PTY keeper path")
  if st.st_uid != os.getuid():
    raise PermissionError("Refusing PTY keeper socket not owned by current user")
  if (st.st_mode & 0o077) != 0:
    raise PermissionError("Refusing PTY keeper socket with group/world permissions")
  sock = _gv_socket.socket(_gv_socket.AF_UNIX, _gv_socket.SOCK_STREAM)
  sock.settimeout(timeout_s)
  sock.connect(sock_path)
  return sock

def recv_json_line(sock, max_bytes=8 * 1024 * 1024):
  buf = bytearray()
  while True:
    nl = buf.find(b"\\n")
    if nl >= 0:
      line = bytes(buf[:nl])
      rem = bytes(buf[nl + 1:])
      return json.loads(line.decode("utf-8")), rem
    chunk = sock.recv(65536)
    if not chunk:
      if buf:
        return json.loads(bytes(buf).decode("utf-8")), b""
      raise EOFError("PTY keeper closed connection before response")
    buf.extend(chunk)
    if len(buf) > max_bytes:
      raise ValueError("PTY keeper response exceeded maximum frame cap")

def keeper_rpc(pty_id, req, timeout_s=5.0):
  sock_path = keeper_socket_path(pty_id)
  sock = connect_keeper_socket(sock_path, timeout_s=timeout_s)
  try:
    sock.sendall((json.dumps(req) + "\\n").encode("utf-8"))
    resp, _ = recv_json_line(sock)
    if isinstance(resp, dict) and resp.get("error"):
      raise RuntimeError(str(resp["error"]))
    return resp
  finally:
    try:
      sock.close()
    except OSError:
      pass

def keeper_detach_local(pty_id):
  with STATE_LOCK:
    att = KEEPER_ATTACHMENTS.pop(pty_id, None)
  if att:
    att["closed"] = True
    try:
      att["sock"].shutdown(_gv_socket.SHUT_RDWR)
    except OSError:
      pass
    try:
      att["sock"].close()
    except OSError:
      pass
    return True
  return False

def cleanup_keeper_attachments():
  with STATE_LOCK:
    ids = list(KEEPER_ATTACHMENTS.keys())
  for pid in ids:
    keeper_detach_local(pid)

def keeper_stream_bridge(pty_id, att, initial_rem):
  sock = att["sock"]
  buf = bytearray(initial_rem)
  try:
    sock.settimeout(0.25)
    while not att["closed"] and not SHUTDOWN_EVENT.is_set():
      while True:
        nl = buf.find(b"\\n")
        if nl < 0:
          break
        raw_line = bytes(buf[:nl]).strip()
        del buf[:nl + 1]
        if not raw_line:
          continue
        try:
          ev = json.loads(raw_line.decode("utf-8"))
        except Exception:
          continue
        ev_type = ev.get("type")
        if ev_type == "data":
          send({"jsonrpc": "2.0", "method": "pty/data", "params": {"ptyId": pty_id, "seq": ev.get("seq", 0), "data": ev.get("data", "")}})
        elif ev_type == "exit":
          send({"jsonrpc": "2.0", "method": "pty/exit", "params": {"ptyId": pty_id, "seq": ev.get("seq", 0), "exitCode": ev.get("exitCode")}})
      try:
        chunk = sock.recv(65536)
      except _gv_socket.timeout:
        continue
      except OSError:
        break
      if not chunk:
        break
      buf.extend(chunk)
  finally:
    with STATE_LOCK:
      if KEEPER_ATTACHMENTS.get(pty_id) is att:
        KEEPER_ATTACHMENTS.pop(pty_id, None)
    try:
      sock.close()
    except OSError:
      pass

def keeper_attach(pty_id, from_seq=0, stream=True):
  keeper_detach_local(pty_id)
  sock_path = keeper_socket_path(pty_id)
  sock = connect_keeper_socket(sock_path, timeout_s=10.0)
  try:
    sock.sendall((json.dumps({"op": "attach", "fromSeq": max(0, int(from_seq)), "stream": bool(stream)}) + "\\n").encode("utf-8"))
    resp, rem = recv_json_line(sock)
    if isinstance(resp, dict) and resp.get("error"):
      raise RuntimeError(str(resp["error"]))
    if stream:
      att = {"sock": sock, "closed": False}
      with STATE_LOCK:
        KEEPER_ATTACHMENTS[pty_id] = att
      t = threading.Thread(target=keeper_stream_bridge, args=(pty_id, att, rem), daemon=True)
      att["thread"] = t
      t.start()
      sock = None
    return resp
  finally:
    if sock is not None:
      try:
        sock.close()
      except OSError:
        pass

def keeper_open(params):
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
  raw_id = params.get("ptyId")
  pty_id = validate_keeper_pty_id(raw_id) if raw_id else f"kpty-{_gv_secrets.token_hex(6)}"
  runtime_dir = get_pty_runtime_dir()
  sock_path = os.path.join(runtime_dir, f"{pty_id}.sock")
  if os.path.islink(sock_path):
    raise PermissionError("Refusing symlinked PTY keeper socket path")
  if os.path.isdir(sock_path):
    raise PermissionError("Refusing directory at PTY keeper socket path")
  if os.path.exists(sock_path) and not os.path.isdir(sock_path):
    try:
      existing_info = keeper_rpc(pty_id, {"op": "info"}, timeout_s=0.5)
      if isinstance(existing_info, dict) and existing_info.get("ptyId") == pty_id:
        raise RuntimeError(f"PTY '{pty_id}' is already running")
    except RuntimeError:
      raise
    except OSError:
      pass
  idle_ttl_sec = float(params.get("idleTtlSec", ${DEFAULT_PTY_KEEPER_IDLE_TTL_SEC}))
  replay_max = int(params.get("replayMaxBytes", ${PTY_KEEPER_REPLAY_MAX_BYTES}))
  child_env = scrub_env(params.get("env"))
  daemon_code = _gv_base64.b64decode(KEEPER_DAEMON_CODE_B64).decode("utf-8")
  proc = subprocess.Popen(
    [sys.executable, "-u", "-c", daemon_code],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.DEVNULL,
    start_new_session=True,
    close_fds=True,
  )
  cfg = {
    "ptyId": pty_id,
    "socketPath": sock_path,
    "cwd": cwd,
    "argv": cmd_argv,
    "cols": cols,
    "rows": rows,
    "idleTtlSec": idle_ttl_sec,
    "replayMaxBytes": replay_max,
    "env": child_env,
  }
  try:
    proc.stdin.write((json.dumps(cfg) + "\\n").encode("utf-8"))
    proc.stdin.flush()
    proc.stdin.close()
    ready_line = proc.stdout.readline()
    proc.stdout.close()
  except Exception:
    try:
      proc.kill()
    except Exception:
      pass
    raise
  if not ready_line:
    raise RuntimeError("Persistent PTY keeper exited before becoming ready")
  ready = json.loads(ready_line.decode("utf-8"))
  if not ready.get("ok"):
    raise RuntimeError(str(ready.get("error") or "Persistent PTY keeper failed to start"))
  if bool(params.get("stream", False)):
    keeper_attach(pty_id, from_seq=0, stream=True)
  return {"ptyId": pty_id, "pid": ready["pid"], "keepAlive": True, "socketPath": sock_path, "seq": 0}

def keeper_list():
  runtime_dir = get_pty_runtime_dir()
  items = []
  for name in sorted(os.listdir(runtime_dir)):
    if not name.endswith(".sock"):
      continue
    pty_id = name[:-5]
    if not KEEPER_PTY_ID_RE.match(pty_id) or pty_id in (".", "..") or ".." in pty_id:
      continue
    sock_path = os.path.join(runtime_dir, name)
    try:
      info = keeper_rpc(pty_id, {"op": "info"}, timeout_s=1.5)
      items.append(info)
    except (ConnectionRefusedError, FileNotFoundError):
      try:
        st = os.lstat(sock_path)
        if not stat.S_ISLNK(st.st_mode) and stat.S_ISSOCK(st.st_mode) and st.st_uid == os.getuid():
          os.unlink(sock_path)
      except OSError:
        pass
    except Exception:
      pass
  return {"ptys": items, "runtimeDir": runtime_dir}
`.trim();

/**
 * JSON-RPC method handlers spliced into `PYTHON_SSH_TOOL_SHIM`'s `handle(req)` function
 * for `pty_list`, `pty_attach`, `pty_detach`, and keeper-backed `pty_open` / `pty_write` /
 * `pty_read` / `pty_resize` / `pty_close`.
 */
export const PYTHON_SSH_PTY_KEEPER_DISPATCH = `
    if method == "pty_list":
      send({"jsonrpc": "2.0", "id": rid, "result": keeper_list()})
      return
    if method == "pty_attach":
      pty_id = validate_keeper_pty_id(params.get("ptyId"))
      from_seq = max(0, int(params.get("fromSeq", 0)))
      stream = bool(params.get("stream", True))
      res = keeper_attach(pty_id, from_seq=from_seq, stream=stream)
      send({"jsonrpc": "2.0", "id": rid, "result": {
        "ptyId": res["ptyId"],
        "pid": res["pid"],
        "seq": res["seq"],
        "baseSeq": res["baseSeq"],
        "replay": res["replay"],
        "replayTruncated": bool(res.get("replayTruncated", False)),
        "exited": bool(res.get("exited", False)),
        "exitCode": res.get("exitCode"),
        "cols": res.get("cols", 80),
        "rows": res.get("rows", 24),
      }})
      return
    if method == "pty_detach":
      pty_id = validate_keeper_pty_id(params.get("ptyId"))
      detached = keeper_detach_local(pty_id)
      send({"jsonrpc": "2.0", "id": rid, "result": {"detached": detached, "ptyId": pty_id}})
      return
    if method == "pty_open" and bool(params.get("keepAlive", False)):
      if params.get("command") is not None and params.get("argv") is not None:
        raise ValueError("pty_open must not specify both command and argv")
      res = keeper_open(params)
      send({"jsonrpc": "2.0", "id": rid, "result": res})
      return
    if method == "pty_write" and params.get("ptyId") not in PTYS:
      pty_id = validate_keeper_pty_id(params.get("ptyId"))
      req_obj = {"op": "write", "data": str(params.get("data", ""))}
      rpc_timeout_s = 5.0
      if params.get("timeoutMs") is not None:
        write_timeout_ms = max(0.0, float(params.get("timeoutMs")))
        req_obj["timeoutMs"] = write_timeout_ms
        rpc_timeout_s = max(5.0, (write_timeout_ms + 1000.0) / 1000.0)
      keeper_rpc(pty_id, req_obj, timeout_s=rpc_timeout_s)
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "pty_read" and params.get("ptyId") not in PTYS:
      pty_id = validate_keeper_pty_id(params.get("ptyId"))
      req_obj = {"op": "read", "timeoutMs": float(params.get("timeoutMs", 200))}
      if params.get("fromSeq") is not None:
        req_obj["fromSeq"] = max(0, int(params.get("fromSeq")))
      res = keeper_rpc(pty_id, req_obj, timeout_s=max(2.0, float(params.get("timeoutMs", 200)) / 1000.0 + 2.0))
      send({"jsonrpc": "2.0", "id": rid, "result": res})
      return
    if method == "pty_resize" and params.get("ptyId") not in PTYS:
      pty_id = validate_keeper_pty_id(params.get("ptyId"))
      cols = max(1, min(1000, int(params.get("cols", 80))))
      rows = max(1, min(500, int(params.get("rows", 24))))
      keeper_rpc(pty_id, {"op": "resize", "cols": cols, "rows": rows})
      send({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
      return
    if method == "pty_close" and params.get("ptyId") not in PTYS:
      pty_id = validate_keeper_pty_id(params.get("ptyId"))
      keeper_detach_local(pty_id)
      closed = False
      try:
        res = keeper_rpc(pty_id, {"op": "close"})
        closed = bool(res.get("closed", True))
      except (FileNotFoundError, ConnectionRefusedError):
        closed = False
      send({"jsonrpc": "2.0", "id": rid, "result": {"closed": closed}})
      return
`;

interface ActivePtyAttachment {
  readonly ptyId: string;
  readonly scrubber: StreamingSecretScrubber;
  readonly onData?: ((chunk: string, seq: number) => void) | undefined;
  readonly onExit?: ((exitCode: number | null, seq: number) => void) | undefined;
  lastSeq: number;
}

/**
 * TypeScript client for persistent detached remote SSH PTYs.
 * ALWAYS scrubs all replayed and live-streamed PTY chunks through `@goodvibes/redaction`
 * (`redactLocalText` + `StreamingSecretScrubber`) BEFORE returning or emitting to callers.
 */
export class SshPersistentPtyClient {
  private readonly attachments = new Map<string, ActivePtyAttachment>();
  private readonly unsubNotifications: () => void;
  private readonly secretValuesProvider?: (() => readonly string[]) | undefined;

  constructor(
    private readonly sshClient: SshToolShimClient,
    options?: {
      readonly secretValuesProvider?: (() => readonly string[]) | undefined;
    },
  ) {
    this.secretValuesProvider = options?.secretValuesProvider;
    this.unsubNotifications = this.sshClient.onNotification((note) => {
      this.handleNotification(note);
    });
  }

  private getExtraSecrets(): readonly string[] | undefined {
    const vals = this.secretValuesProvider?.();
    return vals && vals.length > 0 ? vals : undefined;
  }

  private handleNotification(note: SshNotification): void {
    if (note.method === 'pty/data') {
      const ptyId = typeof note.params['ptyId'] === 'string' ? note.params['ptyId'] : '';
      const att = this.attachments.get(ptyId);
      if (!att) return;
      const rawData = typeof note.params['data'] === 'string' ? note.params['data'] : '';
      const seq = typeof note.params['seq'] === 'number' && Number.isFinite(note.params['seq'])
        ? note.params['seq']
        : att.lastSeq;
      att.lastSeq = seq;
      const scrubbed = scrubRemotePtyChunk(rawData, att.scrubber, this.getExtraSecrets());
      if (scrubbed.length > 0) {
        att.onData?.(scrubbed, seq);
      }
      return;
    }
    if (note.method === 'pty/exit') {
      const ptyId = typeof note.params['ptyId'] === 'string' ? note.params['ptyId'] : '';
      const att = this.attachments.get(ptyId);
      if (!att) return;
      const seq = typeof note.params['seq'] === 'number' && Number.isFinite(note.params['seq'])
        ? note.params['seq']
        : att.lastSeq;
      att.lastSeq = seq;
      const flushed = att.scrubber.flush();
      if (flushed.length > 0) {
        att.onData?.(flushed, seq);
      }
      const exitCode = typeof note.params['exitCode'] === 'number' ? note.params['exitCode'] : null;
      att.onExit?.(exitCode, seq);
    }
  }

  async open(
    options: PersistentPtyOpenOptions,
    signal?: AbortSignal,
  ): Promise<PersistentPtyOpenResult> {
    if (options.ptyId !== undefined) {
      validateKeeperPtyId(options.ptyId);
    }
    const replayMaxBytes = options.replayMaxBytes !== undefined
      ? Math.max(1024, Math.min(PTY_KEEPER_REPLAY_MAX_BYTES, Math.floor(options.replayMaxBytes)))
      : PTY_KEEPER_REPLAY_MAX_BYTES;
    const raw = await this.sshClient.invokeTool(
      'pty_open',
      {
        ...options,
        keepAlive: true,
        replayMaxBytes,
        ...(options.idleTtlSec !== undefined ? { idleTtlSec: options.idleTtlSec } : {}),
      },
      signal,
    ) as PersistentPtyOpenResult;
    return raw;
  }

  async list(signal?: AbortSignal): Promise<PersistentPtyListResult> {
    const raw = await this.sshClient.invokeTool('pty_list', {}, signal) as {
      readonly ptys?: readonly PersistentRemotePtyInfo[] | undefined;
      readonly runtimeDir?: string | undefined;
    };
    return {
      ptys: Array.isArray(raw?.ptys) ? raw.ptys : [],
      runtimeDir: typeof raw?.runtimeDir === 'string' ? raw.runtimeDir : '',
    };
  }

  async attach(
    ptyId: string,
    options?: PersistentPtyAttachOptions,
    signal?: AbortSignal,
  ): Promise<PersistentPtyAttachResult> {
    const safeId = validateKeeperPtyId(ptyId);
    const stream = options?.stream ?? true;
    const fromSeq = options?.fromSeq !== undefined ? Math.max(0, Math.floor(options.fromSeq)) : 0;

    // Flush and replace any existing local attachment scrubber before re-attaching
    const prev = this.attachments.get(safeId);
    if (prev) {
      const rem = prev.scrubber.flush();
      if (rem.length > 0) prev.onData?.(rem, prev.lastSeq);
      this.attachments.delete(safeId);
    }

    const extraSecrets = this.getExtraSecrets();
    const scrubber = new StreamingSecretScrubber(
      extraSecrets ? { secretValues: extraSecrets } : undefined,
    );
    if (stream) {
      this.attachments.set(safeId, {
        ptyId: safeId,
        scrubber,
        onData: options?.onData,
        onExit: options?.onExit,
        lastSeq: fromSeq,
      });
    }

    try {
      const raw = await this.sshClient.invokeTool(
        'pty_attach',
        { ptyId: safeId, fromSeq, stream },
        signal,
      ) as PersistentPtyAttachResult;

      const att = this.attachments.get(safeId);
      if (att && typeof raw.seq === 'number') {
        att.lastSeq = raw.seq;
      }
      const scrubbedReplay = scrubRemotePtyReplay(
        typeof raw.replay === 'string' ? raw.replay : '',
        extraSecrets,
      );
      return {
        ...raw,
        replay: scrubbedReplay,
      };
    } catch (err) {
      this.attachments.delete(safeId);
      throw err;
    }
  }

  async detach(ptyId: string, signal?: AbortSignal): Promise<{ readonly detached: boolean; readonly ptyId: string }> {
    const safeId = validateKeeperPtyId(ptyId);
    const att = this.attachments.get(safeId);
    if (att) {
      const flushed = att.scrubber.flush();
      if (flushed.length > 0) att.onData?.(flushed, att.lastSeq);
      this.attachments.delete(safeId);
    }
    return await this.sshClient.invokeTool('pty_detach', { ptyId: safeId }, signal) as {
      readonly detached: boolean;
      readonly ptyId: string;
    };
  }

  async write(
    ptyId: string,
    data: string,
    optionsOrSignal?: AbortSignal | { readonly timeoutMs?: number | undefined },
    signal?: AbortSignal,
  ): Promise<void> {
    const safeId = validateKeeperPtyId(ptyId);
    const isSignal = optionsOrSignal instanceof AbortSignal;
    const effectiveSignal = isSignal ? optionsOrSignal : signal;
    const timeoutMs = !isSignal && optionsOrSignal && typeof optionsOrSignal.timeoutMs === 'number' && Number.isFinite(optionsOrSignal.timeoutMs)
      ? Math.max(0, optionsOrSignal.timeoutMs)
      : undefined;
    await this.sshClient.invokeTool(
      'pty_write',
      {
        ptyId: safeId,
        data,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      effectiveSignal,
    );
  }

  async read(
    ptyId: string,
    options?: { readonly fromSeq?: number | undefined; readonly timeoutMs?: number | undefined },
    signal?: AbortSignal,
  ): Promise<PersistentPtyReadResult> {
    const safeId = validateKeeperPtyId(ptyId);
    const raw = await this.sshClient.invokeTool(
      'pty_read',
      {
        ptyId: safeId,
        ...(options?.fromSeq !== undefined ? { fromSeq: Math.max(0, Math.floor(options.fromSeq)) } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
      signal,
    ) as PersistentPtyReadResult;
    const extraSecrets = this.getExtraSecrets();
    return {
      data: scrubRemotePtyReplay(typeof raw?.data === 'string' ? raw.data : '', extraSecrets),
      seq: typeof raw?.seq === 'number' ? raw.seq : 0,
      exited: Boolean(raw?.exited),
      exitCode: typeof raw?.exitCode === 'number' ? raw.exitCode : null,
    };
  }

  async resize(ptyId: string, cols: number, rows: number, signal?: AbortSignal): Promise<void> {
    const safeId = validateKeeperPtyId(ptyId);
    await this.sshClient.invokeTool('pty_resize', { ptyId: safeId, cols, rows }, signal);
  }

  async close(ptyId: string, signal?: AbortSignal): Promise<{ readonly closed: boolean }> {
    const safeId = validateKeeperPtyId(ptyId);
    const att = this.attachments.get(safeId);
    if (att) {
      const flushed = att.scrubber.flush();
      if (flushed.length > 0) att.onData?.(flushed, att.lastSeq);
      this.attachments.delete(safeId);
    }
    return await this.sshClient.invokeTool('pty_close', { ptyId: safeId }, signal) as {
      readonly closed: boolean;
    };
  }

  dispose(): void {
    for (const att of this.attachments.values()) {
      const flushed = att.scrubber.flush();
      if (flushed.length > 0) att.onData?.(flushed, att.lastSeq);
    }
    this.attachments.clear();
    this.unsubNotifications();
  }
}
