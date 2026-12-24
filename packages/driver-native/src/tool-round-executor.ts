import type { ToolOutput } from '@goodvibes/contracts';
import type { DriverTurnCallbacks } from '@goodvibes/driver-core';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import type { CoreToolDefinition, ReadImage, ToolRegistry } from '@goodvibes/tools-core';
import { withCompletionRepairContext } from './retry.ts';
import { AdmittedLanes, planToolBatch, runBounded, toolCallLane } from './tool-batch.ts';
import type { ConversationMessage, ParsedLlmResponse } from './wire-shared.ts';

export const MAX_TOOL_OUTPUT_CHARS = 256 * 1024;
export const MAX_TOOL_ERROR_CHARS = 32 * 1024;
export const MAX_HOOK_CONTEXT_CHARS = 32 * 1024;
export const MAX_TOOL_DETAIL_CHARS = 4 * 1024;
export const MAX_TOOL_RESULT_IMAGES = 16;
export const MAX_TOOL_RESULT_IMAGE_BASE64_CHARS = 8 * 1024 * 1024;
export const MAX_TOOL_RESULT_TOTAL_IMAGE_BASE64_CHARS = 16 * 1024 * 1024;

function boundTextHeadTail(raw: string, maxChars: number, label: string): string {
  if (raw.length <= maxChars) return raw;
  const approxOmitted = raw.length - maxChars;
  const marker = `\n...[truncated ~${approxOmitted} chars of ${label}]...\n`;
  if (marker.length >= maxChars) {
    return raw.slice(0, maxChars);
  }
  const budget = maxChars - marker.length;
  const headChars = Math.floor(budget * 0.65);
  const tailChars = budget - headChars;
  const exactOmitted = raw.length - headChars - tailChars;
  const exactMarker = `\n...[truncated ${exactOmitted} chars of ${label}]...\n`;
  if (exactMarker.length <= marker.length) {
    return `${raw.slice(0, headChars)}${exactMarker}${tailChars > 0 ? raw.slice(raw.length - tailChars) : ''}`;
  }
  const adjBudget = Math.max(0, maxChars - exactMarker.length);
  const adjHead = Math.floor(adjBudget * 0.65);
  const adjTail = adjBudget - adjHead;
  return `${raw.slice(0, adjHead)}${exactMarker}${adjTail > 0 ? raw.slice(raw.length - adjTail) : ''}`;
}

function boundAndRedactText(
  raw: string,
  maxChars: number,
  label: string,
  extraSecrets?: readonly string[],
): string {
  // Always redact the full text BEFORE head/tail truncation so secrets, PEM keys,
  // Bearer headers, and vault values straddling the cut boundary can never split
  // and leak unredacted fragments.
  const redacted = redactLocalText(raw, extraSecrets);
  return redacted.length <= maxChars ? redacted : boundTextHeadTail(redacted, maxChars, label);
}

function boundHookContexts(
  contexts: readonly (string | undefined)[],
  extraSecrets?: readonly string[],
): string | undefined {
  const parts: string[] = [];
  for (const raw of contexts) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    parts.push(boundAndRedactText(trimmed, MAX_HOOK_CONTEXT_CHARS, 'hook context', extraSecrets));
  }
  if (parts.length === 0) return undefined;
  return boundTextHeadTail(parts.join('\n\n'), MAX_HOOK_CONTEXT_CHARS, 'hook context');
}

function boundToolImages(
  images: readonly ReadImage[] | undefined,
): { readonly images: ReadImage[]; readonly droppedCount: number } {
  if (!images || images.length === 0) {
    return { images: [], droppedCount: 0 };
  }
  const kept: ReadImage[] = [];
  let totalChars = 0;
  let droppedCount = 0;
  for (const img of images) {
    if (
      kept.length >= MAX_TOOL_RESULT_IMAGES
      || typeof img?.mimeType !== 'string'
      || !img.mimeType.trim()
      || typeof img?.dataBase64 !== 'string'
      || img.dataBase64.length === 0
      || img.dataBase64.length > MAX_TOOL_RESULT_IMAGE_BASE64_CHARS
      || totalChars + img.dataBase64.length > MAX_TOOL_RESULT_TOTAL_IMAGE_BASE64_CHARS
    ) {
      droppedCount += 1;
      continue;
    }
    totalChars += img.dataBase64.length;
    kept.push(img);
  }
  return { images: kept, droppedCount };
}

