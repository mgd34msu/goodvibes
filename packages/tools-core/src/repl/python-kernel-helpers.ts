import type { PolicyRequest } from '@goodvibes/policy';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import {
  resolveToolContainment,
  type CoreToolDefinition,
  type ToolExecutionContext,
} from '../index.ts';
import { resolveContainedWorkspaceBinds, resolveWorkspaceRoots } from '../multi-workspace.ts';
import { parseToolInput } from '../tool-input.ts';

export interface PythonPtcSecurityPosture {
  readonly backend: 'local-contained';
  readonly requireBoundary: boolean;
  readonly isolateNetwork: boolean;
  readonly useSandbox: boolean;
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
  if (existing.useSandbox !== desired.useSandbox) return true;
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

export function resolveDesiredPythonPtcPosture(
  liveCtx: ToolExecutionContext,
  input: {
    readonly requireSandbox?: boolean | undefined;
    readonly isolateNetwork?: boolean | undefined;
  },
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
    backend: 'local-contained',
    requireBoundary: containment.requireBoundary,
    isolateNetwork: containment.isolateNetwork,
    useSandbox: containment.useSandbox,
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
):
  | { readonly ok: true; readonly effectiveInput: unknown; readonly askRequest: PolicyRequest }
  | { readonly ok: false; readonly error: string } {
  if (!updatedInput || typeof updatedInput !== 'object' || Array.isArray(updatedInput)) {
    return {
      ok: false,
      error: `Invalid rewritten arguments for "${tool.name}": expected plain object`,
    };
  }
  const reParsed = parseToolInput(tool.inputSchema, updatedInput);
  if (!reParsed.success) {
    return {
      ok: false,
      error: `Invalid rewritten arguments for "${tool.name}": ${reParsed.error.message}`,
    };
  }
  const updatedActivity = tool.describeActivity(reParsed.data, {
    sessionId: ctx.sessionId,
    workspaceRoot: ctx.workspaceRoot,
    additionalWorkspaceRoots: policyRequest.additionalWorkspaceRoots,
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
