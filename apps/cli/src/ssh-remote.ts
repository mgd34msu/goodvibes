import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { NdjsonLineBuffer, tooLargeText } from '@goodvibes/driver-core';
import {
  DANGEROUS_INJECTION_ENV_KEYS,
  readJsonLine,
  SILENCE_MS,
  spawnContainedProcess,
  stripDynamicLinkerEnv,
  textOnChange,
  type ContainedProcessHandle,
  type UnfinishedChange,
} from '@goodvibes/sandbox';
import {
  ATTACHMENT_PATH,
  MAX_EXEC_OUTPUT_BYTES,
  remoteExecInput,
  type CoreToolDefinition,
  type EditInput,
  type MultiEditInput,
  type ToolActivityContext,
  type ToolExecutionContext,
  type ToolRegistry,
  type ToolRunOutput,
  type WriteInput,
} from '@goodvibes/tools-core';
import { lastChars, unrefTimer, type CallAhead } from '@goodvibes/contracts';
import { createRemoteChanger, PYTHON_SSH_CHANGES, readyChange, type ChangeMethod, type LookingContext } from './ssh-file-edits.ts';
import { createRemoteReader, keepFile, placeThere, PYTHON_SSH_FILES, type JudgedCall, type PlaceThere } from './ssh-files.ts';
import {
  LostLineError,
  PYTHON_SSH_COMMANDS,
  readRemoteCommand,
  RemoteCommandError,
  type RemoteCommandAnswer,
  type RemoteCommandResult,
  type RemoteOutputListener,
  unsureWords,
} from './ssh-commands.ts';
import { createRemoteSearch, PYTHON_SSH_SEARCH, readySearch } from './ssh-search.ts';
import { parseSshTarget, type ParsedSshTarget } from './ssh-target.ts';

export { parseSshTarget, type ParsedSshTarget };
export { RemoteCommandError, type RemoteCommandResult, type RemoteOutputListener };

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

/** Variables for a command there, without the ones that lead programs to other code and without `PATH`. */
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

/**
 * The program that reads, searches and changes files and runs commands on the other computer. It is sent over with
 * each connection, needs only Python 3.6 or later there and takes one JSON-RPC 2.0 call per line. Each call has a thread of its own.
 */
export const PYTHON_SSH_TOOL_SHIM = `
import base64, codecs, contextlib, errno, fcntl, json, math, os, re, select, shutil, signal, stat, subprocess, sys, tempfile, threading, time, unicodedata

SEND_LOCK = threading.Lock()
STATE_LOCK = threading.RLock()
SHUTDOWN_EVENT = threading.Event()
IN_CLEANUP = False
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

${PYTHON_SSH_FILES}

${PYTHON_SSH_SEARCH}

READERS = {"read": lambda params: read_path(kept_output(params["path"]) or place_of(params), params), "find": find_files, "grep": find_text}

${PYTHON_SSH_CHANGES}

${PYTHON_SSH_COMMANDS}

def handle(req):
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
      raise seen_behind(params["path"])
    if method in READERS:
      THIS_READ.rid = rid
      try:
        finish_left()
        result = READERS[method](params)
      except OSError as err:
        raise NotRead(why_not_read(params, err))
      finally:
        READS.pop(rid, None)
      send({"jsonrpc": "2.0", "id": rid, "result": result})
      return
    if method in CHANGERS:
      try:
        result = CHANGERS[method](params)
      except OSError as err:
        raise NotRead(why_not_read(params, err))
      send({"jsonrpc": "2.0", "id": rid, "result": result})
      return
    if method == "exec":
      run_command(rid, params)
      return
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"Unknown method {method}"}})
  except Behind as e:
    send({"jsonrpc": "2.0", "id": rid, "result": {"behind": e.args[0], "names": e.args[1], "root": ROOT}})
  except Exception as e:
    send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": str(e)}})

def cleanup_all_children():
  global IN_CLEANUP
  IN_CLEANUP = True
  SHUTDOWN_EVENT.set()
  ending_commands = threading.Thread(target=end_all_commands, daemon=True)
  ending_commands.start()
  end_changes()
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
    if req.get("method") in READERS:
      READS[req.get("id")] = False
    threading.Thread(target=handle, args=(req,), daemon=True).start()
finally:
  cleanup_all_children()
  # A thread that still waits for a line that is gone must not hold up the end
  os._exit(0)
`.trim();

