import { firstChars, lastChars, MAX_ATTACHMENT_BASE64_CHARS, type CallDescription, type DescribeCall, type ToolOutput } from '@goodvibes/contracts';
import { deniedByUser, deniedByYou, type DriverMcpCall, type DriverTurnCallbacks } from '@goodvibes/driver-core';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { describeCall, parseToolInput, toolAttachments, toolFailureText, withFileIds, type CoreToolDefinition, type ReadImage, type ToolActivityContext, type ToolRegistry } from '@goodvibes/tools-core';
import { withCompletionRepairContext } from './retry.ts';
import { AdmittedLanes, planToolBatch, runBounded, toolCallLane } from './tool-batch.ts';
import { WorkBeside } from './concurrent-work.ts';
import type { ConversationMessage, ParsedLlmResponse } from './wire-shared.ts';

export const MAX_TOOL_OUTPUT_CHARS = 256 * 1024;
export const MAX_TOOL_ERROR_CHARS = 32 * 1024;
export const MAX_HOOK_CONTEXT_CHARS = 32 * 1024;
export const MAX_TOOL_DETAIL_CHARS = 4 * 1024;
export const MAX_TOOL_RESULT_IMAGES = 16;
/** As much as the conversation keeps of a file. */
export const MAX_TOOL_RESULT_IMAGE_BASE64_CHARS = MAX_ATTACHMENT_BASE64_CHARS;
export const MAX_TOOL_RESULT_TOTAL_IMAGE_BASE64_CHARS = 2 * MAX_ATTACHMENT_BASE64_CHARS;

function boundTextHeadTail(raw: string, maxChars: number, label: string): string {
  if (raw.length <= maxChars) return raw;
  const approxOmitted = raw.length - maxChars;
  const marker = `\n...[truncated ~${approxOmitted} chars of ${label}]...\n`;
  if (marker.length >= maxChars) {
    return firstChars(raw, maxChars);
  }
  const budget = maxChars - marker.length;
  const headChars = Math.floor(budget * 0.65);
  const tailChars = budget - headChars;
  const exactOmitted = raw.length - headChars - tailChars;
  const exactMarker = `\n...[truncated ${exactOmitted} chars of ${label}]...\n`;
  if (exactMarker.length <= marker.length) {
    return `${firstChars(raw, headChars)}${exactMarker}${lastChars(raw, tailChars)}`;
  }
  const adjBudget = Math.max(0, maxChars - exactMarker.length);
  const adjHead = Math.floor(adjBudget * 0.65);
  const adjTail = adjBudget - adjHead;
  return `${firstChars(raw, adjHead)}${exactMarker}${lastChars(raw, adjTail)}`;
}

function boundHookContexts(contexts: readonly (string | undefined)[]): string | undefined {
  const parts: string[] = [];
  for (const raw of contexts) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    parts.push(boundTextHeadTail(trimmed, MAX_HOOK_CONTEXT_CHARS, 'hook context'));
  }
  if (parts.length === 0) return undefined;
  return boundTextHeadTail(parts.join('\n\n'), MAX_HOOK_CONTEXT_CHARS, 'hook context');
}

export function boundToolImages(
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
  /** `find_tools`, which belongs to the conversation and not to the tools. */
  readonly finder?: CoreToolDefinition | undefined;
  readonly pinnedWireTools: readonly CoreToolDefinition[] | undefined;
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  /** Read for each call, as the user can change the level while the reply runs. */
  readonly isReadOnlySession?: (() => boolean) | undefined;
  readonly workingCopiesDir?: string | undefined;
  readonly maxParallelToolCalls: number;
  readonly activeRepairContext: string | undefined;
  readonly signal: AbortSignal;
  readonly callbacks: DriverTurnCallbacks;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: JudgmentPort | (() => JudgmentPort | undefined) | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly isSandboxOff?: (() => boolean) | undefined;
  readonly history: ConversationMessage[];
  readonly turnMessageId?: string | undefined;
  readonly trackedReadFiles: Set<string>;
  readonly trackedModifiedFiles: Set<string>;
  /** With it the round is over as soon as the user writes something, and the calls that aren't go on beside the conversation. */
  readonly beside?: WorkBeside | undefined;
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
      readonly startedAt: number;
      readonly unknownParamHints: readonly string[];
    };