export interface ExecuteToolCallRoundInput {
  readonly toolCalls: ParsedLlmResponse['toolCalls'];
  readonly tools: ToolRegistry;
  readonly pinnedWireTools: readonly CoreToolDefinition[] | undefined;
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly isReadOnlySession?: boolean | undefined;
  readonly maxParallelToolCalls: number;
  readonly activeRepairContext: string | undefined;
  readonly signal: AbortSignal;
  readonly callbacks: DriverTurnCallbacks;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: JudgmentPort | (() => JudgmentPort | undefined) | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly history: ConversationMessage[];
  readonly turnMessageId?: string | undefined;
  readonly trackedReadFiles: Set<string>;
  readonly trackedModifiedFiles: Set<string>;
}

export interface ExecuteToolCallRoundResult {
  readonly preparedCount: number;
  readonly anyToolOk: boolean;
}

type PreparedCall =
  | { readonly kind: 'error'; readonly callId: string; readonly toolName: string; readonly errMsg: string }
  | {
      readonly kind: 'ready';
      readonly callId: string;
      readonly tool: CoreToolDefinition;
      readonly data: unknown;
      readonly desc: ReturnType<CoreToolDefinition['describeActivity']>;
      readonly unknownParamHints: readonly string[];
    };

/**
 * Prepare, approve, and wave-execute a round of emitted tool calls, guaranteeing
 * every emitted tool call gets a paired `role: 'tool'` result appended to `history`.
 */
