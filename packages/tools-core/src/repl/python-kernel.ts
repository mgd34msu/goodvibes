import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { unrefTimer, type PermissionMode } from '@goodvibes/contracts';
import type { PolicyDecision, PolicyGate, PolicyRequest } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeWorkspaceDir,
  ContainmentUnavailableError,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  type ContainedProcessOptions,
  type RemoteSandboxProvider,
  type RemoteSandboxSessionHandle,
} from '@goodvibes/sandbox';
import {
  resolveToolContainment,
  type CoreToolDefinition,
  type ToolExecutionContext,
  type ToolRegistry,
} from '../index.ts';
import { resolveContainedWorkspaceBinds, resolveWorkspaceRoots } from '../multi-workspace.ts';
import { assertNoUnconsumedSecretRefs } from '../secret-ref-store.ts';

// ---------------------------------------------------------------------------
// Persistent Python PTC Kernel
// ---------------------------------------------------------------------------

export const PTC_FRAME_PREFIX = '__GV_PTC_JSONRPC__:';
export const DEFAULT_PTC_MAX_SESSIONS = 16;
export const DEFAULT_PTC_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_PTC_EVAL_TIMEOUT_MS = 60_000;
export const DEFAULT_PTC_MAX_TOOL_CALLS_PER_EVAL = 64;
export const DEFAULT_PTC_MAX_CONCURRENT_TOOL_CALLS = 1;
export const DEFAULT_PTC_MAX_OUTPUT_BYTES = 256 * 1024;
export const MAX_PTC_CODE_BYTES = 256 * 1024;
export const MAX_PTC_FRAME_LINE_BYTES = 4 * 1024 * 1024;

const FORBIDDEN_RECURSIVE_TOOLS = new Set(['python_ptc', 'codemode']);

/**
 * Persistent isolated Python 3 REPL bootstrap communicating with the host via
 * nonce-authenticated newline-delimited JSON-RPC 2.0 over a duplicated private control FD.
 * Standard fd 1 and `sys.__stdout__` are detached from the host pipe so guest code cannot
 * spoof `eval.result` or bypass host-enforced tool-call quotas.
 */
export const PYTHON_PTC_KERNEL_BOOTSTRAP = `
def _gv_boot():
    import ast
    import contextlib
    import io
    import json
    import math
    import os
    import sys
    import traceback

    try:
        ctrl_out_fd = os.dup(1)
        devnull_fd = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(devnull_fd, 1)
        finally:
            os.close(devnull_fd)
        ctrl_out = os.fdopen(ctrl_out_fd, "w", buffering=1, encoding="utf-8")
    except Exception:
        ctrl_out = sys.stdout
    try:
        ctrl_in_fd = os.dup(0)
        ctrl_in = os.fdopen(ctrl_in_fd, "r", encoding="utf-8")
    except Exception:
        ctrl_in = sys.stdin

    sys.stdout = io.StringIO()
    sys.__stdout__ = io.StringIO()

    init_line = ctrl_in.readline()
    if not init_line:
        return
    init_cfg = json.loads(init_line)
    eval_prefix = str(init_cfg["evalPrefix"])
    tool_prefix = str(init_cfg["toolPrefix"])
    legacy_prefix = ${JSON.stringify(PTC_FRAME_PREFIX)}

    def _to_jsonable(val, depth=0):
        if depth > 16:
            return repr(val)
        if isinstance(val, float):
            f = float(val)
            return f if math.isfinite(f) else repr(f)
        if val is None or isinstance(val, (bool, int, str)):
            return val
        if isinstance(val, (list, tuple)):
            return [_to_jsonable(x, depth + 1) for x in val]
        if isinstance(val, dict):
            return {str(k): _to_jsonable(v, depth + 1) for k, v in val.items()}
        return repr(val)

    def _make_tool_bridge(t_prefix, c_in, c_out, to_json):
        state = {"next_id": 1, "calls": 0, "max_calls": 64}

        def _call_tool(name, args=None):
            if not isinstance(name, str) or not name.strip():
                raise ValueError("call_tool requires a non-empty string tool name")
            if args is None:
                args = {}
            if not isinstance(args, dict):
                raise ValueError("call_tool args must be a dict")
            state["calls"] += 1
            if state["calls"] > state["max_calls"]:
                raise RuntimeError(f"Python PTC tool call limit ({state['max_calls']}) exceeded")
            call_id = state["next_id"]
            state["next_id"] += 1
            c_out.write(t_prefix + json.dumps({
                "jsonrpc": "2.0",
                "id": call_id,
                "method": "tool.call",
                "params": {"name": name, "args": to_json(args)},
            }, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\\n")
            c_out.flush()
            while True:
                line = c_in.readline()
                if not line:
                    raise RuntimeError("Host closed Python PTC channel during tool call")
                line = line.strip()
                if not line:
                    continue
                if line.startswith(legacy_prefix):
                    line = line[len(legacy_prefix):]
                msg = json.loads(line)
                if msg.get("id") == call_id:
                    if "error" in msg and msg["error"] is not None:
                        err_obj = msg["error"]
                        err_msg = err_obj.get("message", "Tool call failed") if isinstance(err_obj, dict) else str(err_obj)
                        raise RuntimeError(err_msg)
                    return msg.get("result")

        class _ToolsProxy:
            def __getattr__(self, tool_name):
                if tool_name.startswith("__"):
                    raise AttributeError(tool_name)
                def _invoke(args_dict=None, **kwargs):
                    payload = {}
                    if isinstance(args_dict, dict):
                        payload.update(args_dict)
                    elif args_dict is not None:
                        raise TypeError("Positional argument to tools.<name>() must be a dict")
                    payload.update(kwargs)
                    return _call_tool(tool_name, payload)
                return _invoke

        return _call_tool, _ToolsProxy(), state

    call_tool_fn, tools_proxy, tool_state = _make_tool_bridge(tool_prefix, ctrl_in, ctrl_out, _to_jsonable)
    user_ns = {"__builtins__": __builtins__, "call_tool": call_tool_fn, "tools": tools_proxy}

    def _send_eval(obj):
        ctrl_out.write(eval_prefix + json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\\n")
        ctrl_out.flush()

    def _handle_eval(req_id, params):
        code = params.get("code", "")
        bindings = params.get("bindings")
        max_calls = params.get("maxToolCalls")
        if isinstance(max_calls, int) and max_calls > 0:
            tool_state["max_calls"] = max_calls
        tool_state["calls"] = 0
        if isinstance(bindings, dict):
            for k, v in bindings.items():
                if isinstance(k, str) and not (k.startswith("__") and k.endswith("__")) and k not in ("call_tool", "tools"):
                    user_ns[k] = v
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        result_val = None
        ok = True
        error_text = None
        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            try:
                tree = ast.parse(code, filename="<python-ptc>", mode="exec")
                if tree.body and isinstance(tree.body[-1], ast.Expr):
                    last_expr = tree.body.pop()
                    if tree.body:
                        exec(compile(tree, "<python-ptc>", "exec"), user_ns, user_ns)
                    expr_mod = ast.Expression(body=last_expr.value)
                    ast.fix_missing_locations(expr_mod)
                    result_val = eval(compile(expr_mod, "<python-ptc>", "eval"), user_ns, user_ns)
                else:
                    exec(compile(tree, "<python-ptc>", "exec"), user_ns, user_ns)
            except Exception as exc:
                ok = False
                error_text = "".join(traceback.format_exception_only(type(exc), exc)).strip() or str(exc)
        payload = {
            "ok": ok,
            "stdout": stdout_buf.getvalue(),
            "stderr": stderr_buf.getvalue(),
            "toolCalls": tool_state["calls"],
        }
        if ok:
            if result_val is not None:
                payload["result"] = _to_jsonable(result_val)
        else:
            payload["error"] = error_text or "Python execution failed"
        _send_eval({"jsonrpc": "2.0", "id": req_id, "result": payload})

    _send_eval({"jsonrpc": "2.0", "method": "ready", "params": {"version": sys.version.split()[0]}})

    while True:
        raw_line = ctrl_in.readline()
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith(legacy_prefix):
            line = line[len(legacy_prefix):]
        try:
            req = json.loads(line)
        except Exception:
            continue
        method = req.get("method")
        if method == "shutdown":
            break
        if method == "eval":
            _handle_eval(req.get("id"), req.get("params") or {})

_gv_boot()
`.trim();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PythonPtcPolicyDecision = PolicyDecision & {
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
};

