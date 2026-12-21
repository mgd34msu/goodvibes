import type { RiskClass } from '@goodvibes/contracts';
import {
  evaluateReadOnlyWorkspaceRootDeny,
  extractHarnessApprovalTargets,
  hasHarnessWritePayload,
  redactLocalText,
  resolveEffectiveHarnessRiskClass,
} from '@goodvibes/driver-core';

export type ClaudeBaseRiskClass = 'exec' | 'read' | 'write' | 'network';
export type ClaudeApprovalKind = 'command' | 'file-change' | 'tool';

export function asPlainRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null ? (v as Record<string, unknown>) : null;
}

const MAX_STRICT_PLAIN_DEPTH = 64;
const FORBIDDEN_PLAIN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cloneStrictPlainValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string } {
  if (depth > MAX_STRICT_PLAIN_DEPTH) {
    return { ok: false, reason: 'exceeds maximum nesting depth' };
  }
  if (
    value === null
    || value === undefined
    || typeof value === 'string'
    || typeof value === 'boolean'
    || typeof value === 'number'
  ) {
    return { ok: true, value };
  }
  if (typeof value !== 'object') {
    return { ok: false, reason: `contains unsupported ${typeof value} value` };
  }
  if (seen.has(value)) {
    return { ok: false, reason: 'contains circular reference' };
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.hasOwn(value, 'toJSON')) {
        return { ok: false, reason: 'contains non-plain array' };
      }
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (desc && (desc.get || desc.set)) {
          return { ok: false, reason: 'contains accessor property' };
        }
        const elem = cloneStrictPlainValue(value[i], seen, depth + 1);
        if (!elem.ok) return elem;
        out.push(elem.value);
      }
      return { ok: true, value: out };
    }
    const rec = asPlainRecord(value);
    if (!rec) {
      return { ok: false, reason: 'contains non-plain object instance' };
    }
    const toJsonDesc = Object.getOwnPropertyDescriptor(rec, 'toJSON');
    if (toJsonDesc && (toJsonDesc.get || toJsonDesc.set || typeof toJsonDesc.value === 'function')) {
      return { ok: false, reason: 'contains custom toJSON serializer' };
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec)) {
      if (FORBIDDEN_PLAIN_KEYS.has(key)) {
        return { ok: false, reason: `contains forbidden key "${key}"` };
      }
      const desc = Object.getOwnPropertyDescriptor(rec, key);
      if (!desc || desc.get || desc.set) {
        return { ok: false, reason: `contains accessor property "${key}"` };
      }
      const child = cloneStrictPlainValue(desc.value, seen, depth + 1);
      if (!child.ok) return child;
      out[key] = child.value;
    }
    return { ok: true, value: out };
  } finally {
    seen.delete(value);
  }
}

export function isClaudeRiskEscalation(
  initialRiskClass: RiskClass,
  updatedRiskClass: RiskClass,
): boolean {
  if (updatedRiskClass === initialRiskClass) return false;
  if (updatedRiskClass === 'read') return false;
  if (initialRiskClass === 'admin') return false;
  return true;
}

export function extractTargetPathsFromToolInput(toolInput: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['file_path', 'filePath', 'path', 'target', 'old_path', 'new_path', 'notebook_path']) {
    if (typeof toolInput[key] === 'string' && toolInput[key]!.trim()) {
      out.push(toolInput[key]!.trim());
    }
  }
  return out;
}

export function classifyClaudeBaseRiskClass(toolName: string): ClaudeBaseRiskClass {
  const lowerTool = toolName.toLowerCase();
  const isMcpTool =
    lowerTool.startsWith('mcp__')
    || lowerTool.startsWith('mcp:')
    || lowerTool.startsWith('mcp/');
  const isReadOnly = /^(?:read|glob|grep|ls|find)$/.test(lowerTool);
  const isNetwork = lowerTool === 'websearch' || lowerTool === 'webfetch';
  const isBuiltinShellTool =
    !isMcpTool
    && /^(?:bash|sh|shell|exec|execute|command|terminal|run_command|execute_command|command[_-]?exec(?:ution)?|bash_tool)$/.test(lowerTool);
  return isBuiltinShellTool
    ? 'exec'
    : isNetwork
      ? 'network'
      : isReadOnly
        ? 'read'
        : 'write';
}

