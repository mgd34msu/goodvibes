/**
 * Commands on the other machine of an `--ssh` session, as a part of the Python program there: they run until they are
 * done or stopped, with their output as it comes, and are ended with everything they have started. For Python 3.6 on.
 */
import { shownOutput } from '@goodvibes/sandbox';

export const PYTHON_SSH_COMMANDS = String.raw`
COMMANDS = {}
RUN_ID = os.urandom(8).hex()
HAS_PROC = os.path.isdir("/proc/self")
OUTPUTS = {"folder": None, "are_done": False}

def new_command():
  return {"proc": None, "begun": threading.Event(), "ended_by": None, "over": threading.Event(), "has_ended": None}

def mark_of(run_id, rid):
  return "%s:%s" % (run_id, rid)

def running_here():
  """Every process of this machine: its parent, its group, and whether it is over already."""
  found = {}
  if HAS_PROC:
    for name in os.listdir("/proc"):
      if not name.isdigit():
        continue
      try:
        with open("/proc/" + name + "/stat", "rb") as f:
          state, parent, group = f.read().rpartition(b")")[2].split()[:3]
        found[int(name)] = (int(parent), int(group), state == b"Z")
      except (OSError, ValueError):
        pass
    return found
  listed = subprocess.run(
    ["ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat="],
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
  ).stdout
  for line in listed.splitlines():
    fields = line.split()
    if len(fields) >= 4:
      found[int(fields[0])] = (int(fields[1]), int(fields[2]), fields[3].startswith(b"Z"))
  return found

def is_marked(pid, marks):
  try:
    with open("/proc/%d/environ" % pid, "rb") as f:
      given = f.read().split(b"\0")
  except OSError:
    return False
  return any(("GOODVIBES_COMMAND=" + mark).encode() in given for mark in marks)

def started_by(marks, pid=None):
  """What these commands have started and still runs, also what went into a session of its own or has lost its parent."""
  here = running_here()
  found = set(one for one, (_, group, _) in here.items() if (pid is not None and pid in (one, group)) or is_marked(one, marks))
  while True:
    more = set(one for one, (parent, _, _) in here.items() if parent in found) - found
    if not more:
      break
    found |= more
  found.discard(os.getpid())
  return [one for one in found if one in here and not here[one][2]]

def end_commands(marks, pid=None):
  """Ends commands with everything they have started. False when some of it is still there, such as what runs as root."""
  for how, seconds in ((signal.SIGTERM, 1.5), (signal.SIGKILL, 2.5)):
    told, until = set(), time.monotonic() + seconds
    while time.monotonic() < until:
      running = started_by(marks, pid)
      if not running:
        return True
      for one in running:
        if one not in told:
          told.add(one)
          try:
            os.kill(one, how)
          except OSError:
            pass
      time.sleep(0.05)
  return not started_by(marks, pid)

def end_command(rid, ended_by):
  entry = COMMANDS.get(rid)
  if not entry:
    return
  if entry["ended_by"]:
    entry["over"].wait()
    return
  entry["ended_by"] = ended_by
  entry["begun"].wait()
  if entry["proc"]:
    entry["has_ended"] = end_commands([mark_of(RUN_ID, rid)], entry["proc"].pid)
  entry["over"].set()

def is_shim(pid):
  try:
    if HAS_PROC:
      with open("/proc/%d/cmdline" % pid, "rb") as f:
        said = f.read()
    else:
      said = subprocess.run(["ps", "-o", "command=", "-p", str(pid)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    return b"zlib.decompress(base64.b64decode(" in said
  except OSError:
    return False

def end_run(run_id, shim, requests):
  """Ends the commands of a connection that is gone. None when it can't be made sure that they have ended."""
  was_there = is_shim(shim)
  if was_there:
    # It ends all it has started, and then itself
    until = time.monotonic() + 8
    try:
      os.kill(shim, signal.SIGTERM)
    except OSError:
      pass
    while is_shim(shim) and time.monotonic() < until:
      time.sleep(0.05)
  if HAS_PROC:
    return end_commands([mark_of(run_id, rid) for rid in requests])
  return True if was_there and not is_shim(shim) else None

def open_outputs(name):
  """Where outputs go that are too long to be shown. /var/tmp is on the disk, /tmp is often in memory."""
  if not isinstance(name, str) or not re.match(r"^[A-Za-z0-9-]{8,64}$", name):
    return
  for base in ("/var/tmp", tempfile.gettempdir()):
    folder = os.path.join(base, "goodvibes-outputs-%d" % os.getuid())
    try:
      os.makedirs(folder, mode=0o700, exist_ok=True)
      st = os.lstat(folder)
      if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        continue
      left = os.listdir(folder)
    except OSError:
      continue
    OUTPUTS["folder"] = os.path.join(folder, name)
    for other in left:
      at = os.path.join(folder, other)
      try:
        # Of a session that was cut off
        if other != name and os.lstat(at).st_mtime < time.time() - 30 * 86400:
          shutil.rmtree(at, ignore_errors=True)
      except OSError:
        pass
    return

def kept_output(path):
  """A file with a whole output, which can be read although it is outside of the folder of the session."""
  folder = OUTPUTS["folder"]
  if folder and isinstance(path, str) and os.path.dirname(path) == folder and re.match(r"^output-[0-9a-f]{8}\.txt$", os.path.basename(path)):
    return path
  return None

class LongOutput:
  """What one stream of a command writes. When that is too long to be shown, only its beginning and its end stay in memory."""

  def __init__(self, shown):
    self.start_size = shown * 6 // 10
    self.end_size = shown - self.start_size
    self.shown = shown
    self.start = bytearray()
    self.end = None
    self.bytes = 0
    self.new_lines = 0
    self.is_in_line = False
    self.path = os.path.join(OUTPUTS["folder"], "output-" + os.urandom(4).hex() + ".txt") if OUTPUTS["folder"] else None
    self.file = None
    self.in_file = 0

  def add(self, piece):
    self.bytes += len(piece)
    self.new_lines += piece.count(b"\n")
    self.is_in_line = not piece.endswith(b"\n")
    if self.end is None:
      self.start += piece
      if self.bytes <= self.shown:
        return
      self.keep(self.start)
      self.end = self.start[self.start_size:]
      del self.start[self.start_size:]
    else:
      self.keep(piece)
      self.end += piece
    if len(self.end) > 2 * self.end_size:
      del self.end[:-self.end_size]

  def keep(self, piece):
    if self.path is None or self.file == -1:
      return
    try:
      if self.file is None:
        os.makedirs(OUTPUTS["folder"], mode=0o700, exist_ok=True)
        self.file = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
      # An output that never ends must not fill the disk: its file may only take up as much as it leaves free.
      disk = os.fstatvfs(self.file)
      if self.in_file + len(piece) > disk.f_bavail * disk.f_frsize:
        return self.close()
      left = memoryview(bytes(piece))
      while left:
        written = os.write(self.file, left)
        self.in_file += written
        left = left[written:]
    except OSError:
      self.close()

  def close(self):
    if self.file is not None and self.file >= 0:
      os.close(self.file)
    self.file = -1

  def answer(self):
    """All of it as a text, or its beginning and its end and what is to be said of the rest."""
    if self.end is None:
      return self.start.decode("utf-8", errors="replace")
    return {
      "start": base64.b64encode(self.start).decode(),
      "end": base64.b64encode(self.end[-self.end_size:]).decode(),
      "bytes": self.bytes,
      "newLines": self.new_lines,
      "isInLine": self.is_in_line,
      "inFile": self.in_file,
      "path": self.path if self.in_file else None,
    }

def run_command(rid, params):
  entry = COMMANDS[rid]
  outputs = []
  proc = None
  try:
    cwd = check_gv_path(params.get("cwd", "."))
    seconds = None
    if params.get("timeoutMs") is not None:
      try:
        seconds = float(params["timeoutMs"]) / 1000.0
      except Exception:
        seconds = math.nan
      if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("exec timeoutMs must be a finite positive number")
    try:
      shown = max(1024, min(4194304, int(params.get("maxOutputBytes", 262144))))
    except Exception:
      shown = 262144
    is_streamed = bool(params.get("stream", False))
    env = scrub_env(params.get("env"))
    env["GOODVIBES_COMMAND"] = mark_of(RUN_ID, rid)
    proc = subprocess.Popen(
      ["/bin/sh", "-c", params.get("command", "")],
      cwd=cwd,
      env=env,
      stdin=subprocess.DEVNULL,
      stdout=subprocess.PIPE,
      stderr=subprocess.PIPE,
      start_new_session=True,
      close_fds=True,
    )
    entry["proc"] = proc
    entry["begun"].set()
    deadline = None if seconds is None else time.monotonic() + seconds
    outputs = [LongOutput(shown), LongOutput(shown)]
    pipes = {proc.stdout.fileno(): 0, proc.stderr.fileno(): 1}
    # What it has left running in the background can go on writing. Only what comes until then belongs to the command,
    # and what was in the pipes already, which is never more than a megabyte.
    until = None
    late = 0
    while True:
      now = time.monotonic()
      if deadline is not None and now >= deadline:
        deadline = None
        threading.Thread(target=end_command, args=(rid, "timedOut"), daemon=True).start()
      is_over = entry["over"].is_set() or (not entry["ended_by"] and proc.poll() is not None)
      if is_over and until is None:
        until = now + 0.25
      wait = max(0.0, min([0.25] + [at - now for at in (deadline, until) if at is not None]))
      if not pipes:
        if is_over:
          break
        if entry["ended_by"]:
          entry["over"].wait()
          continue
        try:
          proc.wait(wait)
        except subprocess.TimeoutExpired:
          pass
        continue
      ready, _, _ = select.select(list(pipes), [], [], wait)
      for pipe in ready:
        try:
          piece = os.read(pipe, 65536)
        except OSError:
          piece = b""
        if not piece:
          del pipes[pipe]
          continue
        if until is not None and now >= until:
          late += len(piece)
        if is_streamed:
          send({"jsonrpc": "2.0", "method": "exec/chunk", "params": {"requestId": rid, "stream": pipes[pipe], "base64": base64.b64encode(piece).decode()}})
        else:
          outputs[pipes[pipe]].add(piece)
      if until is not None and now >= until and (not ready or late > 1048576):
        break
    for output in outputs:
      output.close()
    code = proc.poll()
    result = {
      "exitCode": 128 - code if code is not None and code < 0 else code,
      "stdout": outputs[0].answer(),
      "stderr": outputs[1].answer(),
    }
    if code is not None and code < 0:
      try:
        result["signal"] = signal.Signals(-code).name
      except ValueError:
        pass
    if entry["ended_by"]:
      result[entry["ended_by"]] = True
    if entry["has_ended"] is False:
      result["stillRuns"] = True
    COMMANDS.pop(rid, None)
    send({"jsonrpc": "2.0", "id": rid, "result": result})
    # What goes on in the background would be ended by a pipe nobody reads
    while pipes:
      for pipe in select.select(list(pipes), [], [])[0]:
        try:
          if not os.read(pipe, 65536):
            del pipes[pipe]
        except OSError:
          del pipes[pipe]
  finally:
    entry["begun"].set()
    COMMANDS.pop(rid, None)
    for output in outputs:
      output.close()
    if proc:
      proc.stdout.close()
      proc.stderr.close()

def end_all_commands():
  ending = [threading.Thread(target=end_command, args=(rid, "stopped"), daemon=True) for rid in list(COMMANDS)]
  for one in ending:
    one.start()
  for one in ending:
    one.join(10)
  if OUTPUTS["are_done"] and OUTPUTS["folder"]:
    shutil.rmtree(OUTPUTS["folder"], ignore_errors=True)
`;