export type PythonPtcPolicyEvaluator = (
  request: PolicyRequest,
) => Promise<PythonPtcPolicyDecision> | PythonPtcPolicyDecision;

export type PythonPtcPolicyAskHandler = (
  request: PolicyRequest,
  decision: Extract<PolicyDecision, { readonly action: 'ask' }>,
) => Promise<boolean> | boolean;

export type PythonPtcSpawnProcessFn = (
  argv: readonly string[],
  options: ContainedProcessOptions,
) => ContainedProcessHandle;

export interface PythonPtcKernelManagerOptions {
  readonly registry: ToolRegistry;
  readonly policyGate?: PolicyGate | undefined;
  readonly policyCheck?: PythonPtcPolicyEvaluator | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly permissionMode?: PermissionMode | ((sessionId: string) => PermissionMode) | undefined;
  readonly onPolicyAsk?: PythonPtcPolicyAskHandler | undefined;
  readonly maxSessions?: number | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly defaultEvalTimeoutMs?: number | undefined;
  readonly maxToolCallsPerEval?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly pythonBin?: string | undefined;
  /** Defaults to `spawnContainedProcess` from `@goodvibes/sandbox`. */
  readonly spawnProcess?: PythonPtcSpawnProcessFn | undefined;
  /** Optional cloud/container `RemoteSandboxProvider` used instead of local contained process. */
  readonly remoteSandbox?: RemoteSandboxProvider | undefined;
  readonly clock?: (() => number) | undefined;
}

export interface PythonPtcEvalInput {
  readonly code: string;
  readonly bindings?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly requireSandbox?: boolean | undefined;
  readonly isolateNetwork?: boolean | undefined;
}

export interface PythonPtcEvalResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly toolCalls: number;
  readonly backend: 'local-contained' | 'remote-sandbox';
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
}

export interface PythonPtcSessionInfo {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly backend: 'local-contained' | 'remote-sandbox';
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly evalCount: number;
  readonly toolCallCount: number;
  readonly alive: boolean;
}

interface PythonPtcSecurityPosture {
  readonly backend: 'local-contained' | 'remote-sandbox';
  readonly requireBoundary: boolean;
  readonly isolateNetwork: boolean;
  readonly workspaceRoot: string;
  readonly extraRwBindsKey: string;
  readonly extraRoBindsKey: string;
  readonly primaryReadOnly: boolean;
}

interface PendingEvalWaiter {
  readonly id: number;
  readonly ctx: ToolExecutionContext;
  hostToolCalls: number;
  inFlightToolCalls: number;
  readonly resolve: (res: PythonPtcEvalResult) => void;
  readonly reject: (err: Error) => void;
  readonly cleanup: () => void;
}

interface LocalKernelSession {
  readonly kind: 'local-contained';
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly posture: PythonPtcSecurityPosture;
  readonly evalFramePrefix: string;
  readonly toolFramePrefix: string;
  readonly handle: ContainedProcessHandle;
  readonly createdAt: number;
  lastUsedAt: number;
  evalCount: number;
  toolCallCount: number;
  alive: boolean;
  nextReqId: number;
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  activeEval?: PendingEvalWaiter | undefined;
  readonly queue: Promise<void>;
  tail: Promise<void>;
  readonly readyPromise: Promise<void>;
  resolveReady: () => void;
  rejectReady: (err: Error) => void;
  stderrTail: string;
}

interface RemoteKernelSession {
  readonly kind: 'remote-sandbox';
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly posture: PythonPtcSecurityPosture;
  readonly remoteHandle: RemoteSandboxSessionHandle;
  readonly stateFilePath: string;
  readonly createdAt: number;
  lastUsedAt: number;
  evalCount: number;
  toolCallCount: number;
  alive: boolean;
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  tail: Promise<void>;
}

function shouldRespawnForPosture(
  existing: PythonPtcSecurityPosture,
  desired: PythonPtcSecurityPosture,
): boolean {
  if (existing.backend !== desired.backend) return true;
  if (existing.workspaceRoot !== desired.workspaceRoot) return true;
  if (existing.extraRwBindsKey !== desired.extraRwBindsKey) return true;
  if (existing.extraRoBindsKey !== desired.extraRoBindsKey) return true;
  if (existing.primaryReadOnly !== desired.primaryReadOnly) return true;
  if (!existing.requireBoundary && desired.requireBoundary) return true;
  if (!existing.isolateNetwork && desired.isolateNetwork) return true;
  return false;
}