/**
 * Prepare, approve, and wave-execute a round of emitted tool calls, guaranteeing
 * every emitted tool call gets a paired `role: 'tool'` result appended to `history`.
 * A call that goes on `beside` the conversation gets one that says so.
 */
export async function executeToolCallRound(
  input: ExecuteToolCallRoundInput,
): Promise<ExecuteToolCallRoundResult> {
  const {
    toolCalls,
    tools,
    finder,
    pinnedWireTools,
    sessionId,
    cwd,
    additionalWorkspaceRoots,
    readOnlyWorkspaceRoots,
    isReadOnlySession,
    workingCopiesDir,
    maxParallelToolCalls,
    activeRepairContext,
    signal,
    callbacks,
    exposure,
    taintLedger,
    judgmentPort,
    requireOsContainment,
    isSandboxOff,
    history,
    turnMessageId,
    trackedReadFiles,
    trackedModifiedFiles,
    beside,
  } = input;

  const judgmentPortNow = (): JudgmentPort | undefined => (typeof judgmentPort === 'function' ? judgmentPort() : judgmentPort);
  const activityContext = (): ToolActivityContext => ({
    sessionId, workspaceRoot: cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots, isReadOnlySession: isReadOnlySession?.(), judgmentPort: judgmentPortNow(),
  });
  const toolNamed = (name: string): CoreToolDefinition | undefined => (name === finder?.name ? finder : tools.get(name, sessionId));
  const preparedCalls: PreparedCall[] = [];
  const toolResultsByIndex = new Array<ConversationMessage | undefined>(toolCalls.length);
  const toolOkByIndex = new Array<boolean>(toolCalls.length).fill(false);
  const calls = toolCalls.map(() => ({
    stopped: new AbortController(),
    result: Promise.withResolvers<ConversationMessage>(),
    isAsking: false,
    progress: '',
    output: (_bytes: number): string => '',
  }));
  /** A call is cut off with its whole turn, or alone when it goes on beside the conversation. */
  const whyCutOff = (alone: AbortSignal): string => (signal.aborted ? 'Turn aborted' : String(alone.reason));
  const cutOffText = (): string => (signal.aborted ? 'Tool execution cancelled: turn aborted.' : 'It was stopped before it was over.');
  const hasEnded = (index: number): void => {
    const { id, name } = toolCalls[index]!;
    calls[index]!.result.resolve(toolResultsByIndex[index] ?? { role: 'tool', toolCallId: id, toolName: name, content: cutOffText(), isError: true });
  };

  const safeOnToolCall = (entry: Parameters<DriverTurnCallbacks['onToolCall']>[0]): void => {
    try {
      callbacks.onToolCall(entry);
    } catch {
      // Never let UI/activity callback throws abort tool preparation or orphan tool_use blocks
    }
  };
  const safeOnMcpCall = (callId: string, call: DriverMcpCall): void => {
    if (!call.toolName.startsWith('mcp:')) return;
    try {
      callbacks.onMcpCall?.(callId, call);
    } catch {
      // Neither does what a page is told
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
    signal = input.signal,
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

  // Another computer or a model may have to be asked for one, so all are prepared at the same time.
  const preparations = toolCalls.map(async (call) => {
    const tool = call.malformedArgs ? undefined : toolNamed(call.name);
    if (!tool || tool === finder || tool.exposure === 'codemode') return { args: call.args, repairs: [], warnings: [], unknownParamHints: [] };
    return tools.prepareArguments(call.name, call.args, { judgmentPort: judgmentPortNow(), signal, sessionId });
  });
  for (const preparation of preparations) preparation.catch(() => { /* said at its call */ });

  const runAll = async (): Promise<void> => {
    for (const [index, call] of toolCalls.entries()) {
      if (signal.aborted) break;
      if (call.malformedArgs) {
        const errMsg = `Invalid JSON arguments for ${call.name}: tool arguments could not be parsed as a JSON object`;
        safeOnToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} JSON`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
        continue;
      }
      const tool = toolNamed(call.name);
      if (!tool) {
        const wasPinned = pinnedWireTools?.some((t) => t.name === call.name) ?? false;
        const errMsg = wasPinned
          ? `Unknown tool: ${call.name} (removed from active tool loadout)`
          : `Unknown tool: ${call.name}`;
        safeOnToolCall({ callId: call.id, toolName: call.name, label: `Unknown tool ${call.name}`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
        continue;
      }
      if (tool.exposure === 'codemode') {
        const reasonSuffix = tool.exposureReason ? ` (${tool.exposureReason})` : '';
        const errMsg = `Tool "${call.name}" is only available via codemode and cannot be invoked directly${reasonSuffix}.`;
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
      let repaired: Awaited<ReturnType<ToolRegistry['prepareArguments']>> | undefined;
      try {
        const prepRace = await raceWithAbort(preparations[index]!);
        if (prepRace.aborted || signal.aborted) break;
        repaired = prepRace.value;
      } catch (prepErr) {
        if (signal.aborted) break;
        const errMsg = `Failed to prepare arguments for ${call.name}: ${prepErr instanceof Error ? prepErr.message : String(prepErr)}`;
        safeOnToolCall({ callId: call.id, toolName: tool.name, label: `Invalid ${tool.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: tool.name, errMsg });
        continue;
      }
      if (!repaired || signal.aborted) break;
      const parsed = parseToolInput(tool.inputSchema, repaired.args);
      if (!parsed.success) {
        const hintSuffix =
          repaired.unknownParamHints.length > 0
            ? `\nHints: ${repaired.unknownParamHints.join(' ')}`
            : '';
        const errMsg = `Invalid arguments for ${call.name}: ${parsed.problem}${hintSuffix}`;
        safeOnToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
        continue;
      }
      let desc: ReturnType<CoreToolDefinition['describeActivity']>;
      try {
        desc = tool.describeActivity(parsed.data, activityContext());
      } catch (descErr) {
        const errMsg = `Failed to describe activity for ${tool.name}: ${descErr instanceof Error ? descErr.message : String(descErr)}`;
        safeOnToolCall({ callId: call.id, toolName: tool.name, label: `Invalid ${tool.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
        preparedCalls.push({ kind: 'error', callId: call.id, toolName: tool.name, errMsg });
        continue;
      }
      safeOnMcpCall(call.id, { toolName: tool.name, arguments: parsed.data });
      const startedAt = Date.now();
      safeOnToolCall({
        callId: call.id,
        toolName: tool.name,
        label: desc.label,
        ...(desc.detail !== undefined ? { detail: desc.detail } : {}),
        status: 'running',
        startedAt,
      });
      preparedCalls.push({ kind: 'ready', callId: call.id, tool, data: parsed.data, desc, startedAt, unknownParamHints: repaired.unknownParamHints });
    }

    // Wave-planned parallel execution for read-only calls, here or on the network, & non-overlapping write tool calls
    const lanes = preparedCalls.map((item) =>
      item.kind === 'error'
        ? toolCallLane({ argumentError: item.errMsg, cwd })
        : toolCallLane({
            riskClass: item.tool.riskClass,
            isRepeatable: item.tool.isRepeatable,
            targetPaths: item.desc.targetPaths,
            amongOthers: item.desc.amongOthers,
            cwd,
          }),
    );
    const waves = planToolBatch(lanes);
    const admittedLanes = new AdmittedLanes();
    let approvalChain: Promise<void> = Promise.resolve();
    const runApprovalSerialized = async <T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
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
      const prevRace = await raceWithAbort(prev, signal);
      if (prevRace.aborted || signal.aborted) {
        // The one behind it still has to wait for the one before it.
        void prev.then(releaseOnce);
        return undefined;
      }
      try {
        const fnRace = await raceWithAbort(Promise.resolve().then(fn), signal);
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
          const runCall = async ({ origIdx, item, lane }: (typeof waveItems)[number]): Promise<void> => {
              const own = calls[origIdx]!;
              const signal = AbortSignal.any([input.signal, own.stopped.signal]);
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
                safeOnToolResult(item.callId, 'cancelled', undefined, whyCutOff(own.stopped.signal));
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: item.tool.name,
                  content: cutOffText(),
                  isError: true,
                };
                return;
              }
              const { tool, desc, data } = item;
              interface ApprovalOutcome {
                readonly approved: boolean;
                readonly aborted?: boolean | undefined;
                readonly reason?: string | undefined;
                readonly deniedByUser?: true | undefined;
                readonly deniedWhy?: string | undefined;
                readonly cannotWork?: true | undefined;
                readonly confirmedByUser?: true | undefined;
                readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
                readonly additionalContext?: string | undefined;
                readonly isolateNetwork?: boolean | undefined;
              }
              const judge = async (
                input: unknown, { label, command, targetPaths, placesThere, temporaryFolders, lookAhead }: CallDescription, describe?: DescribeCall,
              ): Promise<ApprovalOutcome> => {
                // It does nothing outside of the conversation.
                if (tool === finder) return { approved: true };
                const isAboutOwnCall = beside !== undefined && tool.isAboutOwnCall?.(input, beside) === true;
                const rawInput = (input && typeof input === 'object' && !Array.isArray(input)) ? (input as Record<string, unknown>) : undefined;
                const approvalReq = {
                  callId: item.callId,
                  toolName: tool.name,
                  riskClass: isAboutOwnCall ? 'read' as const : tool.riskClass,
                  summary: label,
                  command: isAboutOwnCall ? undefined : command,
                  targetPaths,
                  placesThere,
                  temporaryFolders,
                  lookAhead,
                  // Some models fill in every field there is. Nothing is run here.
                  rawInput: isAboutOwnCall && rawInput ? Object.fromEntries(Object.entries(rawInput).filter(([key]) => key !== 'command')) : rawInput,
                  describe,
                  ownsItsInput: tool.ownsItsInput,
                  signal,
                };
                // Serialize approval prompts across parallel write waves so interactive prompts never overlap
                const serializedOutcome = await runApprovalSerialized(async (): Promise<ApprovalOutcome> => {
                  if (signal.aborted) {
                    return { approved: false, aborted: true };
                  }
                  if (callbacks.onApprovalDetailed) {
                    own.isAsking = true;
                    const decision = await callbacks.onApprovalDetailed(approvalReq, signal).finally(() => { own.isAsking = false; });
                    return {
                      approved: decision.approved,
                      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
                      ...(decision.deniedByUser ? { deniedByUser: true, deniedWhy: decision.deniedWhy } : {}),
                      ...(decision.cannotWork ? { cannotWork: true } : {}),
                      ...(decision.confirmedByUser ? { confirmedByUser: true } : {}),
                      ...(decision.updatedInput !== undefined ? { updatedInput: decision.updatedInput } : {}),
                      ...(decision.additionalContext !== undefined ? { additionalContext: decision.additionalContext } : {}),
                      ...(decision.isolateNetwork !== undefined ? { isolateNetwork: decision.isolateNetwork } : {}),
                    };
                  }
                  const ok = await callbacks.onApproval(approvalReq, signal);
                  return { approved: ok };
                }, signal);
                return serializedOutcome ?? { approved: false, aborted: true };
              };
              let approvalOutcome: ApprovalOutcome = { approved: false };
              try {
                approvalOutcome = await judge(data, desc, (changed) =>
                  describeCall(tool, changed, { ...activityContext(), signal }));
              } catch (approvalErr) {
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', undefined, whyCutOff(own.stopped.signal));
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: cutOffText(),
                    isError: true,
                  };
                  return;
                }
                const msg = approvalErr instanceof Error ? approvalErr.message : String(approvalErr);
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
                safeOnToolResult(item.callId, 'cancelled', undefined, whyCutOff(own.stopped.signal));
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: cutOffText(),
                  isError: true,
                };
                return;
              }
              if (!approvalOutcome.approved) {
                const reason = boundTextHeadTail(approvalOutcome.reason?.trim() ?? '', MAX_TOOL_ERROR_CHARS, 'approval denial reason');
                const cannotWork = approvalOutcome.cannotWork === true;
                safeOnToolResult(
                  item.callId,
                  cannotWork ? 'error' : 'cancelled',
                  cannotWork ? desc.detail || undefined : undefined,
                  cannotWork ? reason : approvalOutcome.deniedByUser ? deniedByYou(approvalOutcome.deniedWhy)
                    : reason ? `Denied: ${reason}` : 'Denied by policy or operator',
                );
                const deniedBase = cannotWork ? `Error: ${reason}` : approvalOutcome.deniedByUser
                  ? deniedByUser('this', approvalOutcome.deniedWhy)
                  : reason
                    ? `Tool execution denied: ${reason}`
                    : 'Tool execution denied by policy or operator.';
                const boundedHookCtx = boundHookContexts([approvalOutcome.additionalContext]);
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
                const parsedUpdated = parseToolInput(tool.inputSchema, approvalOutcome.updatedInput);
                if (!parsedUpdated.success) {
                  const msg = `Invalid updated arguments for ${tool.name}: ${parsedUpdated.problem}`;
                  safeOnToolResult(item.callId, 'error', desc.detail || undefined, msg);
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: `Error: ${msg}`,
                    isError: true,
                  };
                  return;
                }
                effectiveData = parsedUpdated.data;
                try {
                  effectiveDesc = tool.describeActivity(effectiveData, activityContext());
                } catch (descErr) {
                  const msg = `Failed to describe updated activity for ${tool.name}: ${descErr instanceof Error ? descErr.message : String(descErr)}`;
                  safeOnToolResult(item.callId, 'error', desc.detail || undefined, msg);
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: `Error: ${msg}`,
                    isError: true,
                  };
                  return;
                }
                effectiveLane = toolCallLane({
                  riskClass: tool.riskClass,
                  isRepeatable: tool.isRepeatable,
                  targetPaths: effectiveDesc.targetPaths,
                  amongOthers: effectiveDesc.amongOthers,
                  cwd,
                });
              }

              let releaseLane: (() => void) | undefined;
              try {
                releaseLane = await admittedLanes.enter(effectiveLane, signal);
              } catch (laneErr) {
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', undefined, whyCutOff(own.stopped.signal));
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: cutOffText(),
                    isError: true,
                  };
                  return;
                }
                const msg = laneErr instanceof Error ? laneErr.message : String(laneErr);
                safeOnToolResult(item.callId, 'error', effectiveDesc.detail || undefined, msg);
                toolResultsByIndex[origIdx] = {
                  role: 'tool',
                  toolCallId: item.callId,
                  toolName: tool.name,
                  content: `Error: ${msg}`,
                  isError: true,
                };
                return;
              }
              try {
                if (signal.aborted) {
                  safeOnToolResult(item.callId, 'cancelled', undefined, whyCutOff(own.stopped.signal));
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: cutOffText(),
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
                  ...(isReadOnlySession?.() ? { isReadOnlySession: true } : {}),
                  workingCopiesDir,
                  signal,
                  callsBeside: beside,
                  onProgress: (said, since) => {
                    own.progress = said;
                    callbacks.onToolProgress?.(item.callId, said, since);
                  },
                  onOutputBegun: (soFar) => { own.output = soFar; },
                  judged: {
                    targetPaths: desc.targetPaths ?? [],
                    again: async (found) => {
                      const { approved, reason } = await judge(effectiveData, found);
                      return { allowed: approved, reason };
                    },
                  },
                  passMcpResult: (result) => safeOnMcpCall(item.callId, { toolName: tool.name, arguments: effectiveData, result }),
                  exposure,
                  taintLedger,
                  judgmentPort: judgmentPortNow(),
                  ...(resolvedRequireOsContainment ? { requireOsContainment: true } : {}),
                  ...(isSandboxOff?.() ? { isSandboxOff: true } : {}),
                  ...(approvalOutcome.isolateNetwork !== undefined ? { isolateNetwork: approvalOutcome.isolateNetwork } : {}),
                  confirmedByUser: approvalOutcome.confirmedByUser,
                });
                if (toolOut.ok) {
                  toolOkByIndex[origIdx] = true;
                  for (const p of effectiveDesc.targetPaths ?? []) {
                    if (tool.riskClass === 'read') trackedReadFiles.add(p);
                    else if (tool.riskClass === 'write') trackedModifiedFiles.add(p);
                  }
                }
                const detail = boundTextHeadTail(toolOut.summary ?? effectiveDesc.detail ?? '', MAX_TOOL_DETAIL_CHARS, 'tool detail') || undefined;
                const files = toolAttachments(item.callId, toolOut.files);
                const boundedImages = boundToolImages(withFileIds(toolOut.images, files));
                const imageDropNotice = boundedImages.droppedCount > 0
                  ? `\n[Omitted ${boundedImages.droppedCount} tool image(s) exceeding image count/size cap]`
                  : '';
                const shown: ToolOutput = { ...(toolOut.shown ?? { kind: 'text', text: toolOut.output }), files };
                const boundedOutput = await tools.answerForModel(
                  toolOut.ok ? toolOut.output : `Error: ${toolFailureText(tool.name, toolOut)}`,
                  MAX_TOOL_OUTPUT_CHARS,
                  sessionId,
                );
                if (signal.aborted && !toolOut.hasOnlyWaited) {
                  safeOnToolResult(item.callId, 'cancelled', detail, whyCutOff(own.stopped.signal), shown);
                  const boundedAbortedOutput = toolOut.ok
                    ? `${boundedOutput}${imageDropNotice}`
                    : [cutOffText(), toolOut.howToGoOn].filter(Boolean).join(' ');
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
                const error = boundTextHeadTail(toolOut.error ?? '', MAX_TOOL_ERROR_CHARS, 'tool error') || undefined;
                const postToolContext = await awaitSafeOnToolResult(
                  item.callId,
                  toolOut.ok ? 'done' : 'error',
                  detail,
                  error,
                  shown,
                );
                const baseToolContent = `${boundedOutput}${imageDropNotice}`;
                const withParamHints =
                  item.unknownParamHints.length > 0
                    ? `${baseToolContent}\n[Parameter hints: ${item.unknownParamHints.join(' ')}]`
                    : baseToolContent;
                const boundedHookCtx = boundHookContexts([approvalOutcome.additionalContext, postToolContext]);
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
                  safeOnToolResult(item.callId, 'cancelled', undefined, whyCutOff(own.stopped.signal));
                  toolResultsByIndex[origIdx] = {
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName: tool.name,
                    content: cutOffText(),
                    isError: true,
                  };
                  return;
                }
                const msg = boundTextHeadTail(err instanceof Error ? err.message : String(err), MAX_TOOL_ERROR_CHARS, 'tool error');
                const detail = boundTextHeadTail(effectiveDesc.detail ?? '', MAX_TOOL_DETAIL_CHARS, 'tool detail') || undefined;
                const postToolContext = await awaitSafeOnToolResult(item.callId, 'error', detail, msg);
                const boundedHookCtx = boundHookContexts([approvalOutcome.additionalContext, postToolContext]);
                const finalErrContent = boundedHookCtx
                  ? `Error: ${msg}\n\n[Hook context]\n${boundedHookCtx}`
                  : `Error: ${msg}`;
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
          };
          await runBounded(waveItems, maxParallelToolCalls, (call) => runCall(call).finally(() => hasEnded(call.origIdx)));
        }
      },
    );
  };

  let isDone = true;
  try {
    const running = runAll();
    if (beside) isDone = await beside.doneOrAsked(running);
    else await running;
    if (!isDone) void running.catch(() => {}).then(() => { for (const index of toolCalls.keys()) hasEnded(index); });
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
        if (!isDone && beside && item?.kind !== 'error') {
          const own = calls[idx]!;
          const call = { callId: rawCall.id, toolName };
          beside.add({
            ...call,
            label: item?.desc.label ?? toolName,
            startedAt: item?.startedAt ?? Date.now(),
            turnMessageId,
            progress: (bytes) => [own.progress, own.output(bytes)].filter(Boolean).join('\n'),
            stop: (why) => own.stopped.abort(why),
            result: own.result.promise,
          });
          history.push({ id: uniqueToolMsgId(`tool_${rawCall.id}`), ...(turnMessageId !== undefined ? { turnMessageId } : {}), ...WorkBeside.placeholder(call, own.isAsking) });
          continue;
        }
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
    anyToolOk: !isDone || toolOkByIndex.some(Boolean),
  };
}