/** A command on the other machine that was stopped, or whose connection was lost. */
export class RemoteCommandError extends Error {
  override readonly name = 'RemoteCommandError';

  constructor(
    message: string,
    /** Whether it has ended there with everything it had started. Undefined when that could not be found out. */
    readonly hasEnded: boolean | undefined,
    readonly stdout = '',
    readonly stderr = '',
  ) {
    super(message);
  }
}

/** Gets each piece of an output as it comes, from the first (0) or the second stream. What it returns is waited for. */
export type RemoteOutputListener = (piece: Uint8Array, stream: 0 | 1) => void | Promise<void>;

/** How a command on the other machine has ended. */
export interface RemoteCommandResult {
  /** Null when it could not be ended. 128 and more when a signal ended it, which `signal` names. */
  readonly exitCode: number | null;
  /**
   * All of it, or its beginning and its end with a note of what is missing between them and where that can be read.
   * Empty when a listener got it all.
   */
  readonly stdout: string;
  readonly stderr: string;
  readonly signal?: string | undefined;
  /** Ended because it took longer than its `timeoutMs`. */
  readonly timedOut?: boolean | undefined;
  readonly stopped?: boolean | undefined;
  /** Something of it could not be ended, such as what runs as root. */
  readonly stillRuns?: boolean | undefined;
}

/** What the program there gives of one stream. */
type RemoteOutput = string | {
  readonly start: string;
  readonly end: string;
  readonly bytes: number;
  readonly newLines: number;
  readonly isInLine: boolean;
  readonly inFile: number;
  readonly path: string | null;
};

export type RemoteCommandAnswer = Omit<RemoteCommandResult, 'stdout' | 'stderr'> & {
  readonly stdout?: RemoteOutput | undefined;
  readonly stderr?: RemoteOutput | undefined;
};

const textOf = (output: RemoteOutput = ''): string => (typeof output === 'string' ? output : shownOutput({
  ...output,
  start: Buffer.from(output.start, 'base64'),
  end: Buffer.from(output.end, 'base64'),
  path: output.path ?? undefined,
}));

export const readRemoteCommand = (answer: RemoteCommandAnswer): RemoteCommandResult => ({
  ...answer,
  stdout: textOf(answer.stdout),
  stderr: textOf(answer.stderr),
});