type KernelSession = LocalKernelSession | RemoteKernelSession;

function capTextBytes(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  return {
    text: `${buf.subarray(0, maxBytes).toString('utf8')}\n[Output truncated at ${maxBytes} bytes]`,
    truncated: true,
  };
}

function redactUnknownForKernel(value: unknown, secretValues?: readonly string[], depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactLocalText(value, secretValues);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((v) => redactUnknownForKernel(v, secretValues, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = redactUnknownForKernel(v, secretValues, depth + 1);
    }
    return out;
  }
  return redactLocalText(String(value), secretValues);
}

// ---------------------------------------------------------------------------
// Manager Implementation
// ---------------------------------------------------------------------------

export class PythonPtcKernelManager {
  private readonly sessions = new Map<string, KernelSession>();
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly defaultEvalTimeoutMs: number;
  private readonly maxToolCallsPerEval: number;
  private readonly maxOutputBytes: number;
  private readonly pythonBin: string;
  private readonly spawnProcess: PythonPtcSpawnProcessFn;
  private readonly remoteSandbox?: RemoteSandboxProvider | undefined;
  private readonly clock: () => number;

  constructor(private readonly options: PythonPtcKernelManagerOptions) {
    this.maxSessions = Math.max(1, Math.min(128, Math.floor(options.maxSessions ?? DEFAULT_PTC_MAX_SESSIONS)));
    this.idleTimeoutMs = Math.max(1_000, Math.floor(options.idleTimeoutMs ?? DEFAULT_PTC_IDLE_TIMEOUT_MS));
    this.defaultEvalTimeoutMs = Math.max(100, Math.floor(options.defaultEvalTimeoutMs ?? DEFAULT_PTC_EVAL_TIMEOUT_MS));
    this.maxToolCallsPerEval = Math.max(1, Math.min(256, Math.floor(options.maxToolCallsPerEval ?? DEFAULT_PTC_MAX_TOOL_CALLS_PER_EVAL)));
    this.maxOutputBytes = Math.max(1_024, Math.floor(options.maxOutputBytes ?? DEFAULT_PTC_MAX_OUTPUT_BYTES));
    this.pythonBin = options.pythonBin?.trim() || 'python3';
    this.spawnProcess = options.spawnProcess ?? spawnContainedProcess;
    this.remoteSandbox = options.remoteSandbox;
    this.clock = options.clock ?? (() => Date.now());
  }

  hasSession(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    return Boolean(s && s.alive);
  }