function resolveClaudeApprovalKind(
  riskClass: RiskClass,
  targetPaths: readonly string[],
  carriesWritePayload: boolean,
): ClaudeApprovalKind {
  return riskClass === 'exec'
    ? 'command'
    : riskClass === 'write' && (targetPaths.length > 0 || carriesWritePayload)
      ? 'file-change'
      : 'tool';
}

export interface ClaudeInitialCanUseToolEval {
  readonly baseRiskClass: ClaudeBaseRiskClass;
  readonly toolInput: Record<string, unknown>;
  readonly approvalReq: {
    readonly callId: string;
    readonly toolName: string;
    readonly riskClass: RiskClass;
    readonly kind: ClaudeApprovalKind;
    readonly summary: string;
    readonly command?: string | undefined;
    readonly targetPaths?: readonly string[] | undefined;
    readonly rawInput: Record<string, unknown>;
    readonly unverifiableReason?: string | undefined;
  };
  readonly driverHardDeny: boolean;
  readonly hardDenyReason?: string | undefined;
}

export function evaluateClaudeCanUseToolRequest(params: {
  readonly requestId: string;
  readonly toolName: string;
  readonly rawInputUnknown: unknown;
  readonly isNonOwnerSession: boolean;
  readonly isPlanMode: boolean;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly workspaceRoot: string;
}): ClaudeInitialCanUseToolEval {
  const parsedInput = asPlainRecord(params.rawInputUnknown);
  const toolInput = parsedInput ?? {};
  const baseRiskClass = classifyClaudeBaseRiskClass(params.toolName);
  const extracted = extractHarnessApprovalTargets({
    toolName: params.toolName,
    riskClass: baseRiskClass,
    rawInput: toolInput,
  });
  let unverifiableReason = extracted.unverifiableReason;
  if (params.rawInputUnknown !== undefined && !parsedInput) {
    unverifiableReason = 'Claude can_use_tool input is not a plain object';
  }
  const targetPaths = [...new Set([...extracted.targetPaths, ...extractTargetPathsFromToolInput(toolInput)])];
  const cmd = extracted.primaryCommand;
  // Never clobber 'write' or 'network' down to 'exec', and always elevate write-bearing payloads to 'write'.
  const carriesWritePayload = hasHarnessWritePayload(params.rawInputUnknown);
  const riskClass: RiskClass = resolveEffectiveHarnessRiskClass(
    baseRiskClass,
    extracted.commands.length > 0,
    carriesWritePayload,
  );
  const kind = resolveClaudeApprovalKind(riskClass, targetPaths, carriesWritePayload);
  const normalizedRawInput = extracted.normalizedRawInput ?? toolInput;
  const approvalReq = {
    callId: params.requestId,
    toolName: params.toolName,
    riskClass,
    kind,
    summary: cmd
      ? `Claude ${redactLocalText(params.toolName).slice(0, 60)}: ${redactLocalText(cmd).slice(0, 80)}`
      : `Claude ${redactLocalText(params.toolName).slice(0, 60)}${targetPaths[0] ? ` ${redactLocalText(targetPaths[0]).slice(0, 120)}` : ''}`,
    command: cmd,
    ...(targetPaths.length > 0 ? { targetPaths } : {}),
    rawInput: normalizedRawInput,
    ...(unverifiableReason ? { unverifiableReason } : {}),
  };

  const roDenyReason = evaluateReadOnlyWorkspaceRootDeny({
    readOnlyWorkspaceRoots: params.readOnlyWorkspaceRoots,
    workspaceRoot: params.workspaceRoot,
    toolName: params.toolName,
    riskClass,
    kind,
    targetPaths,
    rawInput: normalizedRawInput,
    carriesWritePayload,
  });
  const driverHardDeny =
    (params.isNonOwnerSession && (riskClass !== 'read' || Boolean(unverifiableReason)))
    || (params.isPlanMode && ((riskClass !== 'read' && riskClass !== 'exec') || Boolean(unverifiableReason)))
    || Boolean(roDenyReason);
  const hardDenyReason = driverHardDeny
    ? (unverifiableReason
      ? `Blocked unverifiable tool input: ${unverifiableReason}`
      : params.isNonOwnerSession
        ? 'Non-owner session is strictly read-only'
        : params.isPlanMode && riskClass !== 'read' && riskClass !== 'exec'
          ? 'Plan mode is strictly read-only'
          : (roDenyReason ?? 'Blocked by readOnlyWorkspaceRoots'))
    : undefined;

  return {
    baseRiskClass,
    toolInput,
    approvalReq,
    driverHardDeny,
    ...(hardDenyReason !== undefined ? { hardDenyReason } : {}),
  };
}