/** The same for `python3 -c`: one argument can have 128 KB, and it doesn't fit into that as it is. */
export function sshToolProgram(): string {
  return `import base64, zlib; exec(zlib.decompress(base64.b64decode('${deflateSync(PYTHON_SSH_TOOL_SHIM).toString('base64')}')))`;
}

/** How far the start came on the other computer, which says so itself: what else stands on its standard error can be anything. */
type StartedTo = 'reached' | 'no-folder' | 'no-python';

/** Starts the program ($1), in a folder ($2) if there is one. Its own `sh` reads it, whatever shell the user has there. */
const START_THERE = [
  String.raw`say() { printf '{"jsonrpc":"2.0","method":"start","params":{"to":"%s"}}\n' "$1"; }`,
  'say reached',
  'if [ $# -gt 1 ]; then cd -- "$2" || { say no-folder; exit 1; }; fi',
  'command -v python3 >/dev/null || { say no-python; exit 1; }',
  'exec python3 -u -c "$1"',
].join('; ');

export function buildSshToolShimRemoteCommand(remoteCwd?: string): string {
  return ['sh', '-c', posixSingleQuote(START_THERE), 'sh', `"${sshToolProgram()}"`, ...(remoteCwd ? [posixSingleQuote(remoteCwd)] : [])].join(' ');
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

/** The end of what ssh wrote, where the reason stands, without the frames it draws around a warning. */
function reasonOf(said: string): string {
  const reason = said.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('@')).join(' ');
  return reason.length > 400 ? `…${lastChars(reason, 400)}` : reason;
}

/** Why there is no connection, from what ssh wrote. It has no other sign for this. */
function whyNoConnection({ destination, port }: ParsedSshTarget, said: string): string {
  const inTerminal = `\`ssh ${port === undefined ? '' : `-p ${port} `}${destination}\``;
  if (/^@ +WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!/m.test(said)) {
    return `${destination} shows another key than the one this computer knows. ${inTerminal} says which one, and where the old one is kept.`;
  }
  const reason = reasonOf(said);
  if (reason === 'Host key verification failed.') return `This computer doesn't know the key of ${destination} yet. ${inTerminal} shows it and asks whether you trust it.`;
  return `There is no connection to ${destination}${reason ? `: ${reason}` : '.'}`;
}

