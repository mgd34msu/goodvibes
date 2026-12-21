import type { PolicyRequest } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import {
  resolveToolContainment,
  type CoreToolDefinition,
  type ToolExecutionContext,
} from '../index.ts';
import { resolveContainedWorkspaceBinds, resolveWorkspaceRoots } from '../multi-workspace.ts';

export interface PythonPtcSecurityPosture {
  readonly backend: 'local-contained' | 'remote-sandbox';
  readonly requireBoundary: boolean;
  readonly isolateNetwork: boolean;
  readonly workspaceRoot: string;
  readonly extraRwBindsKey: string;
  readonly extraRoBindsKey: string;
  readonly primaryReadOnly: boolean;
}

export function shouldRespawnForPosture(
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

export function capTextBytes(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  return {
    text: `${buf.subarray(0, maxBytes).toString('utf8')}\n[Output truncated at ${maxBytes} bytes]`,
    truncated: true,
  };
}

export function redactUnknownForKernel(value: unknown, secretValues?: readonly string[], depth = 0): unknown {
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

export function resolveDesiredPythonPtcPosture(
  liveCtx: ToolExecutionContext,
  input: {
    readonly requireSandbox?: boolean | undefined;
    readonly isolateNetwork?: boolean | undefined;
  },
  isRemoteSandbox: boolean,
): {
  readonly safeWorkspace: string;
  readonly containment: ReturnType<typeof resolveToolContainment>;
  readonly binds: ReturnType<typeof resolveContainedWorkspaceBinds>;
  readonly desiredPosture: PythonPtcSecurityPosture;
} {
  const wsRoots = resolveWorkspaceRoots(liveCtx);
  const safeWorkspace = assertSafeWorkspaceDir(liveCtx.workspaceRoot, 'workspace root');
  const containment = resolveToolContainment(liveCtx, {
    requireSandbox: input.requireSandbox,
    isolateNetwork: input.isolateNetwork,
  });
  const binds = resolveContainedWorkspaceBinds(liveCtx, safeWorkspace, wsRoots);
  const desiredPosture: PythonPtcSecurityPosture = {
    backend: isRemoteSandbox ? 'remote-sandbox' : 'local-contained',
    requireBoundary: containment.requireBoundary,
    isolateNetwork: containment.isolateNetwork,
    workspaceRoot: safeWorkspace,
    extraRwBindsKey: JSON.stringify([...binds.extraRwBinds].sort()),
    extraRoBindsKey: JSON.stringify([...binds.extraRoBinds].sort()),
    primaryReadOnly: binds.readOnlyCwd,
  };
  return { safeWorkspace, containment, binds, desiredPosture };
}

export function applyPythonPtcUpdatedInput(
  tool: CoreToolDefinition,
  policyRequest: PolicyRequest,
  updatedInput: Readonly<Record<string, unknown>>,
  ctx: ToolExecutionContext,
  extraSecrets?: readonly string[],
):
  | { readonly ok: true; readonly effectiveInput: unknown; readonly askRequest: PolicyRequest }
  | { readonly ok: false; readonly error: string } {
  if (!updatedInput || typeof updatedInput !== 'object' || Array.isArray(updatedInput)) {
    return {
      ok: false,
      error: redactLocalText(`Invalid rewritten arguments for "${tool.name}": expected plain object`, extraSecrets),
    };
  }
  const reParsed = tool.inputSchema.safeParse(updatedInput);
  if (!reParsed.success) {
    return {
      ok: false,
      error: redactLocalText(`Invalid rewritten arguments for "${tool.name}": ${reParsed.error.message}`, extraSecrets),
    };
  }
  const updatedActivity = tool.describeActivity(reParsed.data, {
    sessionId: ctx.sessionId,
    workspaceRoot: ctx.workspaceRoot,
  });
  const askRequest: PolicyRequest = {
    sessionId: policyRequest.sessionId,
    workspaceRoot: policyRequest.workspaceRoot,
    ...(policyRequest.additionalWorkspaceRoots !== undefined
      ? { additionalWorkspaceRoots: policyRequest.additionalWorkspaceRoots }
      : {}),
    toolName: policyRequest.toolName,
    riskClass: policyRequest.riskClass,
    summary: updatedActivity.label,
    ...(updatedActivity.command !== undefined ? { command: updatedActivity.command } : {}),
    ...(updatedActivity.targetPaths !== undefined ? { targetPaths: updatedActivity.targetPaths } : {}),
    rawInput: updatedInput,
    sandboxed: policyRequest.sandboxed,
    mode: policyRequest.mode,
    ...(policyRequest.signal !== undefined ? { signal: policyRequest.signal } : {}),
  };
  return {
    ok: true,
    effectiveInput: reParsed.data,
    askRequest,
  };
}

export function buildRemotePythonPtcScript(params: {
  readonly stateFilePath: string;
  readonly resultMarker: string;
  readonly code: string;
  readonly bindings?: Readonly<Record<string, unknown>> | undefined;
}): string {
  return [
    'import ast, contextlib, io, json, math, os, sys, traceback',
    `state_path = ${JSON.stringify(params.stateFilePath)}`,
    `result_marker = ${JSON.stringify(params.resultMarker)}`,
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
    `bindings = json.loads(${JSON.stringify(JSON.stringify(params.bindings ?? {}))})`,
    'for k, v in bindings.items():',
    '  if isinstance(k, str) and not (k.startswith("__") and k.endswith("__")) and k not in ("call_tool", "tools"): ns[k] = v',
    'stdout_buf = io.StringIO()',
    'stderr_buf = io.StringIO()',
    'ok = True',
    'error_text = None',
    'result_val = None',
    'with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):',
    '  try:',
    `    tree = ast.parse(${JSON.stringify(params.code)}, filename="<python-ptc-remote>", mode="exec")`,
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
}