export async function executeToolCallRound(
  input: ExecuteToolCallRoundInput,
): Promise<ExecuteToolCallRoundResult> {
  const {
    toolCalls,
    tools,
    pinnedWireTools,
    sessionId,
    cwd,
    additionalWorkspaceRoots,
    readOnlyWorkspaceRoots,
    isReadOnlySession,
    maxParallelToolCalls,
    activeRepairContext,
    signal,
    callbacks,
    exposure,
    taintLedger,
    judgmentPort,
    secretValuesProvider,
    requireOsContainment,
    history,
    turnMessageId,
    trackedReadFiles,
    trackedModifiedFiles,
  } = input;

  const preparedCalls: PreparedCall[] = [];
  const toolResultsByIndex = new Array<ConversationMessage | undefined>(toolCalls.length);
  const toolOkByIndex = new Array<boolean>(toolCalls.length).fill(false);

  const safeOnToolCall = (entry: Parameters<DriverTurnCallbacks['onToolCall']>[0]): void => {
    try {
      callbacks.onToolCall(entry);
    } catch {
      // Never let UI/activity callback throws abort tool preparation or orphan tool_use blocks
    }
  };
  const safeOnToolResult = (
    callId: string,
    status: 'done' | 'error' | 'cancelled',
    detail?: string,
    error?: string,
    output?: ToolOutput,
  ): void => {
    try {
      const maybePromise = callbacks.onToolResult(callId, status, detail, error, output);
      if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(maybePromise).catch(() => {});
      }
    } catch {
      // Never let UI/hook callback throws abort tool waves or orphan tool_use blocks
    }
  };
  const raceWithAbort = async <T>(
    promise: Promise<T>,
  ): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> => {
    // Always suppress unhandled rejections if we bail out early on abort
    void promise.catch(() => {});
    if (signal.aborted) return { aborted: true };
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
      onAbort = () => resolve({ aborted: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const valuePromise = promise.then((value) => ({ aborted: false as const, value }));
    void valuePromise.catch(() => {});
    try {
      return await Promise.race([valuePromise, abortPromise]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  };

  const awaitSafeOnToolResult = async (
    callId: string,
    status: 'done' | 'error' | 'cancelled',
    detail?: string,
    error?: string,
    output?: ToolOutput,
  ): Promise<string | undefined> => {
    try {
      const raced = await raceWithAbort(
        Promise.resolve(callbacks.onToolResult(callId, status, detail, error, output)),
      );
      if (raced.aborted) return undefined;
      const raw = raced.value;
      return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  try {
    for (const call of toolCalls) {
      if (signal.aborted) break;
      if (call.malformedArgs) {
        const extraSecrets = secretValuesProvider?.();
        const errMsg = redactLocalText(
          `Invalid JSON arguments for ${call.name}: tool arguments could not be parsed as a JSON object`,
          extraSecrets,
        );
        safeOnToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} JSON`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
        continue;
      }
      const tool = tools.get(call.name);
      if (!tool) {
        const extraSecrets = secretValuesProvider?.();
        const wasPinned = pinnedWireTools?.some((t) => t.name === call.name) ?? false;
        const errMsg = redactLocalText(
          wasPinned
            ? `Unknown tool: ${call.name} (removed from active tool loadout)`
            : `Unknown tool: ${call.name}`,
          extraSecrets,
        );
        safeOnToolCall({ callId: call.id, toolName: call.name, label: `Unknown tool ${call.name}`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
        continue;
      }
      if (tool.exposure === 'codemode') {
        const extraSecrets = secretValuesProvider?.();
        const reasonSuffix = tool.exposureReason ? ` (${tool.exposureReason})` : '';
        const errMsg = redactLocalText(
          `Tool "${call.name}" is only available via codemode and cannot be invoked directly${reasonSuffix}.`,
          extraSecrets,
        );
        safeOnToolCall({
          callId: call.id,
          toolName: call.name,
          label: `Blocked direct codemode tool ${call.name}`,
          status: 'error',
          error: errMsg,
          startedAt: Date.now(),
        });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
        continue;
      }
      const resolvedJudgment = typeof judgmentPort === 'function' ? judgmentPort() : judgmentPort;
      let repaired: Awaited<ReturnType<ToolRegistry['prepareArguments']>> | undefined;
      try {
        const prepRace = await raceWithAbort(
          Promise.resolve().then(() =>
            tools.prepareArguments(call.name, call.args, {
              judgmentPort: resolvedJudgment,
              secretValues: secretValuesProvider?.(),
            }),
          ),
        );
        if (prepRace.aborted || signal.aborted) break;
        repaired = prepRace.value;
      } catch (prepErr) {
        if (signal.aborted) break;
        const extraSecrets = secretValuesProvider?.();
        const rawMsg = prepErr instanceof Error ? prepErr.message : String(prepErr);
        const errMsg = redactLocalText(`Failed to prepare arguments for ${call.name}: ${rawMsg}`, extraSecrets);
        safeOnToolCall({ callId: call.id, toolName: tool.name, label: `Invalid ${tool.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: tool.name, errMsg });
        continue;
      }
      if (!repaired || signal.aborted) break;
      const parsed = tool.inputSchema.safeParse(repaired.args);
      if (!parsed.success) {
        const extraSecrets = secretValuesProvider?.();
        const hintSuffix =
          repaired.unknownParamHints.length > 0
            ? `\nHints: ${repaired.unknownParamHints.join(' ')}`
            : '';
        const errMsg = redactLocalText(
          `Invalid arguments for ${call.name}: ${parsed.error.message}${hintSuffix}`,
          extraSecrets,
        );
        safeOnToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
        continue;
      }
      let desc: ReturnType<CoreToolDefinition['describeActivity']>;
      try {
        desc = tool.describeActivity(parsed.data, { sessionId, workspaceRoot: cwd });
      } catch (descErr) {
        const extraSecrets = secretValuesProvider?.();
        const rawMsg = descErr instanceof Error ? descErr.message : String(descErr);
        const errMsg = redactLocalText(`Failed to describe activity for ${tool.name}: ${rawMsg}`, extraSecrets);
        safeOnToolCall({ callId: call.id, toolName: tool.name, label: `Invalid ${tool.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: tool.name, errMsg });
        continue;
      }
      const extraSecrets = secretValuesProvider?.();
      const safeLabel = redactLocalText(desc.label, extraSecrets);
      const safeDetail = desc.detail !== undefined ? redactLocalText(desc.detail, extraSecrets) : undefined;
      safeOnToolCall({
        callId: call.id,
        toolName: tool.name,
        label: safeLabel,
        ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
        status: 'running',
        startedAt: Date.now(),
      });
      preparedCalls.push({ kind: 'ready', callId: call.id, tool, data: parsed.data, desc, unknownParamHints: repaired.unknownParamHints });
    }

    // Wave-planned parallel execution for read-only & non-overlapping write tool calls
    const lanes = preparedCalls.map((item) =>
      item.kind === 'error'
        ? toolCallLane({ argumentError: item.errMsg, cwd })
        : toolCallLane({
            riskClass: item.tool.riskClass,
            targetPaths: item.desc.targetPaths,
            cwd,
          }),
    );
    const waves = planToolBatch(lanes);
    const admittedLanes = new AdmittedLanes();
    let approvalChain: Promise<void> = Promise.resolve();
    const runApprovalSerialized = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
      if (signal.aborted) return undefined;
      const prev = approvalChain;
      let release!: () => void;
      let released = false;
      const releaseOnce = (): void => {
        if (released) return;
        released = true;
        release();
      };
      approvalChain = new Promise<void>((resolve) => { release = resolve; });
      const prevRace = await raceWithAbort(prev);
      if (prevRace.aborted || signal.aborted) {
        releaseOnce();
        return undefined;
      }
      try {
        const fnRace = await raceWithAbort(Promise.resolve().then(fn));
        if (fnRace.aborted || signal.aborted) {
          return undefined;
        }
        return fnRace.value;
      } finally {
        releaseOnce();
      }
    };

    await withCompletionRepairContext(
      activeRepairContext,
      async () => {
        for (const wave of waves) {
          if (signal.aborted) break;
          const waveItems = wave.map((origIdx) => ({ origIdx, item: preparedCalls[origIdx]!, lane: lanes[origIdx]! }));
          await runBounded(
            waveItems,
            maxParallelToolCalls,
            async ({ origIdx, item, lane }) => {
              if (item.kind === 'error') {
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: item.toolName,
                  content: item.errMsg,
                  isError: true,
                };
                return;
              }
              if (signal.aborted) {
                safeOnToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: item.tool.name,
                  content: 'Tool execution cancelled: turn aborted.',
                  isError: true,
                };
                return;
              }
              const { tool, desc, data } = item;
              let approvalOutcome: {
                readonly approved: boolean;
                readonly aborted?: boolean | undefined;
                readonly reason?: string | undefined;
                readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
                readonly additionalContext?: string | undefined;
                readonly isolateNetwork?: boolean | undefined;
              } = { approved: false };
              try {
                const approvalReq = {
                  callId: item.callId,
                  toolName: tool.name,
                  riskClass: tool.riskClass,
                  summary: desc.label,
                  command: desc.command,
                  targetPaths: desc.targetPaths,
                  rawInput: (data && typeof data === 'object' && !Array.isArray(data))
                    ? (data as Record<string, unknown>)
                    : undefined,
                  signal,
                };
                // Serialize approval prompts across parallel write waves so interactive prompts never overlap
                const serializedOutcome = await runApprovalSerialized(async () => {
                  if (signal.aborted) {
                    return { approved: false, aborted: true };
                  }
                  if (callbacks.onApprovalDetailed) {
                    const decision = await callbacks.onApprovalDetailed(approvalReq, signal);
                    return {
                      approved: decision.approved,
                      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
                      ...(decision.updatedInput !== undefined ? { updatedInput: decision.updatedInput } : {}),
                      ...(decision.additionalContext !== undefined ? { additionalContext: decision.additionalContext } : {}),
                      ...(decision.isolateNetwork !== undefined ? { isolateNetwork: decision.isolateNetwork } : {}),
                    };
                  }
                  const ok = await callbacks.onApproval(approvalReq, signal);
                  return { approved: ok };
                });
                approvalOutcome = serializedOutcome ?? { approved: false, aborted: true };
              } catch (approvalErr) {
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: 'Tool execution cancelled: turn aborted.',
                    isError: true,
                  };
                  return;
                }
                const extraSecrets = secretValuesProvider?.();
                const rawMsg = approvalErr instanceof Error ? approvalErr.message : String(approvalErr);
                const msg = redactLocalText(rawMsg, extraSecrets);
                safeOnToolResult(item.callId, 'error', undefined, msg);
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: `Tool approval error: ${msg}`,
                  isError: true,
                };
                return;
              }
              if (approvalOutcome.aborted || signal.aborted) {
                safeOnToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: 'Tool execution cancelled: turn aborted.',
                  isError: true,
                };
                return;
              }
              if (!approvalOutcome.approved) {
                const extraSecrets = secretValuesProvider?.();
                const rawReason = approvalOutcome.reason?.trim();
                const safeReason = rawReason
                  ? boundAndRedactText(rawReason, MAX_TOOL_ERROR_CHARS, 'approval denial reason', extraSecrets)
                  : undefined;
                safeOnToolResult(
                  item.callId,
                  'cancelled',
                  undefined,
                  safeReason ? `Denied: ${safeReason}` : 'Denied by policy or operator',
                );
                const deniedBase = safeReason
                  ? `Tool execution denied: ${safeReason}`
                  : 'Tool execution denied by policy or operator.';
                const boundedHookCtx = boundHookContexts([approvalOutcome.additionalContext], extraSecrets);
                const deniedContent = boundedHookCtx
                  ? `${deniedBase}\n\n[Hook context]\n${boundedHookCtx}`
                  : deniedBase;
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: deniedContent,
                  isError: true,
                };
                return;
              }

              let effectiveData = data;
              let effectiveDesc = desc;
              let effectiveLane = lane;
              if (approvalOutcome.updatedInput !== undefined) {
                const parsedUpdated = tool.inputSchema.safeParse(approvalOutcome.updatedInput);
                if (!parsedUpdated.success) {
                  const extraSecrets = secretValuesProvider?.();
                  const safeMsg = redactLocalText(
                    `Invalid updated arguments for ${tool.name}: ${parsedUpdated.error.message}`,
                    extraSecrets,
                  );
                  const safeDetail = desc.detail ? redactLocalText(desc.detail, extraSecrets) : undefined;
                  safeOnToolResult(item.callId, 'error', safeDetail, safeMsg);
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: `Error: ${safeMsg}`,
                    isError: true,
                  };
                  return;
                }
                effectiveData = parsedUpdated.data;
                try {
                  effectiveDesc = tool.describeActivity(effectiveData, { sessionId, workspaceRoot: cwd });
                } catch (descErr) {
                  const extraSecrets = secretValuesProvider?.();
                  const rawMsg = descErr instanceof Error ? descErr.message : String(descErr);
                  const safeMsg = redactLocalText(
                    `Failed to describe updated activity for ${tool.name}: ${rawMsg}`,
                    extraSecrets,
                  );
                  const safeDetail = desc.detail ? redactLocalText(desc.detail, extraSecrets) : undefined;
                  safeOnToolResult(item.callId, 'error', safeDetail, safeMsg);
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: `Error: ${safeMsg}`,
                    isError: true,
                  };
                  return;
                }
                effectiveLane = toolCallLane({
                  riskClass: tool.riskClass,
                  targetPaths: effectiveDesc.targetPaths,
                  cwd,
                });
              }

              let releaseLane: (() => void) | undefined;
              try {
                releaseLane = await admittedLanes.enter(effectiveLane, signal);
              } catch (laneErr) {
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: 'Tool execution cancelled: turn aborted.',
                    isError: true,
                  };
                  return;
                }
                const extraSecrets = secretValuesProvider?.();
                const rawMsg = laneErr instanceof Error ? laneErr.message : String(laneErr);
                const safeMsg = redactLocalText(rawMsg, extraSecrets);
                const safeDetail = effectiveDesc.detail ? redactLocalText(effectiveDesc.detail, extraSecrets) : undefined;
                safeOnToolResult(item.callId, 'error', safeDetail, safeMsg);
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: `Error: ${safeMsg}`,
                  isError: true,
                };
                return;
              }
              try {
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: 'Tool execution cancelled: turn aborted.',
                    isError: true,
                  };
                  return;
                }
                const resolvedRequireOsContainment =
                  typeof requireOsContainment === 'function'
                    ? requireOsContainment()
                    : requireOsContainment;
                const toolOut = await tool.execute(effectiveData, {
                  sessionId,
                  workspaceRoot: cwd,
                  ...(additionalWorkspaceRoots && additionalWorkspaceRoots.length > 0 ? { additionalWorkspaceRoots } : {}),
                  ...(readOnlyWorkspaceRoots && readOnlyWorkspaceRoots.length > 0 ? { readOnlyWorkspaceRoots } : {}),
                  ...(isReadOnlySession ? { isReadOnlySession: true } : {}),
                  signal,
                  exposure,
                  taintLedger,
                  judgmentPort: typeof judgmentPort === 'function' ? judgmentPort() : judgmentPort,
                  secretValuesProvider,
                  ...(resolvedRequireOsContainment ? { requireOsContainment: true } : {}),
                  ...(approvalOutcome.isolateNetwork !== undefined ? { isolateNetwork: approvalOutcome.isolateNetwork } : {}),
                });
                if (toolOut.ok) {
                  toolOkByIndex[origIdx] = true;
                  for (const p of effectiveDesc.targetPaths ?? []) {
                    if (tool.riskClass === 'read') trackedReadFiles.add(p);
                    else if (tool.riskClass === 'write') trackedModifiedFiles.add(p);
                  }
                }
                const extraSecrets = secretValuesProvider?.();
                const safeDetail = (toolOut.summary ?? effectiveDesc.detail)
                  ? boundAndRedactText((toolOut.summary ?? effectiveDesc.detail)!, MAX_TOOL_DETAIL_CHARS, 'tool detail', extraSecrets)
                  : undefined;
                const boundedImages = boundToolImages(toolOut.images);
                const imageDropNotice = boundedImages.droppedCount > 0
                  ? `\n[Omitted ${boundedImages.droppedCount} tool image(s) exceeding image count/size cap]`
                  : '';
                const shown: ToolOutput = toolOut.shown ?? { kind: 'text', text: toolOut.output };
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', safeDetail, 'Turn aborted', shown);
                  const boundedAbortedOutput = toolOut.ok
                    ? `${boundAndRedactText(toolOut.output, MAX_TOOL_OUTPUT_CHARS, 'tool output', extraSecrets)}${imageDropNotice}`
                    : 'Tool execution cancelled: turn aborted.';
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: boundedAbortedOutput,
                    ...(!toolOut.ok ? { isError: true } : {}),
                    ...(boundedImages.images.length > 0 ? { images: boundedImages.images } : {}),
                  };
                  return;
                }
                const safeError = toolOut.error
                  ? boundAndRedactText(toolOut.error, MAX_TOOL_ERROR_CHARS, 'tool error', extraSecrets)
                  : undefined;
                const postToolContext = await awaitSafeOnToolResult(
                  item.callId,
                  toolOut.ok ? 'done' : 'error',
                  safeDetail,
                  safeError,
                  shown,
                );
                const boundedOutput = boundAndRedactText(
                  toolOut.output,
                  MAX_TOOL_OUTPUT_CHARS,
                  'tool output',
                  extraSecrets,
                );
                const baseToolContent = toolOut.ok
                  ? `${boundedOutput}${imageDropNotice}`
                  : `Error: ${safeError ?? 'failed'}\n${boundedOutput}${imageDropNotice}`;
                const withParamHints =
                  item.unknownParamHints.length > 0
                    ? `${baseToolContent}\n[Parameter hints: ${redactLocalText(item.unknownParamHints.join(' '), extraSecrets)}]`
                    : baseToolContent;
                const boundedHookCtx = boundHookContexts(
                  [approvalOutcome.additionalContext, postToolContext],
                  extraSecrets,
                );
                const finalToolContent = boundedHookCtx
                  ? `${withParamHints}\n\n[Hook context]\n${boundedHookCtx}`
                  : withParamHints;
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: finalToolContent,
                  ...(!toolOut.ok ? { isError: true } : {}),
                  ...(boundedImages.images.length > 0 ? { images: boundedImages.images } : {}),
                };
              } catch (err) {
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: 'Tool execution cancelled: turn aborted.',
                    isError: true,
                  };
                  return;
                }
                const rawMsg = err instanceof Error ? err.message : String(err);
                const extraSecrets = secretValuesProvider?.();
                const safeMsg = boundAndRedactText(rawMsg, MAX_TOOL_ERROR_CHARS, 'tool error', extraSecrets);
                const safeDetail = effectiveDesc.detail
                  ? boundAndRedactText(effectiveDesc.detail, MAX_TOOL_DETAIL_CHARS, 'tool detail', extraSecrets)
                  : undefined;
                const postToolContext = await awaitSafeOnToolResult(
                  item.callId,
                  'error',
                  safeDetail,
                  safeMsg,
                );
                const boundedHookCtx = boundHookContexts(
                  [approvalOutcome.additionalContext, postToolContext],
                  extraSecrets,
                );
                const finalErrContent = boundedHookCtx
                  ? `Error: ${safeMsg}\n\n[Hook context]\n${boundedHookCtx}`
                  : `Error: ${safeMsg}`;
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: finalErrContent,
                  isError: true,
                };
              } finally {
                releaseLane();
              }
            },
          );
        }
      },
    );
  } finally {
    // Guarantee EVERY emitted tool call gets a paired role:'tool' result in history (never orphan tool_use)
    const usedToolMsgIds = new Set<string>();
    for (const m of history) {
      if (m.id) usedToolMsgIds.add(m.id);
    }
    const nextSuffixByBase = new Map<string, number>();
    const uniqueToolMsgId = (baseId: string): string => {
      if (!usedToolMsgIds.has(baseId)) {
        usedToolMsgIds.add(baseId);
        return baseId;
      }
      let n = nextSuffixByBase.get(baseId) ?? 2;
      while (usedToolMsgIds.has(`${baseId}_${n}`)) n += 1;
      const id = `${baseId}_${n}`;
      nextSuffixByBase.set(baseId, n + 1);
      usedToolMsgIds.add(id);
      return id;
    };
    for (let idx = 0; idx < toolCalls.length; idx += 1) {
      const existing = toolResultsByIndex[idx];
      const rawCall = toolCalls[idx]!;
      if (existing) {
        history.push({
          ...existing,
          id: uniqueToolMsgId(existing.id ?? `tool_${rawCall.id}`),
          ...(turnMessageId !== undefined && existing.turnMessageId === undefined ? { turnMessageId } : {}),
        });
      } else {
        const item = preparedCalls[idx];
        const toolName = item ? (item.kind === 'error' ? item.toolName : item.tool.name) : rawCall.name;
        if (item?.kind === 'ready') {
          safeOnToolResult(rawCall.id, 'cancelled', undefined, 'Turn aborted');
        }
        history.push({
          id: uniqueToolMsgId(`tool_${rawCall.id}`),
          ...(turnMessageId !== undefined ? { turnMessageId } : {}),
          role: 'tool',
          toolCallId: rawCall.id,
          toolName,
          content: item?.kind === 'error' ? item.errMsg : 'Tool execution cancelled.',
          isError: true,
        });
      }
    }
  }

  return {
    preparedCount: preparedCalls.length,
    anyToolOk: toolOkByIndex.some(Boolean),
  };
}