  listSessions(): readonly PythonPtcSessionInfo[] {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      workspaceRoot: s.workspaceRoot,
      backend: s.kind,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      evalCount: s.evalCount,
      toolCallCount: s.toolCallCount,
      alive: s.alive,
    }));
  }

  async evictIdleSessions(): Promise<string[]> {
    const now = this.clock();
    const evicted: string[] = [];
    for (const [sid, session] of [...this.sessions.entries()]) {
      if (now - session.lastUsedAt >= this.idleTimeoutMs) {
        await this.teardownSession(sid);
        evicted.push(sid);
      }
    }
    return evicted;
  }

  /**
   * Cleanly tear down a session's persistent Python kernel (for `session.delete` and `session.rewind`).
   */
  async teardownSession(sessionId: string, reason?: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    session.alive = false;
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }

    if (session.kind === 'remote-sandbox') {
      try {
        await this.remoteSandbox?.destroySession(session.remoteHandle.id);
      } catch {
        // Best-effort remote teardown
      }
      return true;
    }

    if (session.activeEval) {
      const active = session.activeEval;
      session.activeEval = undefined;
      active.cleanup();
      active.reject(new Error(reason ?? `Python PTC kernel for session "${sessionId}" was torn down.`));
    }

    await stopChildGracefully(session.handle, {
      cancel: () => {
        try {
          session.handle.stdin?.write(`${PTC_FRAME_PREFIX}${JSON.stringify({ jsonrpc: '2.0', method: 'shutdown' })}\n`);
        } catch {
          // stdin may already be closed
        }
      },
      graceMs: 150,
      forcedExitMs: 1_500,
    });
    return true;
  }

  async teardownAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.teardownSession(id)));
  }

  async eval(input: PythonPtcEvalInput, ctx: ToolExecutionContext): Promise<PythonPtcEvalResult> {
    const extraSecrets = ctx.secretValuesProvider?.();
    assertNoUnconsumedSecretRefs({ code: input.code, bindings: input.bindings }, 'python_ptc input');
    if (Buffer.byteLength(input.code, 'utf8') > MAX_PTC_CODE_BYTES) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: `Python PTC code exceeds maximum size (${MAX_PTC_CODE_BYTES} bytes).`,
        toolCalls: 0,
        backend: this.remoteSandbox ? 'remote-sandbox' : 'local-contained',
      };
    }
    if (ctx.signal.aborted) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: 'Python PTC execution aborted.',
        toolCalls: 0,
        backend: this.remoteSandbox ? 'remote-sandbox' : 'local-contained',
        aborted: true,
      };
    }

    await this.evictIdleSessions();
    const session = await this.getOrCreateSession(ctx, input);
    if (!session.ok) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: redactLocalText(session.error, extraSecrets),
        toolCalls: 0,
        backend: this.remoteSandbox ? 'remote-sandbox' : 'local-contained',
      };
    }

    const kernel = session.session;
    this.touchSession(kernel);

    // Serialize evaluations per session so persistent Python state never races
    let releaseQueue!: () => void;
    const prev = kernel.tail;
    kernel.tail = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await prev;
    try {
      if (!kernel.alive) {
        return {
          ok: false,
          stdout: '',
          stderr: '',
          error: `Python PTC kernel for session "${ctx.sessionId}" is no longer running.`,
          toolCalls: 0,
          backend: kernel.kind,
        };
      }
      if (kernel.kind === 'remote-sandbox') {
        return await this.evalInRemoteSandbox(kernel, input, ctx);
      }
      return await this.evalInLocalKernel(kernel, input, ctx);
    } finally {
      this.touchSession(kernel);
      releaseQueue();
    }
  }

  private touchSession(session: KernelSession): void {
    session.lastUsedAt = this.clock();
    if (this.sessions.get(session.sessionId) === session) {
      // Refresh LRU insertion order
      this.sessions.delete(session.sessionId);
      this.sessions.set(session.sessionId, session);
    }
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
    }
    session.idleTimer = setTimeout(() => {
      void this.teardownSession(session.sessionId);
    }, this.idleTimeoutMs);
    unrefTimer(session.idleTimer);
  }

  private async evictLruIfFull(excludingSessionId: string): Promise<void> {
    while (this.sessions.size >= this.maxSessions) {
      let oldestId: string | undefined;
      for (const sid of this.sessions.keys()) {
        if (sid !== excludingSessionId) {
          oldestId = sid;
          break;
        }
      }
      if (!oldestId) break;
      await this.teardownSession(oldestId);
    }
  }

  private isOsContainmentRequired(): boolean {
    const req = this.options.requireOsContainment;
    return typeof req === 'function' ? req() : req === true;
  }

  private withLiveContainment(ctx: ToolExecutionContext): ToolExecutionContext {
    return this.isOsContainmentRequired() && !ctx.requireOsContainment
      ? { ...ctx, requireOsContainment: true }
      : ctx;
  }

  private async getOrCreateSession(
    ctx: ToolExecutionContext,
    input: PythonPtcEvalInput,
  ): Promise<{ readonly ok: true; readonly session: KernelSession } | { readonly ok: false; readonly error: string }> {
    const wsRoots = resolveWorkspaceRoots(ctx);
    const safeWorkspace = assertSafeWorkspaceDir(ctx.workspaceRoot, 'workspace root');
    const containment = resolveToolContainment(this.withLiveContainment(ctx), {
      requireSandbox: input.requireSandbox,
      isolateNetwork: input.isolateNetwork,
    });
    if (!this.remoteSandbox && containment.blockedError) {
      await this.teardownSession(ctx.sessionId);
      return { ok: false, error: containment.blockedError };
    }

    const binds = resolveContainedWorkspaceBinds(ctx, safeWorkspace, wsRoots);
    const desiredPosture: PythonPtcSecurityPosture = {
      backend: this.remoteSandbox ? 'remote-sandbox' : 'local-contained',
      requireBoundary: containment.requireBoundary,
      isolateNetwork: containment.isolateNetwork,
      workspaceRoot: safeWorkspace,
      extraRwBindsKey: JSON.stringify([...binds.extraRwBinds].sort()),
      extraRoBindsKey: JSON.stringify([...binds.extraRoBinds].sort()),
      primaryReadOnly: binds.readOnlyCwd,
    };

    const existing = this.sessions.get(ctx.sessionId);
    if (existing && existing.alive && !shouldRespawnForPosture(existing.posture, desiredPosture)) {
      return { ok: true, session: existing };
    }
    if (existing) {
      await this.teardownSession(ctx.sessionId);
    }

    await this.evictLruIfFull(ctx.sessionId);

    if (this.remoteSandbox) {
      const remoteHandle = await this.remoteSandbox.createSession({
        sessionId: ctx.sessionId,
        cwd: safeWorkspace,
        ...(binds.extraRwBinds.length > 0 ? { extraRwBinds: binds.extraRwBinds } : {}),
        ...(binds.extraRoBinds.length > 0 ? { extraRoBinds: binds.extraRoBinds } : {}),
        ...(binds.readOnlyCwd ? { readOnlyCwd: true } : {}),
        isolateNetwork: containment.isolateNetwork,
        signal: ctx.signal,
      });
      const now = this.clock();
      const session: RemoteKernelSession = {
        kind: 'remote-sandbox',
        sessionId: ctx.sessionId,
        workspaceRoot: safeWorkspace,
        posture: desiredPosture,
        remoteHandle,
        stateFilePath: `/tmp/gv-ptc-state-${randomUUID().slice(0, 8)}.json`,
        createdAt: now,
        lastUsedAt: now,
        evalCount: 0,
        toolCallCount: 0,
        alive: true,
        tail: Promise.resolve(),
      };
      this.sessions.set(ctx.sessionId, session);
      this.touchSession(session);
      return { ok: true, session };
    }

    const evalFramePrefix = `${PTC_FRAME_PREFIX}E:${randomBytes(16).toString('hex')}:`;
    const toolFramePrefix = `${PTC_FRAME_PREFIX}T:${randomBytes(16).toString('hex')}:`;

    let handle: ContainedProcessHandle;
    try {
      handle = this.spawnProcess([this.pythonBin, '-I', '-u', '-c', PYTHON_PTC_KERNEL_BOOTSTRAP], {
        cwd: safeWorkspace,
        ...(binds.extraRwBinds.length > 0 ? { extraRwBinds: binds.extraRwBinds } : {}),
        ...(binds.extraRoBinds.length > 0 ? { extraRoBinds: binds.extraRoBinds } : {}),
        ...(binds.readOnlyCwd ? { readOnlyCwd: true } : {}),
        sandboxPolicy: 'contain',
        boundary: containment.requireBoundary ? 'required' : 'host-allowed',
        isolateNetwork: containment.isolateNetwork,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (err) {
      if (err instanceof ContainmentUnavailableError) {
        return { ok: false, error: err.message };
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    try {
      handle.stdin?.write(`${JSON.stringify({ evalPrefix: evalFramePrefix, toolPrefix: toolFramePrefix })}\n`);
    } catch (err) {
      await stopChildGracefully(handle, { graceMs: 100, forcedExitMs: 1_000 });
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const now = this.clock();
    const session: LocalKernelSession = {
      kind: 'local-contained',
      sessionId: ctx.sessionId,
      workspaceRoot: safeWorkspace,
      posture: desiredPosture,
      evalFramePrefix,
      toolFramePrefix,
      handle,
      createdAt: now,
      lastUsedAt: now,
      evalCount: 0,
      toolCallCount: 0,
      alive: true,
      nextReqId: 1,
      queue: Promise.resolve(),
      tail: Promise.resolve(),
      readyPromise,
      resolveReady,
      rejectReady,
      stderrTail: '',
    };

    this.sessions.set(ctx.sessionId, session);
    this.touchSession(session);
    this.attachLocalStreams(session);
    return { ok: true, session };
  }

  private attachLocalStreams(session: LocalKernelSession): void {
    const stdout = session.handle.stdout;
    const stderr = session.handle.stderr;

    if (stderr) {
      void (async () => {
        const reader = stderr.getReader();
        const dec = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            session.stderrTail = (session.stderrTail + dec.decode(value, { stream: true })).slice(-8_192);
          }
        } catch {
          // Stream closed
        } finally {
          reader.releaseLock();
        }
      })();
    }

    if (stdout) {
      void (async () => {
        const reader = stdout.getReader();
        const dec = new TextDecoder();
        let buffer = '';
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            buffer += dec.decode(value, { stream: true });
            if (Buffer.byteLength(buffer, 'utf8') > MAX_PTC_FRAME_LINE_BYTES) {
              buffer = '';
              await this.teardownSession(session.sessionId);
              break;
            }
            let nlIdx = buffer.indexOf('\n');
            while (nlIdx >= 0) {
              const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
              buffer = buffer.slice(nlIdx + 1);
              if (line.startsWith(session.evalFramePrefix)) {
                this.handleLocalFrame(session, 'eval', line.slice(session.evalFramePrefix.length));
              } else if (line.startsWith(session.toolFramePrefix)) {
                this.handleLocalFrame(session, 'tool', line.slice(session.toolFramePrefix.length));
              }
              nlIdx = buffer.indexOf('\n');
            }
          }
        } catch {
          // Stream terminated
        } finally {
          reader.releaseLock();
        }
      })();
    }

    void session.handle.exited.finally(() => {
      session.alive = false;
      if (this.sessions.get(session.sessionId) === session) {
        this.sessions.delete(session.sessionId);
      }
      if (session.idleTimer !== undefined) {
        clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
      }
      const errDetail = session.stderrTail.trim();
      const exitErr = new Error(
        `Python PTC kernel exited unexpectedly${errDetail ? `: ${redactLocalText(errDetail)}` : ''}`,
      );
      session.rejectReady(exitErr);
      if (session.activeEval) {
        const active = session.activeEval;
        session.activeEval = undefined;
        active.cleanup();
        active.reject(exitErr);
      }
    });
  }

  private handleLocalFrame(
    session: LocalKernelSession,
    channel: 'eval' | 'tool',
    rawJson: string,
  ): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;

    if (channel === 'eval' && msg['method'] === 'ready') {
      session.resolveReady();
      return;
    }

    if (channel === 'tool' && msg['method'] === 'tool.call') {
      const callId = msg['id'];
      const params = msg['params'];
      if ((typeof callId !== 'number' && typeof callId !== 'string') || !params || typeof params !== 'object' || Array.isArray(params)) {
        return;
      }
      const active = session.activeEval;
      if (!active) {
        this.writeLocalFrame(session, {
          jsonrpc: '2.0',
          id: callId,
          error: { code: -32000, message: 'No active evaluation context for tool.call' },
        });
        return;
      }
      if (active.inFlightToolCalls >= DEFAULT_PTC_MAX_CONCURRENT_TOOL_CALLS) {
        this.writeLocalFrame(session, {
          jsonrpc: '2.0',
          id: callId,
          error: { code: -32003, message: `Python PTC concurrent tool call limit (${DEFAULT_PTC_MAX_CONCURRENT_TOOL_CALLS}) exceeded` },
        });
        return;
      }
      if (active.hostToolCalls >= this.maxToolCallsPerEval) {
        this.writeLocalFrame(session, {
          jsonrpc: '2.0',
          id: callId,
          error: { code: -32003, message: `Python PTC tool call limit (${this.maxToolCallsPerEval}) exceeded` },
        });
        return;
      }
      const preContainment = resolveToolContainment(this.withLiveContainment(active.ctx));
      if (
        preContainment.blockedError
        || (preContainment.isolateNetwork && !session.posture.isolateNetwork)
        || (preContainment.requireBoundary && !session.posture.requireBoundary)
      ) {
        void this.teardownSession(
          session.sessionId,
          preContainment.blockedError
            ?? 'Session security posture tightened while Python PTC kernel lacked required containment/network isolation; kernel torn down fail-closed.',
        );
        return;
      }
      const name = typeof (params as Record<string, unknown>)['name'] === 'string'
        ? ((params as Record<string, unknown>)['name'] as string)
        : '';
      const rawArgs = (params as Record<string, unknown>)['args'];
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
      active.hostToolCalls += 1;
      active.inFlightToolCalls += 1;
      session.toolCallCount += 1;
      void this.handleToolCallback(name, args, active.ctx).then(
        (res) => {
          active.inFlightToolCalls = Math.max(0, active.inFlightToolCalls - 1);
          if (!session.alive) return;
          const postContainment = resolveToolContainment(this.withLiveContainment(active.ctx));
          if (
            postContainment.blockedError
            || (postContainment.isolateNetwork && !session.posture.isolateNetwork)
            || (postContainment.requireBoundary && !session.posture.requireBoundary)
          ) {
            void this.teardownSession(
              session.sessionId,
              postContainment.blockedError
                ?? 'Session became exposed during tool call while Python PTC kernel lacked network isolation; kernel torn down fail-closed.',
            );
            return;
          }
          if (res.ok) {
            this.writeLocalFrame(session, { jsonrpc: '2.0', id: callId, result: res.output });
          } else {
            this.writeLocalFrame(session, {
              jsonrpc: '2.0',
              id: callId,
              error: { code: -32001, message: res.error },
            });
          }
        },
        (err: unknown) => {
          active.inFlightToolCalls = Math.max(0, active.inFlightToolCalls - 1);
          if (!session.alive) return;
          const postContainment = resolveToolContainment(this.withLiveContainment(active.ctx));
          if (
            postContainment.blockedError
            || (postContainment.isolateNetwork && !session.posture.isolateNetwork)
            || (postContainment.requireBoundary && !session.posture.requireBoundary)
          ) {
            void this.teardownSession(
              session.sessionId,
              postContainment.blockedError
                ?? 'Session became exposed during tool call while Python PTC kernel lacked network isolation; kernel torn down fail-closed.',
            );
            return;
          }
          const extraSecrets = active.ctx.secretValuesProvider?.();
          const msgText = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
          this.writeLocalFrame(session, {
            jsonrpc: '2.0',
            id: callId,
            error: { code: -32002, message: msgText },
          });
        },
      );
      return;
    }

    if (channel !== 'eval') return;

    // Response to `eval` request (authenticated by evalFramePrefix)
    const active = session.activeEval;
    if (active && msg['id'] === active.id) {
      session.activeEval = undefined;
      active.cleanup();
      const extraSecrets = active.ctx.secretValuesProvider?.();
      const rawRes = msg['result'];
      if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) {
        active.resolve({
          ok: false,
          stdout: '',
          stderr: '',
          error: 'Malformed eval response from Python PTC kernel.',
          toolCalls: active.hostToolCalls,
          backend: 'local-contained',
        });
        return;
      }
      const rec = rawRes as Record<string, unknown>;
      const rawStdout = typeof rec['stdout'] === 'string' ? rec['stdout'] : '';
      const rawStderr = typeof rec['stderr'] === 'string' ? rec['stderr'] : '';
      const safeStdout = capTextBytes(redactLocalText(rawStdout, extraSecrets), this.maxOutputBytes).text;
      const safeStderr = capTextBytes(redactLocalText(rawStderr, extraSecrets), this.maxOutputBytes).text;
      const toolCalls = active.hostToolCalls;
      const ok = rec['ok'] === true;
      const safeError = typeof rec['error'] === 'string' ? redactLocalText(rec['error'], extraSecrets) : undefined;
      const safeResult = Object.hasOwn(rec, 'result')
        ? redactUnknownForKernel(rec['result'], extraSecrets)
        : undefined;
      session.evalCount += 1;
      active.resolve({
        ok,
        stdout: safeStdout,
        stderr: safeStderr,
        ...(safeResult !== undefined ? { result: safeResult } : {}),
        ...(safeError !== undefined ? { error: safeError } : {}),
        toolCalls,
        backend: 'local-contained',
      });
    }
  }

  private writeLocalFrame(session: LocalKernelSession, frame: Record<string, unknown>): void {
    try {
      session.handle.stdin?.write(`${PTC_FRAME_PREFIX}${JSON.stringify(frame)}\n`);
    } catch {
      // Process may have exited
    }
  }

  private async evalInLocalKernel(
    session: LocalKernelSession,
    input: PythonPtcEvalInput,
    ctx: ToolExecutionContext,
  ): Promise<PythonPtcEvalResult> {
    const timeoutMs = Math.max(100, Math.floor(input.timeoutMs ?? this.defaultEvalTimeoutMs));
    const extraSecrets = ctx.secretValuesProvider?.();

    // Wait for kernel startup banner (bounded by timeoutMs)
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.readyPromise,
        new Promise<never>((_resolve, reject) => {
          readyTimer = setTimeout(() => {
            reject(new Error(`Python PTC kernel failed to start within ${timeoutMs}ms`));
          }, timeoutMs);
          unrefTimer(readyTimer);
        }),
      ]);
    } catch (err) {
      await this.teardownSession(session.sessionId);
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets),
        toolCalls: 0,
        backend: 'local-contained',
      };
    } finally {
      if (readyTimer !== undefined) clearTimeout(readyTimer);
    }

    const reqId = session.nextReqId;
    session.nextReqId += 1;

    return new Promise<PythonPtcEvalResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        ctx.signal.removeEventListener('abort', onAbort);
      };

      const finish = (res: PythonPtcEvalResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (session.activeEval?.id === reqId) {
          session.activeEval = undefined;
        }
        resolve(res);
      };

      const onAbort = (): void => {
        void this.teardownSession(session.sessionId);
        finish({
          ok: false,
          stdout: '',
          stderr: '',
          error: 'Python PTC execution aborted.',
          toolCalls: 0,
          backend: 'local-contained',
          aborted: true,
        });
      };

      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        void this.teardownSession(session.sessionId);
        finish({
          ok: false,
          stdout: '',
          stderr: '',
          error: `Python PTC evaluation timed out after ${timeoutMs}ms`,
          toolCalls: 0,
          backend: 'local-contained',
          timedOut: true,
        });
      }, timeoutMs);
      unrefTimer(timer);

      session.activeEval = {
        id: reqId,
        ctx,
        hostToolCalls: 0,
        inFlightToolCalls: 0,
        resolve: (res) => finish(res),
        reject: (err) => finish({
          ok: false,
          stdout: '',
          stderr: '',
          error: redactLocalText(err.message, extraSecrets),
          toolCalls: session.activeEval?.hostToolCalls ?? 0,
          backend: 'local-contained',
        }),
        cleanup,
      };

      this.writeLocalFrame(session, {
        jsonrpc: '2.0',
        id: reqId,
        method: 'eval',
        params: {
          code: input.code,
          ...(input.bindings !== undefined ? { bindings: input.bindings } : {}),
          maxToolCalls: this.maxToolCallsPerEval,
        },
      });
    });
  }

  private async evalInRemoteSandbox(
    session: RemoteKernelSession,
    input: PythonPtcEvalInput,
    ctx: ToolExecutionContext,
  ): Promise<PythonPtcEvalResult> {
    if (!this.remoteSandbox) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: 'RemoteSandboxProvider is not configured.',
        toolCalls: 0,
        backend: 'remote-sandbox',
      };
    }
    const extraSecrets = ctx.secretValuesProvider?.();
    const timeoutMs = Math.max(100, Math.floor(input.timeoutMs ?? this.defaultEvalTimeoutMs));
    const resultMarker = `__GV_PTC_REMOTE_${randomBytes(16).toString('hex')}__:`;
    const remoteScript = [
      'import ast, contextlib, io, json, math, os, sys, traceback',
      `state_path = ${JSON.stringify(session.stateFilePath)}`,
      `result_marker = ${JSON.stringify(resultMarker)}`,
      'def _to_jsonable(val, depth=0):',
      '  if depth > 16: return repr(val)',
      '  if isinstance(val, float):',
      '    f = float(val)',
      '    return f if math.isfinite(f) else repr(f)',
      '  if val is None or isinstance(val, (bool, int, str)): return val',
      '  if isinstance(val, (list, tuple)): return [_to_jsonable(x, depth + 1) for x in val]',
      '  if isinstance(val, dict): return {str(k): _to_jsonable(v, depth + 1) for k, v in val.items()}',
      '  return repr(val)',
      'def _remote_call_tool(*_args, **_kwargs):',
      '  raise RuntimeError("call_tool is not supported in remoteSandbox mode")',
      'class _RemoteToolsProxy:',
      '  def __getattr__(self, name):',
      '    if name.startswith("__"): raise AttributeError(name)',
      '    return _remote_call_tool',
      'ns = {"__builtins__": __builtins__, "call_tool": _remote_call_tool, "tools": _RemoteToolsProxy()}',
      'if os.path.exists(state_path):',
      '  try:',
      '    with open(state_path, "r", encoding="utf-8") as _sf:',
      '      loaded = json.load(_sf)',
      '    if isinstance(loaded, dict):',
      '      for k, v in loaded.items():',
      '        if isinstance(k, str) and not (k.startswith("__") and k.endswith("__")) and k not in ("call_tool", "tools"):',
      '          ns[k] = v',
      '  except Exception:',
      '    pass',
      `bindings = json.loads(${JSON.stringify(JSON.stringify(input.bindings ?? {}))})`,
      'for k, v in bindings.items():',
      '  if isinstance(k, str) and not (k.startswith("__") and k.endswith("__")) and k not in ("call_tool", "tools"): ns[k] = v',
      'stdout_buf = io.StringIO()',
      'stderr_buf = io.StringIO()',
      'ok = True',
      'error_text = None',
      'result_val = None',
      'with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):',
      '  try:',
      `    tree = ast.parse(${JSON.stringify(input.code)}, filename="<python-ptc-remote>", mode="exec")`,
      '    if tree.body and isinstance(tree.body[-1], ast.Expr):',
      '      last_expr = tree.body.pop()',
      '      if tree.body:',
      '        exec(compile(tree, "<python-ptc-remote>", "exec"), ns, ns)',
      '      expr_mod = ast.Expression(body=last_expr.value)',
      '      ast.fix_missing_locations(expr_mod)',
      '      result_val = eval(compile(expr_mod, "<python-ptc-remote>", "eval"), ns, ns)',
      '    else:',
      '      exec(compile(tree, "<python-ptc-remote>", "exec"), ns, ns)',
      '  except Exception as exc:',
      '    ok = False',
      '    error_text = "".join(traceback.format_exception_only(type(exc), exc)).strip() or str(exc)',
      'persisted = {}',
      'for _pk, _pv in ns.items():',
      '  if not isinstance(_pk, str) or _pk.startswith("__") or _pk in ("call_tool", "tools"):',
      '    continue',
      '  if not isinstance(_pv, (type(None), bool, int, float, str, list, dict)):',
      '    continue',
      '  try:',
      '    json.dumps(_pv, allow_nan=False)',
      '  except Exception:',
      '    continue',
      '  persisted[_pk] = _pv',
      'tmp_path = state_path + ".tmp." + str(os.getpid())',
      'try:',
      '  with open(tmp_path, "w", encoding="utf-8") as _tf:',
      '    json.dump(persisted, _tf, allow_nan=False)',
      '  os.replace(tmp_path, state_path)',
      'except Exception:',
      '  pass',
      'finally:',
      '  try:',
      '    if os.path.exists(tmp_path):',
      '      os.unlink(tmp_path)',
      '  except Exception:',
      '    pass',
      'payload = {"ok": ok, "stdout": stdout_buf.getvalue(), "stderr": stderr_buf.getvalue()}',
      'if ok and result_val is not None: payload["result"] = _to_jsonable(result_val)',
      'if not ok: payload["error"] = error_text or "Remote Python execution failed"',
      'sys.stdout.write(result_marker + json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\\n")',
      'sys.stdout.flush()',
    ].join('\n');

    const res = await this.remoteSandbox.exec(
      session.remoteHandle.id,
      [this.pythonBin, '-I', '-c', remoteScript],
      {
        cwd: session.workspaceRoot,
        timeoutMs,
        maxOutputBytes: this.maxOutputBytes,
        signal: ctx.signal,
      },
    );
    session.evalCount += 1;
    const rawStderr = capTextBytes(redactLocalText(res.stderr, extraSecrets), this.maxOutputBytes).text;
    if (res.timedOut || res.aborted) {
      return {
        ok: false,
        stdout: capTextBytes(redactLocalText(res.stdout, extraSecrets), this.maxOutputBytes).text,
        stderr: rawStderr,
        error: res.timedOut ? `Remote Python PTC timed out after ${timeoutMs}ms` : 'Remote Python PTC aborted.',
        toolCalls: 0,
        backend: 'remote-sandbox',
        ...(res.timedOut ? { timedOut: true } : {}),
        ...(res.aborted ? { aborted: true } : {}),
      };
    }

    const lines = res.stdout.split('\n');
    let parsedPayload: Record<string, unknown> | undefined;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.replace(/\r$/, '');
      if (line.startsWith(resultMarker)) {
        try {
          const obj: unknown = JSON.parse(line.slice(resultMarker.length));
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsedPayload = obj as Record<string, unknown>;
            break;
          }
        } catch {
          // fall through
        }
      }
    }

    if (parsedPayload) {
      const safeStdout = capTextBytes(
        redactLocalText(typeof parsedPayload['stdout'] === 'string' ? parsedPayload['stdout'] : '', extraSecrets),
        this.maxOutputBytes,
      ).text;
      const mergedStderr = [
        typeof parsedPayload['stderr'] === 'string' ? parsedPayload['stderr'] : '',
        rawStderr,
      ].filter(Boolean).join('\n');
      const safeStderr = capTextBytes(redactLocalText(mergedStderr, extraSecrets), this.maxOutputBytes).text;
      const ok = res.exitCode === 0 && parsedPayload['ok'] === true;
      const safeError = typeof parsedPayload['error'] === 'string'
        ? redactLocalText(parsedPayload['error'], extraSecrets)
        : (!ok ? (safeStderr || `Exited with code ${res.exitCode}`) : undefined);
      const safeResult = Object.hasOwn(parsedPayload, 'result')
        ? redactUnknownForKernel(parsedPayload['result'], extraSecrets)
        : undefined;
      return {
        ok,
        stdout: safeStdout,
        stderr: safeStderr,
        ...(safeResult !== undefined ? { result: safeResult } : {}),
        ...(safeError !== undefined ? { error: safeError } : {}),
        toolCalls: 0,
        backend: 'remote-sandbox',
      };
    }

    const filteredFallbackStdout = lines
      .filter((line) => !line.replace(/\r$/, '').startsWith(resultMarker))
      .join('\n');
    const safeStdout = capTextBytes(redactLocalText(filteredFallbackStdout, extraSecrets), this.maxOutputBytes).text;
    const ok = res.exitCode === 0;
    return {
      ok,
      stdout: safeStdout,
      stderr: rawStderr,
      ...(ok ? {} : { error: rawStderr || `Exited with code ${res.exitCode}` }),
      toolCalls: 0,
      backend: 'remote-sandbox',
    };
  }

  /**
   * Route every Python -> host tool call through `PolicyGate` + `ExposureTracker` +
   * `UntrustedContentLedger` + `redactLocalText`.
   */
  private async handleToolCallback(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<{ readonly ok: true; readonly output: string } | { readonly ok: false; readonly error: string }> {
    const extraSecrets = ctx.secretValuesProvider?.();
    if (!name || FORBIDDEN_RECURSIVE_TOOLS.has(name)) {
      return { ok: false, error: `Refused recursive or invalid tool call "${name}" from Python PTC kernel.` };
    }
    const tool = this.options.registry.get(name);
    if (!tool) {
      return { ok: false, error: `Unknown tool "${name}".` };
    }
    const parsed = tool.inputSchema.safeParse(args);
    if (!parsed.success) {
      return {
        ok: false,
        error: redactLocalText(`Invalid arguments for "${name}": ${parsed.error.message}`, extraSecrets),
      };
    }

    const wsRoots = resolveWorkspaceRoots(ctx);
    const preCtx = this.withLiveContainment(ctx);
    const containment = resolveToolContainment(preCtx);
    const activity = tool.describeActivity(parsed.data, {
      sessionId: ctx.sessionId,
      workspaceRoot: ctx.workspaceRoot,
    });
    const mode: PermissionMode =
      typeof this.options.permissionMode === 'function'
        ? this.options.permissionMode(ctx.sessionId)
        : (this.options.permissionMode ?? 'ask');

    const policyRequest: PolicyRequest = {
      sessionId: ctx.sessionId,
      workspaceRoot: ctx.workspaceRoot,
      ...(wsRoots.additionalRoots.length > 0 ? { additionalWorkspaceRoots: wsRoots.additionalRoots } : {}),
      toolName: tool.name,
      riskClass: tool.riskClass,
      summary: activity.label,
      ...(activity.command !== undefined ? { command: activity.command } : {}),
      ...(activity.targetPaths !== undefined ? { targetPaths: activity.targetPaths } : {}),
      rawInput: args,
      sandboxed: containment.hasOsContainment,
      mode,
      signal: ctx.signal,
    };

    let policyIsolateNetwork: boolean | undefined;
    let effectiveInput: unknown = parsed.data;
    const evaluator: PythonPtcPolicyEvaluator | undefined =
      this.options.policyCheck
      ?? (this.options.policyGate ? (req) => this.options.policyGate!.evaluate(req) : undefined);

    if (evaluator) {
      const decision = await evaluator(policyRequest);
      if (decision.action === 'deny') {
        return {
          ok: false,
          error: redactLocalText(`Policy denied tool "${name}": ${decision.reason}`, extraSecrets),
        };
      }
      if (decision.action === 'ask') {
        const approved = this.options.onPolicyAsk
          ? await this.options.onPolicyAsk(policyRequest, decision)
          : false;
        if (!approved) {
          return {
            ok: false,
            error: redactLocalText(`Policy blocked tool "${name}" (approval required): ${decision.reason}`, extraSecrets),
          };
        }
      }
      if (decision.isolateNetwork !== undefined) {
        policyIsolateNetwork = decision.isolateNetwork;
      }
      if (decision.updatedInput !== undefined) {
        const reParsed = tool.inputSchema.safeParse(decision.updatedInput);
        if (!reParsed.success) {
          return {
            ok: false,
            error: redactLocalText(`Invalid rewritten arguments for "${name}": ${reParsed.error.message}`, extraSecrets),
          };
        }
        effectiveInput = reParsed.data;
      }
    }

    const postCtx = this.withLiveContainment(ctx);
    const effectiveIsolateNetwork: boolean | undefined =
      postCtx.isolateNetwork === true || policyIsolateNetwork === true
        ? true
        : (policyIsolateNetwork ?? postCtx.isolateNetwork);
    const subCtx: ToolExecutionContext = {
      ...postCtx,
      ...(effectiveIsolateNetwork !== undefined ? { isolateNetwork: effectiveIsolateNetwork } : {}),
    };

    const res = await tool.execute(effectiveInput, subCtx);
    const safeSecrets = subCtx.secretValuesProvider?.();
    if (!res.ok) {
      return {
        ok: false,
        error: redactLocalText(res.error || res.output || `Tool "${name}" failed`, safeSecrets),
      };
    }
    return {
      ok: true,
      output: redactLocalText(res.output, safeSecrets),
    };
  }
}