/** Why it could not start there. Without `startedTo` the other computer was not reached. */
function whyNotStarted(target: ParsedSshTarget, startedTo: StartedTo | undefined, said: string): string {
  const { destination, remoteCwd = '' } = target;
  switch (startedTo) {
    case undefined: return whyNoConnection(target, said);
    case 'no-folder': return `There is no folder ${remoteCwd.startsWith('/') ? '' : '~/'}${remoteCwd} on ${destination} that you may open.`;
    case 'no-python': return `${destination} can be reached, but has no python3. Install Python 3.6 or later there and start again.`;
    case 'reached': {
      const reason = reasonOf(said);
      return `${destination} can be reached, but GoodVibes could not begin its work there, which needs Python 3.6 or later${reason ? `: ${reason}` : '.'}`;
    }
  }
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
  | 'exec';

/** So long the connection may say nothing after a stop. Then the command is ended over another one. */
const ANSWERS_A_STOP_WITHIN_MS = 10_000;

/** After so much of an output has been taken, the program there is told. It sends no more than 2 MB ahead of that. */
const TELLS_AFTER_BYTES = 256 * 1024;

/** One connection to the other machine. */
interface Line {
  readonly proc: ContainedProcessHandle;
  lastHeardAt: number;
  startedTo?: StartedTo | undefined;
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

/**
 * Local-policy-gated SSH JSON-RPC 2.0 remote tool transport.
 * Every remote call MUST pass `authorize(...)` locally BEFORE any frame is written to SSH stdin. Only `placeOf` comes
 * earlier: it says what the call is about. `goOnChanging` belongs to a call that has passed.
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
  /** What the session has to say of files there. */
  readonly notes: string[] = [];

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
      if (err instanceof LostLineError) throw new Error(whyNotStarted(this.target, line.startedTo, this.stderrTail));
      const reason = reasonOf(this.stderrTail);
      throw new Error(`${err instanceof Error ? err.message : String(err)}${reason ? ` (${reason})` : ''}`);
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
    const take = (message: unknown): void => this.take(line, message);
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
      const reason = reasonOf(this.stderrTail);
      const detail = `The connection to ${this.target.destination} was lost${reason ? `: ${reason}` : '.'}`;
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
  private take(line: Line, message: unknown): void {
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
    } else if (method === 'start') {
      line.startedTo = (params as { readonly to: StartedTo }).to;
    } else if (method === 'file/unfinished') {
      this.notes.push(textOnChange(params as UnfinishedChange, this.target.destination));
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
      if (!['read', 'find', 'grep'].includes(method)) return;
      // It goes on there for a while with large files, or many of them.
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
   * Asks here whether the call is allowed, and only then sends it.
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
      tool === 'exec' && params['env'] && typeof params['env'] === 'object'
        ? { ...params, env: sanitizeRemoteEnv(params['env'] as Record<string, string | undefined>) }
        : tool === 'find' || tool === 'grep' ? readySearch(tool, params)
          : tool === 'write' || tool === 'edit' || tool === 'multi_edit' ? readyChange(params) : params;
    await this.connect();
    if (signal?.aborted) {
      throw new Error(`Remote SSH tool "${tool}" aborted`);
    }
    if (tool === 'exec') return await this.runCommand(safeParams, signal, onOutput);
    return await this.callRaw(tool, safeParams, undefined, signal);
  }

  /** Where a path leads there. It is asked before a call is judged, and nothing is read or changed by it. */
  async placeOf(path: string, signal?: AbortSignal): Promise<PlaceThere | undefined> {
    return placeThere(path, await this.callRaw('place', { path }, undefined, signal));
  }

  /** Goes on with a change of a file that `invokeTool` has begun. The program there knows it by its number, and only over the same connection. */
  async goOnChanging(method: ChangeMethod, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!this.line) throw new LostLineError(`The connection to ${this.target.destination} was lost.`);
    return await this.callRaw(method, params, undefined, signal);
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
  registry.notes = sshClient.notes;
  const wrapTool = <Input = Record<string, unknown>>(
    name: string,
    handler: (input: Input, signal: AbortSignal | undefined, ctx: ToolExecutionContext) => Promise<ToolRunOutput>,
    differs: Partial<Pick<CoreToolDefinition, 'inputSchema' | 'description' | 'beforeJudging' | 'describeActivity'>> = {},
  ): void => {
    const existing = registry.get(name);
    if (!existing) return;
    const there: CoreToolDefinition = { ...existing, ...differs };
    const wrapped: CoreToolDefinition = {
      ...there,
      description: `${there.description} [SSH remote: ${sshClient.target.destination}]`,
      // Which folder a command gets on the other computer for its temporary files isn't known here.
      describeActivity: (input, ctx) => ({ ...there.describeActivity(input, ctx), temporaryFolders: undefined }),
      execute: async (rawInput, ctx) => {
        const input = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Input;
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

  /** Where paths led on the other computer the last time; `undefined` for one without a link and other names. Only that computer can say it. */
  const places = new Map<string, PlaceThere | undefined>();
  const pathsOf = ({ place, names }: PlaceThere): readonly string[] => (place === undefined ? names : [place, ...names]);
  const namedPath = (input: unknown): string => String((input as { readonly path?: unknown } | null)?.path ?? '');
  /** A tool for a file or a folder. The user is asked about the one that is really read or changed, as on this computer. */
  const wrapFileTool = <Input = Record<string, unknown>>(
    name: string,
    handler: (input: Input, judged: JudgedCall, ctx: ToolExecutionContext) => Promise<ToolRunOutput>,
    { pathOf = namedPath, lookAt, ...differs }: {
      readonly pathOf?: (input: unknown) => string;
      readonly description?: string;
      /** What the call would change there. */
      readonly lookAt?: (input: Input, judged: JudgedCall, ctx: LookingContext) => Promise<CallAhead>;
    } = {},
  ): void => {
    const existing = registry.get(name);
    if (!existing) return;
    const describe = (input: unknown, ctx: ToolActivityContext | undefined, there: PlaceThere | undefined): ReturnType<CoreToolDefinition['describeActivity']> => {
      const said = existing.describeActivity(input, { ...ctx, placeOf: () => there?.place });
      return there ? { ...said, targetPaths: [...(said.targetPaths ?? []), ...pathsOf(there)], placesThere: there.placesThere } : said;
    };
    wrapTool<Input>(name, async (input, _signal, ctx) => {
      const path = pathOf(input);
      const judgedPaths = new Set(ctx.judged?.targetPaths);
      const isJudged = (there: PlaceThere): boolean => pathsOf(there).every((one) => judgedPaths.has(one));
      const known = places.get(path);
      const done = await handler(input, {
        known: known && known.why === undefined && isJudged(known) ? known : undefined,
        found: async (there) => {
          places.set(path, there);
          if (!there || isJudged(there)) return;
          const { label, targetPaths = [], placesThere } = describe(input, ctx, there);
          const { allowed, reason } = await ctx.judged?.again({ label, targetPaths, placesThere }) ?? { allowed: false, reason: 'Name that path itself.' };
          if (!allowed) {
            const where = there.place === undefined || judgedPaths.has(there.place)
              ? `"${path}" is also called ${there.names.map((name) => `"${name}"`).join(' and ')}.`
              : `"${path}" leads through a symbolic link to "${there.place}".`;
            throw new Error(`${where} ${reason ?? 'That was not allowed.'}`);
          }
          for (const one of pathsOf(there)) judgedPaths.add(one);
        },
      }, ctx);
      if (done.ok && !places.has(path)) places.set(path, undefined);
      return done;
    }, {
      ...differs,
      beforeJudging: async (input, signal) => {
        const path = pathOf(input);
        // Nobody is asked about most readings, and those don't wait for this. What stood in the way the last time can be gone.
        if (!path || (places.has(path) && places.get(path)?.why === undefined) || (existing.riskClass === 'read' && !await isAskedAbout(name, path))) return;
        places.set(path, await sshClient.placeOf(path, signal));
      },
      describeActivity: (input, ctx) => {
        const path = pathOf(input);
        const there = places.get(path);
        return {
          ...describe(input, ctx, there),
          lookAhead: async (signal) => {
            if (there?.why !== undefined) return { whyNot: there.why };
            // It can lead somewhere else by now. The call itself has that judged.
            let isMoved = false;
            const ahead = await lookAt?.(input as Input, {
              known: there,
              found: async (now) => {
                isMoved = now !== undefined && !pathsOf(now).every((one) => there !== undefined && pathsOf(there).includes(one));
                if (isMoved) throw new Error(`"${path}" leads somewhere else now.`);
              },
            }, { judgmentPort: ctx?.judgmentPort, signal: signal ?? new AbortController().signal });
            return (isMoved ? undefined : ahead) ?? {};
          },
        };
      },
    });
  };

  const numberIn = (input: Record<string, unknown>, ...names: readonly string[]): number | undefined => {
    const value = names.map((name) => input[name]).find((one): one is number => typeof one === 'number' && one >= 1);
    return value === undefined ? undefined : Math.floor(value);
  };
  const overSsh = (shown: ToolRunOutput, name = ''): ToolRunOutput => (shown.ok ? { ...shown, summary: `${shown.summary ?? name} over SSH` } : shown);

  const readHere = registry.get('read');
  const kept = keepFile();
  const readThere = createRemoteReader((params, signal) => sshClient.invokeTool('read', params, signal), sshClient.target.destination, kept);
  wrapFileTool('read', async (input, judged, ctx) => {
    const path = namedPath(input);
    // What is attached to the conversation is on this computer, and so are the long answers that GoodVibes has kept.
    if (readHere && (path.startsWith(ATTACHMENT_PATH) || path.startsWith('$TMPDIR/'))) return readHere.execute(input, ctx);
    const startLine = numberIn(input, 'startLine', 'offset') ?? 1;
    const limit = numberIn(input, 'limit');
    return overSsh(await readThere({
      path,
      startLine,
      startColumn: numberIn(input, 'startColumn'),
      endLine: numberIn(input, 'endLine') ?? (limit === undefined ? undefined : startLine + limit - 1),
      pages: typeof input['pages'] === 'string' ? input['pages'] : undefined,
    }, ctx, judged), path);
  });

  const searchThere = createRemoteSearch((tool, params, signal) => sshClient.invokeTool(tool, params, signal), (listener) => sshClient.onNotification(listener));
  const folderOf = (input: unknown): string => {
    const { dir, path } = input as { readonly dir?: unknown; readonly path?: unknown };
    return [dir, path].find((one): one is string => typeof one === 'string' && one.trim() !== '') ?? '';
  };
  wrapFileTool('glob', async (input, judged, ctx) => overSsh(await searchThere.glob({
    pattern: String(input['pattern'] ?? '*'),
    dir: folderOf(input) || undefined,
    maxResults: numberIn(input, 'maxResults', 'limit'),
    offset: numberIn(input, 'offset'),
  }, ctx, judged)), { pathOf: folderOf });
  wrapFileTool('grep', async (input, judged, ctx) => overSsh(await searchThere.grep({
    query: String(input['query'] ?? input['pattern'] ?? ''),
    dir: folderOf(input) || undefined,
    regex: input['regex'] === true,
    glob: typeof input['glob'] === 'string' ? input['glob'] : undefined,
    maxMatches: numberIn(input, 'maxMatches', 'limit'),
    offset: numberIn(input, 'offset'),
  }, ctx, judged)), { pathOf: folderOf });

  const changeThere = createRemoteChanger({
    begin: (tool, params, signal) => sshClient.invokeTool(tool, params, signal),
    goOn: (method, params, signal) => sshClient.goOnChanging(method, params, signal),
    destination: sshClient.target.destination,
    kept,
  });
  wrapFileTool<WriteInput>('write', async (input, judged, ctx) => overSsh(await changeThere.make({ tool: 'write', input }, ctx, judged)), {
    description: 'Create or overwrite a file inside the workspace.',
    lookAt: (input, judged, ctx) => changeThere.lookAt({ tool: 'write', input }, ctx, judged),
  });
  wrapFileTool<EditInput>('edit', async (input, judged, ctx) => overSsh(await changeThere.make({ tool: 'edit', input }, ctx, judged)), {
    lookAt: (input, judged, ctx) => changeThere.lookAt({ tool: 'edit', input }, ctx, judged),
  });
  wrapFileTool<MultiEditInput>('multi_edit', async (input, judged, ctx) => overSsh(await changeThere.make({ tool: 'multi_edit', input }, ctx, judged)), {
    lookAt: (input, judged, ctx) => changeThere.lookAt({ tool: 'multi_edit', input }, ctx, judged),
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