export function validateClaudeUpdatedToolInput(params: {
  readonly toolName: string;
  readonly baseRiskClass: ClaudeBaseRiskClass;
  readonly initialRiskClass: RiskClass;
  readonly updatedInput: unknown;
  readonly isNonOwnerSession: boolean;
  readonly isPlanMode: boolean;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly workspaceRoot: string;
}):
  | { readonly ok: true; readonly effectiveToolInput: Record<string, unknown> }
  | { readonly ok: false; readonly denyReason: string } {
  const parsedUpdated = asPlainRecord(params.updatedInput);
  if (!parsedUpdated) {
    return { ok: false, denyReason: 'Blocked invalid non-object updatedInput' };
  }
  const clonedUpdated = cloneStrictPlainValue(parsedUpdated, new WeakSet<object>(), 0);
  if (!clonedUpdated.ok) {
    return { ok: false, denyReason: `Blocked invalid updatedInput: ${clonedUpdated.reason}` };
  }
  const safeUpdated = clonedUpdated.value as Record<string, unknown>;
  const updatedExtracted = extractHarnessApprovalTargets({
    toolName: params.toolName,
    riskClass: params.baseRiskClass,
    rawInput: safeUpdated,
  });
  const updatedTargetPaths = [
    ...new Set([...updatedExtracted.targetPaths, ...extractTargetPathsFromToolInput(safeUpdated)]),
  ];
  const updatedCarriesWritePayload = hasHarnessWritePayload(safeUpdated);
  const updatedRiskClass: RiskClass = resolveEffectiveHarnessRiskClass(
    params.baseRiskClass,
    updatedExtracted.commands.length > 0,
    updatedCarriesWritePayload,
  );
  const updatedApprovalKind = resolveClaudeApprovalKind(
    updatedRiskClass,
    updatedTargetPaths,
    updatedCarriesWritePayload,
  );
  const updatedRoDenyReason = evaluateReadOnlyWorkspaceRootDeny({
    readOnlyWorkspaceRoots: params.readOnlyWorkspaceRoots,
    workspaceRoot: params.workspaceRoot,
    toolName: params.toolName,
    riskClass: updatedRiskClass,
    kind: updatedApprovalKind,
    targetPaths: updatedTargetPaths,
    rawInput: updatedExtracted.normalizedRawInput ?? safeUpdated,
    carriesWritePayload: updatedCarriesWritePayload,
  });
  const updatedUnverifiableReason = updatedExtracted.unverifiableReason;
  const riskEscalated = isClaudeRiskEscalation(params.initialRiskClass, updatedRiskClass);
  const postUpdateHardDeny =
    Boolean(updatedUnverifiableReason)
    || riskEscalated
    || (params.isNonOwnerSession && updatedRiskClass !== 'read')
    || (params.isPlanMode && updatedRiskClass !== 'read' && updatedRiskClass !== 'exec')
    || Boolean(updatedRoDenyReason);

  if (postUpdateHardDeny) {
    const denyReason = updatedUnverifiableReason
      ? `Blocked unverifiable rewritten tool input: ${updatedUnverifiableReason}`
      : params.isNonOwnerSession && updatedRiskClass !== 'read'
        ? 'Blocked rewritten tool input: non-owner session is strictly read-only'
        : params.isPlanMode && updatedRiskClass !== 'read' && updatedRiskClass !== 'exec'
          ? 'Blocked rewritten tool input: plan mode is strictly read-only'
          : riskEscalated
            ? `Blocked rewritten tool input: escalated risk class from "${params.initialRiskClass}" to "${updatedRiskClass}"`
            : (updatedRoDenyReason ?? 'Blocked rewritten tool input by readOnlyWorkspaceRoots');
    return { ok: false, denyReason };
  }

  return { ok: true, effectiveToolInput: safeUpdated };
}