// ---------------------------------------------------------------------------
// Core `python_ptc` Tool Wrapper
// ---------------------------------------------------------------------------

export function createPythonPtcTool(
  manager: PythonPtcKernelManager,
): CoreToolDefinition<{
  code: string;
  bindings?: Record<string, unknown> | undefined;
  timeout_ms?: number | undefined;
  requireSandbox?: boolean | undefined;
  isolateNetwork?: boolean | undefined;
}> {
  return {
    name: 'python_ptc',
    riskClass: 'exec',
    description:
      'Execute Python 3 code in a persistent per-session contained kernel with policy-gated host tool callbacks (`call_tool(name, args)` / `tools.<name>(...)`).',
    inputSchema: z.object({
      code: z.string().min(1).describe('Python 3 source code to run in the persistent session kernel'),
      bindings: z.record(z.unknown()).optional().describe('Optional JSON bindings injected into the kernel namespace'),
      timeout_ms: z.number().int().positive().max(300_000).optional().describe('Evaluation timeout in ms'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
    }),
    describeActivity(input) {
      const firstLine = redactLocalText(input.code.trim().split('\n', 1)[0] ?? 'script').slice(0, 60);
      return { label: `Python PTC: ${firstLine}` };
    },
    async execute(input, ctx) {
      const res = await manager.eval(
        {
          code: input.code,
          bindings: input.bindings,
          timeoutMs: input.timeout_ms,
          requireSandbox: input.requireSandbox,
          isolateNetwork: input.isolateNetwork,
        },
        ctx,
      );
      const sections: string[] = [];
      if (res.stdout) sections.push(res.stdout.trimEnd());
      if (res.result !== undefined) {
        sections.push(typeof res.result === 'string' ? res.result : JSON.stringify(res.result, null, 2));
      }
      if (res.stderr) sections.push(`[stderr]\n${res.stderr.trimEnd()}`);
      const output = sections.join('\n') || '(no output)';
      return {
        ok: res.ok,
        output,
        ...(res.error !== undefined ? { error: res.error } : {}),
        summary: res.ok
          ? `python_ptc ok (${res.toolCalls} tool call${res.toolCalls === 1 ? '' : 's'})`
          : `python_ptc error`,
      };
    },
  };
}
