import type { AsyncLocalStorage } from 'node:async_hooks';
import {
  HOOK_ANSWER_TOO_LONG,
  hookContext,
  HookStoppedError,
  MAX_HOOK_ANSWER_BYTES,
  MAX_HOOK_VARIABLE_BYTES,
} from '@goodvibes/contracts';
import type { RuleWarning } from '@goodvibes/policy';
import { parseJsonExactly } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir, runContained } from '@goodvibes/sandbox';
import {
  isPluginHookStage,
  matchesHookPackPredicate,
  matchesPluginHookPattern,
  PLUGIN_HOOK_STAGES,
  type BundleActivationLoader,
  type PluginHookStage,
} from './bundle-activation.ts';
import {
  sanitizeHookUpdatedInput,
} from './confinement.ts';
import { pluginFolders } from './plugin-folders.ts';
import {
  isPluginEventEmissionAllowed,
  isPluginEventSubscriptionAllowed,
  normalizePluginCommandName,
  type PluginPanelRenderedOutput,
} from './sandbox-worker.ts';
import {
  MAX_PLUGIN_EVENT_DEPTH,
  MAX_PLUGIN_EVENT_PENDING,
  MAX_PLUGIN_EVENTS_PER_WINDOW,
  PLUGIN_EVENT_WINDOW_MS,
  type ActivePluginRecord,
  type PluginCommandInvokeContext,
  type PluginCommandInvokeResult,
  type PluginEventEmitResult,
  type PluginHookCommandResult,
  type PluginHookRunEntry,
  type PluginHookRunResult,
  type PluginHostEventListener,
  type PluginPanelActionResult,
  type PluginPanelInvokeContext,
  type PluginPanelRenderResult,
  type PluginRuntimeChannelRegistration,
  type PluginRuntimeCommandRegistration,
  type PluginRuntimeHostCallbacks,
  type PluginRuntimePanelRegistration,
} from './schema-zod.ts';
import {
  isLiveActive,
  MAX_PLUGIN_EVENT_NAME_CHARS,
} from './status-mappers.ts';
import { PluginTierRefusalError, type PluginTrustTier } from './trust.ts';
import {
  getActivePluginWorkspaceRoot,
  normalizePluginWorkspaceRoot,
  runWithPluginWorkspaceRoot,
} from './workspace-context.ts';

type HookOwner = `${'plugin' | 'hook-pack'}:${string}`;

/** A plugin or a hook pack goes, and what its hooks run with it. */
export function endHookCommands({ hookCommands }: Pick<PluginHostDispatchContext, 'hookCommands'>, owner: HookOwner): void {
  for (const [command, its] of hookCommands) if (its === owner) command.abort(new Error('It was turned off or loaded again'));
}

export interface PluginHostDispatchContext {
  /** The folder `ecosystem` in GoodVibes' data. */
  readonly ecosystemDir: string;
  readonly activePlugins: Map<string, ActivePluginRecord>;
  readonly bundleLoader: BundleActivationLoader;
  readonly callbacks: PluginRuntimeHostCallbacks;
  readonly hostEventListeners: Map<string, Set<PluginHostEventListener>>;
  readonly pluginEventWindows: Map<string, { count: number; windowStartMs: number }>;
  readonly activeEventReservationsByPlugin: Map<string, Set<() => void>>;
  /** The commands of hooks that run, each with the plugin or the hook pack it belongs to. */
  readonly hookCommands: Map<AbortController, HookOwner>;
  readonly eventDepthStore: AsyncLocalStorage<number>;
  readonly workspaceRoot?: string | undefined;
  readonly getWorkspaceRootFn?: (() => string) | undefined;
  readonly resolveSessionWorkspaceRootFn?: ((sessionId: string) => string | undefined) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly isDisposed: () => boolean;
  readonly getPendingEventCount: () => number;
  readonly setPendingEventCount: (next: number) => void;
  readonly isOsContainmentRequired: () => boolean;
  readonly getEffectiveWorkspaceRoot: () => string;
}

/**
 * Resolve a registered panel using strict selector precedence:
 * - Qualified selectors (`pluginId:panelId` containing `:`): match ONLY qualified `pluginId:panelId`
 *   (exact, then case-insensitive) — NEVER fall back to bare `panelId`.
 * - Bare selectors (no `:`): match bare `panelId` (exact, then case-insensitive).
 */
export function findRegisteredPanel(
  ctx: PluginHostDispatchContext,
  panelId: string,
): PluginRuntimePanelRegistration | undefined {
  const trimmed = panelId.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (trimmed.includes(':')) {
    for (const active of ctx.activePlugins.values()) {
      if (!isLiveActive(active)) continue;
      const match = active.panels.find((p) => `${p.pluginId}:${p.id}` === trimmed);
      if (match) return match;
    }
    for (const active of ctx.activePlugins.values()) {
      if (!isLiveActive(active)) continue;
      const match = active.panels.find((p) => `${p.pluginId}:${p.id}`.toLowerCase() === lower);
      if (match) return match;
    }
    return undefined;
  }
  for (const active of ctx.activePlugins.values()) {
    if (!isLiveActive(active)) continue;
    const match = active.panels.find((p) => p.id === trimmed);
    if (match) return match;
  }
  for (const active of ctx.activePlugins.values()) {
    if (!isLiveActive(active)) continue;
    const match = active.panels.find((p) => p.id.toLowerCase() === lower);
    if (match) return match;
  }
  return undefined;
}

export async function renderPluginPanel(
  ctx: PluginHostDispatchContext,
  panelId: string,
  width = 80,
  height = 24,
  invokeCtx?: PluginPanelInvokeContext,
): Promise<PluginPanelRenderResult> {
  if (ctx.isDisposed()) {
    throw new Error('PluginRuntimeHost has been disposed.');
  }
  const found = findRegisteredPanel(ctx, panelId);
  if (!found) {
    throw new Error(`Unknown plugin panel "${panelId}".`);
  }
  const safeW = Math.max(10, Math.min(400, Math.floor(Number.isFinite(width) ? width : 80)));
  const safeH = Math.max(4, Math.min(200, Math.floor(Number.isFinite(height) ? height : 24)));
  const scopedRoot =
    normalizePluginWorkspaceRoot(invokeCtx?.workspaceRoot)
    ?? (invokeCtx?.sessionId
      ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(invokeCtx.sessionId))
      : undefined);
  const { content, structured, styleSheet }: PluginPanelRenderedOutput = await runWithPluginWorkspaceRoot(scopedRoot, () =>
    found.renderStructured
      ? found.renderStructured(safeW, safeH)
      : found.render(safeW, safeH).then((text) => ({ content: text })),
  );
  return {
    pluginId: found.pluginId,
    id: found.id,
    title: found.title,
    ...(found.slot !== undefined ? { slot: found.slot } : {}),
    ...(found.description !== undefined ? { description: found.description } : {}),
    content,
    ...(structured !== undefined ? { structured } : {}),
    ...(styleSheet !== undefined ? { styleSheet } : {}),
    hasActions: Boolean(
      found.onAction
      || found.hasActions
      || (structured?.actions && structured.actions.length > 0)
      || structured?.form !== undefined,
    ),
    width: safeW,
    height: safeH,
  };
}

export async function invokePluginPanelAction(
  ctx: PluginHostDispatchContext,
  panelId: string,
  actionId: string,
  payload?: unknown,
  invokeCtx?: PluginPanelInvokeContext,
): Promise<PluginPanelActionResult> {
  if (ctx.isDisposed()) {
    throw new Error('PluginRuntimeHost has been disposed.');
  }
  const trimmedAction = actionId.trim();
  if (!trimmedAction) {
    throw new Error('Panel actionId must be a non-empty string.');
  }
  const found = findRegisteredPanel(ctx, panelId);
  if (!found) {
    throw new Error(`Unknown plugin panel "${panelId}".`);
  }
  if (!found.onAction) {
    throw new Error(`Plugin panel "${found.id}" (plugin "${found.pluginId}") does not implement onAction(actionId, payload).`);
  }
  const scopedRoot =
    normalizePluginWorkspaceRoot(invokeCtx?.workspaceRoot)
    ?? (invokeCtx?.sessionId
      ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(invokeCtx.sessionId))
      : undefined);
  return {
    pluginId: found.pluginId,
    panelId: found.id,
    actionId: trimmedAction,
    result: await runWithPluginWorkspaceRoot(scopedRoot, () => found.onAction!(trimmedAction, payload)),
  };
}

export async function invokePluginCommand(
  ctx: PluginHostDispatchContext,
  name: string,
  args = '',
  cmdInvokeCtx?: PluginCommandInvokeContext,
): Promise<PluginCommandInvokeResult> {
  if (ctx.isDisposed()) {
    throw new Error('PluginRuntimeHost has been disposed.');
  }
  const trimmed = name.trim();
  const normalized = normalizePluginCommandName(trimmed)?.toLowerCase();
  if (!normalized) {
    throw new Error(`Unknown plugin command "${name}".`);
  }
  let found: PluginRuntimeCommandRegistration | undefined;
  for (const active of ctx.activePlugins.values()) {
    if (!isLiveActive(active)) continue;
    const match = active.commands.find(
      (c) => (normalizePluginCommandName(c.name) ?? c.name.trim().replace(/^\//, '')).toLowerCase() === normalized,
    );
    if (match) {
      found = match;
      break;
    }
  }
  if (!found) {
    throw new Error(`Unknown plugin command "${name}".`);
  }
  const output: string[] = [];
  const scopedRoot =
    normalizePluginWorkspaceRoot(cmdInvokeCtx?.workspaceRoot)
    ?? (cmdInvokeCtx?.sessionId
      ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(cmdInvokeCtx.sessionId))
      : undefined);
  const cmdCtx: Record<string, unknown> = {};
  if (cmdInvokeCtx?.sessionId !== undefined) cmdCtx['sessionId'] = cmdInvokeCtx.sessionId;
  if (scopedRoot !== undefined) cmdCtx['workspaceRoot'] = scopedRoot;
  if (cmdInvokeCtx?.metadata !== undefined) cmdCtx['metadata'] = cmdInvokeCtx.metadata;

  const result = await runWithPluginWorkspaceRoot(scopedRoot, () =>
    found.execute(
      args,
      (line) => {
        output.push(line);
        cmdInvokeCtx?.print?.(line);
      },
      Object.keys(cmdCtx).length > 0 ? cmdCtx : undefined,
    ),
  );
  return {
    pluginId: found.pluginId,
    command: found.name,
    result,
    output,
  };
}

export async function sendPluginChannelMessage(
  ctx: PluginHostDispatchContext,
  channelId: string,
  message: unknown,
): Promise<{ readonly pluginId: string; readonly channelId: string; readonly result: unknown }> {
  if (ctx.isDisposed()) {
    throw new Error('PluginRuntimeHost has been disposed.');
  }
  const trimmed = channelId.trim();
  let found: PluginRuntimeChannelRegistration | undefined;
  if (trimmed.includes(':')) {
    // Qualified `pluginId:channelId` selector: NEVER fall back to bare id/surface tiers.
    for (const active of ctx.activePlugins.values()) {
      if (!isLiveActive(active)) continue;
      const match = active.channels.find((ch) => `${ch.pluginId}:${ch.id}` === trimmed);
      if (match) {
        found = match;
        break;
      }
    }
  } else {
    // Bare selector precedence: (1) exact unique `ch.id`, (2) unique `ch.surface` (fail closed on ambiguity).
    for (const active of ctx.activePlugins.values()) {
      if (!isLiveActive(active)) continue;
      const match = active.channels.find((ch) => ch.id === trimmed);
      if (match) {
        found = match;
        break;
      }
    }
    if (!found) {
      const surfaceMatches: PluginRuntimeChannelRegistration[] = [];
      for (const active of ctx.activePlugins.values()) {
        if (!isLiveActive(active)) continue;
        for (const ch of active.channels) {
          if (ch.surface === trimmed) surfaceMatches.push(ch);
        }
      }
      if (surfaceMatches.length > 1) {
        const owners = surfaceMatches.map((ch) => `${ch.pluginId}:${ch.id}`).join(', ');
        throw new Error(
          `Ambiguous plugin channel surface "${channelId}" matched multiple channels (${owners}); specify qualified "pluginId:channelId".`,
        );
      }
      found = surfaceMatches[0];
    }
  }
  if (!found) {
    throw new Error(`Unknown plugin channel "${channelId}".`);
  }
  if (!found.send) {
    throw new Error(`Plugin channel "${found.id}" (plugin "${found.pluginId}") does not implement send(message).`);
  }
  const result = await found.send(message);
  return {
    pluginId: found.pluginId,
    channelId: found.id,
    result,
  };
}

export async function runPluginHooks(
  ctx: PluginHostDispatchContext,
  stage: PluginHookStage,
  payload: Readonly<Record<string, unknown>> = {},
  /** Ends what runs, and nothing more is started. */
  signal?: AbortSignal,
): Promise<PluginHookRunResult> {
  if (!isPluginHookStage(stage)) {
    throw new Error(`Invalid hook stage "${String(stage)}": must be one of ${PLUGIN_HOOK_STAGES.join(', ')}`);
  }
  if (ctx.isDisposed()) {
    return { stage, allowed: true, invoked: 0, results: [] };
  }

  const scopedHookWorkspaceRoot =
    normalizePluginWorkspaceRoot(
      typeof payload['cwd'] === 'string'
        ? payload['cwd']
        : typeof payload['workspaceRoot'] === 'string'
          ? payload['workspaceRoot']
          : undefined,
    )
    ?? (typeof payload['sessionId'] === 'string'
      ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(payload['sessionId']))
      : undefined);

  return runWithPluginWorkspaceRoot(scopedHookWorkspaceRoot, async () => {

  const target =
    typeof payload['target'] === 'string' && payload['target'].trim().length > 0
      ? payload['target'].trim()
      : typeof payload['toolName'] === 'string' && payload['toolName'].trim().length > 0
        ? payload['toolName'].trim()
        : '';
  const trustedToolName =
    typeof payload['toolName'] === 'string' && payload['toolName'].trim().length > 0
      ? payload['toolName'].trim()
      : undefined;
  const isPreStage = stage.startsWith('pre-');
  const results: PluginHookRunEntry[] = [];
  const additionalContextParts: string[] = [];
  const warnings: RuleWarning[] = [];
  const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : undefined;
  const attachedFolders = (): readonly string[] => (sessionId ? ctx.callbacks.attachedFoldersOf?.(sessionId) ?? [] : []);
  let mergedUpdatedInput: Record<string, unknown> | undefined;
  let invoked = 0;
  const isOver = (): boolean => ctx.isDisposed() || signal?.aborted === true;

  const buildExtras = (): {
    readonly additionalContext?: string | undefined;
    readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
  } => ({
    ...(additionalContextParts.length > 0 ? { additionalContext: additionalContextParts.join('\n') } : {}),
    ...(mergedUpdatedInput !== undefined ? { updatedInput: mergedUpdatedInput } : {}),
  });

  const buildEffectivePayload = (): Record<string, unknown> => {
    if (!isPreStage || mergedUpdatedInput === undefined) {
      return { ...payload };
    }
    const baseInput =
      payload['input'] && typeof payload['input'] === 'object' && !Array.isArray(payload['input'])
        ? (payload['input'] as Record<string, unknown>)
        : undefined;
    // Never allow plugin-supplied `updatedInput` to overwrite ANY top-level lifecycle,
    // routing, identity, or workspace envelope key (`stage`, `target`, `toolName`, `sessionId`,
    // `cwd`, `workspaceRoot`, `turnId`, `principal`, etc.). Only update the tool argument
    // payload under `input`; downstream `matchesHookPackPredicate` and hooks inspect `input`.
    return {
      ...payload,
      input: baseInput ? { ...baseInput, ...mergedUpdatedInput } : { ...mergedUpdatedInput },
    };
  };

  const executePromptRule = (params: {
    readonly sourceId: string;
    readonly hookId: string;
    readonly pattern: string;
    readonly source: 'plugin' | 'hook-pack';
    readonly prompt?: string | undefined;
    readonly message?: string | undefined;
    readonly action?: 'allow' | 'deny' | 'warn' | 'log' | undefined;
  }): PluginHookRunResult | undefined => {
    const promptText = params.prompt ?? params.message;
    if (promptText) {
      additionalContextParts.push(promptText);
    }
    results.push({
      pluginId: params.sourceId,
      pattern: params.pattern,
      source: params.source,
      result: {
        id: params.hookId,
        type: 'prompt',
        action: params.action ?? 'allow',
        ...(promptText !== undefined ? { prompt: promptText, additionalContext: promptText } : {}),
      },
    });
    if (isPreStage && params.action === 'deny') {
      return {
        stage,
        allowed: false,
        reason: params.message ?? promptText ?? `Blocked by ${params.source} "${params.sourceId}" prompt rule "${params.hookId}"`,
        invoked,
        results,
        ...buildExtras(),
      };
    }
    return undefined;
  };

  const executeCommandRule = async (params: {
    readonly sourceId: string;
    readonly hookId: string;
    readonly pattern: string;
    readonly source: 'plugin' | 'hook-pack';
    readonly command?: string | undefined;
    readonly fallbackCwd?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly action?: 'allow' | 'deny' | 'warn' | 'log' | undefined;
    readonly message?: string | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    readonly currentPayload: Record<string, unknown>;
  }): Promise<PluginHookRunResult | undefined> => {
    if (!params.command) {
      const errMsg = `${params.source} "${params.sourceId}" command rule "${params.hookId}" is missing a command string.`;
      ctx.callbacks.log?.(params.sourceId, 'error', errMsg);
      results.push({
        pluginId: params.sourceId,
        pattern: params.pattern,
        source: params.source,
        error: errMsg,
      });
      return undefined;
    }
    // Derive command hook execution cwd strictly from the original trusted caller payload
    // (or live effective workspace root) — NEVER from plugin-mutated `currentPayload` / `updatedInput`.
    const trustedPayloadCwd =
      typeof payload['cwd'] === 'string' && payload['cwd'].trim().length > 0
        ? payload['cwd'].trim()
        : typeof payload['workspaceRoot'] === 'string' && payload['workspaceRoot'].trim().length > 0
          ? payload['workspaceRoot'].trim()
          : undefined;
    let cwd: string;
    let hookWorkspaceRoot: string;
    try {
      cwd = trustedPayloadCwd !== undefined
        ? assertSafeWorkspaceDir(trustedPayloadCwd, 'hook working directory')
        : params.fallbackCwd !== undefined
          ? assertSafeWorkspaceDir(params.fallbackCwd, 'hook working directory')
          : ctx.getEffectiveWorkspaceRoot();
      const configuredRoot =
        getActivePluginWorkspaceRoot()
        ?? (ctx.getWorkspaceRootFn?.()?.trim() || ctx.workspaceRoot);
      const rawWorkspaceRoot =
        typeof payload['workspaceRoot'] === 'string' && payload['workspaceRoot'].trim().length > 0
          ? payload['workspaceRoot'].trim()
          : trustedPayloadCwd ?? configuredRoot ?? cwd;
      hookWorkspaceRoot = assertSafeWorkspaceDir(rawWorkspaceRoot, 'hook workspace root');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.callbacks.log?.(params.sourceId, 'warn', msg);
      results.push({
        pluginId: params.sourceId,
        pattern: params.pattern,
        source: params.source,
        error: msg,
      });
      if (isPreStage && params.action === 'deny') {
        return { stage, allowed: false, reason: msg, invoked, results, ...buildExtras() };
      }
      return undefined;
    }
    if (ctx.callbacks.checkNeverRun) {
      const nrCheck = ctx.callbacks.checkNeverRun(params.command, cwd);
      const nrBlocked = typeof nrCheck === 'string' ? nrCheck.trim().length > 0 : Boolean(nrCheck?.blocked);
      if (nrBlocked) {
        const nrReason =
          typeof nrCheck === 'string'
            ? nrCheck.trim()
            : (nrCheck?.reason?.trim() || `Blocked ${params.source} "${params.sourceId}" command rule "${params.hookId}" by never-run policy.`);
        ctx.callbacks.log?.(params.sourceId, 'warn', nrReason);
        results.push({
          pluginId: params.sourceId,
          pattern: params.pattern,
          source: params.source,
          error: nrReason,
        });
        if (isPreStage && params.action === 'deny') {
          return { stage, allowed: false, reason: nrReason, invoked, results, ...buildExtras() };
        }
        return undefined;
      }
    }
    const stopped = new AbortController();
    const ending = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
    ctx.hookCommands.set(stopped, `${params.source}:${params.sourceId}`);
    const ended = ctx.callbacks.onHookRun?.({
      name: params.sourceId,
      stage,
      target,
      sessionId,
      stop: () => stopped.abort(new HookStoppedError()),
    });
    try {
      const requireContainment = ctx.isOsContainmentRequired();
      const input = new TextEncoder().encode(JSON.stringify(params.currentPayload));
      const cmdRes: PluginHookCommandResult = ctx.callbacks.runHookCommand
        ? await ctx.callbacks.runHookCommand({
            bundleId: params.sourceId,
            hookId: params.hookId,
            stage,
            command: params.command,
            cwd,
            payload: params.currentPayload,
            timeoutMs: params.timeoutMs,
            signal: ending,
            ...(requireContainment ? { requireOsContainment: true } : {}),
            ...(params.readOnlyCwd ? { readOnlyCwd: true } : {}),
          })
        : await runContained(['sh', '-c', params.command], {
            cwd,
            workspaceRoot: hookWorkspaceRoot,
            input,
            timeoutMs: params.timeoutMs,
            signal: ending,
            maxOutputBytes: MAX_HOOK_ANSWER_BYTES,
            useBubblewrap: true,
            boundary: requireContainment ? 'required' : 'host-allowed',
            isolateNetwork: true,
            ownFolderOnly: true,
            ...pluginFolders(ctx.ecosystemDir, params.source, params.sourceId),
            ...(params.readOnlyCwd ? { readOnlyCwd: true } : {}),
            env: {
              GOODVIBES_HOOK_STAGE: stage,
              GOODVIBES_HOOK_TARGET: target,
              GOODVIBES_HOOK_BUNDLE: params.sourceId,
              GOODVIBES_HOOK_ID: params.hookId,
              ...(input.length <= MAX_HOOK_VARIABLE_BYTES ? { GOODVIBES_HOOK_PAYLOAD: new TextDecoder().decode(input) } : {}),
            },
          });
      if (cmdRes.aborted) throw ending.reason;
      if (cmdRes.truncated && isPreStage) {
        const reason = `${params.source} "${params.sourceId}" command rule "${params.hookId}": ${HOOK_ANSWER_TOO_LONG}`;
        results.push({ pluginId: params.sourceId, pattern: params.pattern, source: params.source, error: reason });
        return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
      }
      let parsedOut: Record<string, unknown> | undefined;
      const trimmedStdout = cmdRes.stdout.trim();
      if (trimmedStdout.startsWith('{') && trimmedStdout.endsWith('}')) {
        try {
          const parsed = parseJsonExactly(trimmedStdout);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedOut = parsed as Record<string, unknown>;
          }
        } catch {
          // Non-JSON plain text stdout
        }
      }
      const updated = parsedOut?.['updatedInput'];
      if (parsedOut && typeof parsedOut['additionalContext'] === 'string' && parsedOut['additionalContext'].trim().length > 0) {
        additionalContextParts.push(hookContext(parsedOut['additionalContext'].trim()));
      } else if (!parsedOut && cmdRes.exitCode === 0 && trimmedStdout.length > 0) {
        additionalContextParts.push(hookContext(trimmedStdout));
      }
      if (isPreStage && updated && typeof updated === 'object' && !Array.isArray(updated)) {
        const sanitized = sanitizeHookUpdatedInput(updated as Record<string, unknown>);
        if (Object.keys(sanitized).length > 0) {
          mergedUpdatedInput = {
            ...(mergedUpdatedInput ?? {}),
            ...sanitized,
          };
        }
      }
      results.push({
        pluginId: params.sourceId,
        pattern: params.pattern,
        source: params.source,
        result: {
          id: params.hookId,
          type: 'command',
          exitCode: cmdRes.exitCode,
          stdout: cmdRes.stdout,
          stderr: cmdRes.stderr,
          ...(cmdRes.timedOut ? { timedOut: true } : {}),
          ...(parsedOut ? { parsed: parsedOut } : {}),
        },
      });
      const jsonDenied = Boolean(
        parsedOut && (parsedOut['allow'] === false || parsedOut['decision'] === 'deny' || parsedOut['blocked'] === true),
      );
      const exitDenied = cmdRes.exitCode === 2 || (cmdRes.exitCode !== 0 && params.action === 'deny');
      if (isPreStage && (jsonDenied || exitDenied)) {
        const reason =
          (parsedOut && typeof parsedOut['reason'] === 'string' && parsedOut['reason'].trim()
            ? parsedOut['reason'].trim()
            : undefined)
          || hookContext(cmdRes.stderr.trim())
          || params.message
          || `Blocked by ${params.source} "${params.sourceId}" command rule "${params.hookId}" (exit ${cmdRes.exitCode})`;
        return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.callbacks.log?.(params.sourceId, 'error', `Hook command "${params.hookId}" failed on ${stage}: ${msg}`);
      results.push({
        pluginId: params.sourceId,
        pattern: params.pattern,
        source: params.source,
        error: msg,
      });
      if (isPreStage && err instanceof HookStoppedError) return { stage, allowed: false, reason: msg, invoked, results, ...buildExtras() };
      if (isPreStage && params.action === 'deny') {
        return {
          stage,
          allowed: false,
          reason: `${params.source} "${params.sourceId}" command rule "${params.hookId}" failed: ${msg}`,
          invoked,
          results,
          ...buildExtras(),
        };
      }
    } finally {
      ctx.hookCommands.delete(stopped);
      ended?.(ending.aborted);
    }
    return undefined;
  };

  // 1. Evaluate active QuickJS plugin hooks (callback, plus trusted command & prompt hooks)
  const orderedPlugins = [...ctx.activePlugins.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const active of orderedPlugins) {
    if (isOver()) break;
    if (!isLiveActive(active)) continue;
    let hookIdx = 0;
    for (const hook of [...active.hooks]) {
      if (isOver()) break;
      if (!isLiveActive(active)) break;
      if (!active.hooks.includes(hook)) continue;
      hookIdx += 1;
      if (!matchesPluginHookPattern(hook.pattern, stage, target)) continue;
      const currentPayload = buildEffectivePayload();
      if (hook.match && !matchesHookPackPredicate(hook.match, currentPayload, stage, target, attachedFolders)) {
        continue;
      }
      invoked += 1;

      if (hook.type === 'prompt') {
        if (active.trustTier !== 'trusted') {
          const msg = `Prompt hook "${hook.pattern}" from plugin "${active.id}" requires trusted tier.`;
          ctx.callbacks.log?.(active.id, 'warn', msg);
          results.push({ pluginId: active.id, pattern: hook.pattern, source: 'plugin', error: msg });
          continue;
        }
        const denied = executePromptRule({
          sourceId: active.id,
          hookId: `${hook.pattern}#${hookIdx}`,
          pattern: hook.pattern,
          source: 'plugin',
          prompt: hook.prompt,
          message: hook.message,
          action: hook.action,
        });
        if (denied) return denied;
        continue;
      }

      if (hook.type === 'command') {
        if (active.trustTier !== 'trusted') {
          const msg = `Command hook "${hook.pattern}" from plugin "${active.id}" requires trusted tier.`;
          ctx.callbacks.log?.(active.id, 'warn', msg);
          results.push({ pluginId: active.id, pattern: hook.pattern, source: 'plugin', error: msg });
          continue;
        }
        if (!active.guard.allows('runtime', 'shell.exec')) {
          const msg = `Command hook "${hook.pattern}" from plugin "${active.id}" requires granted "shell.exec" capability.`;
          ctx.callbacks.log?.(active.id, 'warn', msg);
          results.push({ pluginId: active.id, pattern: hook.pattern, source: 'plugin', error: msg });
          continue;
        }
        const denied = await executeCommandRule({
          sourceId: active.id,
          hookId: `${hook.pattern}#${hookIdx}`,
          pattern: hook.pattern,
          source: 'plugin',
          command: hook.command,
          timeoutMs: hook.timeoutMs,
          action: hook.action,
          message: hook.message,
          readOnlyCwd: !active.guard.allows('runtime', 'filesystem.write'),
          currentPayload,
        });
        if (denied) return denied;
        continue;
      }

      try {
        const res = await hook.invoke({
          ...currentPayload,
          stage,
          ...(target ? { target } : {}),
          ...(trustedToolName !== undefined ? { toolName: trustedToolName } : {}),
        });
        results.push({
          pluginId: active.id,
          pattern: hook.pattern,
          source: 'plugin',
          result: res,
        });
        if (res && typeof res === 'object' && !Array.isArray(res)) {
          const rec = res as Record<string, unknown>;
          if (typeof rec['additionalContext'] === 'string' && rec['additionalContext'].trim().length > 0) {
            if (active.trustTier === 'trusted') {
              additionalContextParts.push(rec['additionalContext'].trim());
            } else {
              ctx.callbacks.log?.(
                active.id,
                'warn',
                `Ignored additionalContext from non-trusted plugin "${active.id}" hook "${hook.pattern}" (requires trusted tier).`,
              );
            }
          }
          const updated = rec['updatedInput'];
          if (isPreStage && updated && typeof updated === 'object' && !Array.isArray(updated)) {
            if (active.trustTier === 'trusted') {
              const sanitized = sanitizeHookUpdatedInput(updated as Record<string, unknown>);
              if (Object.keys(sanitized).length > 0) {
                mergedUpdatedInput = { ...(mergedUpdatedInput ?? {}), ...sanitized };
              }
            } else {
              ctx.callbacks.log?.(
                active.id,
                'warn',
                `Ignored updatedInput from non-trusted plugin "${active.id}" hook "${hook.pattern}" (requires trusted tier).`,
              );
            }
          }
          if (isPreStage && (rec['allow'] === false || rec['decision'] === 'deny' || rec['blocked'] === true)) {
            const reason =
              typeof rec['reason'] === 'string' && rec['reason'].trim()
                ? rec['reason'].trim()
                : `Blocked by plugin "${active.id}" hook "${hook.pattern}"`;
            return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.callbacks.log?.(active.id, 'error', `Hook "${hook.pattern}" failed on ${stage}: ${msg}`);
        results.push({
          pluginId: active.id,
          pattern: hook.pattern,
          source: 'plugin',
          error: msg,
        });
      }
    }
  }

  // 2. Evaluate active declarative `hook-pack` bundles
  const hookPacks = [...ctx.bundleLoader.listHookPackBundles()].sort((a, b) => a.id.localeCompare(b.id));
  for (const pack of hookPacks) {
    if (isOver()) break;
    for (const entry of pack.hooks) {
      if (isOver()) break;
      if (!ctx.bundleLoader.listHookPackBundles().includes(pack)) break;
      if (entry.stage !== stage) continue;
      if (entry.pattern !== stage && !matchesPluginHookPattern(entry.pattern, stage, target)) {
        continue;
      }
      const currentPayload = buildEffectivePayload();
      if (!matchesHookPackPredicate(entry.match, currentPayload, stage, target, attachedFolders)) {
        continue;
      }
      invoked += 1;

      if (entry.type === 'prompt') {
        if (pack.trustTier !== 'trusted') {
          const msg = `Prompt hook "${entry.id}" from hook-pack "${pack.id}" requires trusted tier.`;
          ctx.callbacks.log?.(pack.id, 'warn', msg);
          results.push({ pluginId: pack.id, pattern: entry.pattern, source: 'hook-pack', error: msg });
          continue;
        }
        const denied = executePromptRule({
          sourceId: pack.id,
          hookId: entry.id,
          pattern: entry.pattern,
          source: 'hook-pack',
          prompt: entry.prompt,
          message: entry.message,
          action: entry.action,
        });
        if (denied) return denied;
        continue;
      }

      if (entry.type === 'command') {
        if (pack.trustTier !== 'trusted' || !pack.grantedCapabilities.runtime.includes('shell.exec')) {
          const msg = `Command hook "${entry.id}" from hook-pack "${pack.id}" requires trusted tier and granted "shell.exec" capability.`;
          ctx.callbacks.log?.(pack.id, 'warn', msg);
          results.push({ pluginId: pack.id, pattern: entry.pattern, source: 'hook-pack', error: msg });
          continue;
        }
        const denied = await executeCommandRule({
          sourceId: pack.id,
          hookId: entry.id,
          pattern: entry.pattern,
          source: 'hook-pack',
          command: entry.command,
          timeoutMs: entry.timeoutMs,
          action: entry.action,
          message: entry.message,
          readOnlyCwd: !pack.grantedCapabilities.runtime.includes('filesystem.write'),
          currentPayload,
        });
        if (denied) return denied;
        continue;
      }

      if (entry.type === 'warn' && entry.message) {
        ctx.callbacks.log?.(pack.id, 'warn', entry.message);
        warnings.push({ id: `${pack.id}_${entry.id}`, text: `${pack.id}: ${entry.message}` });
      }
      const entryResult = {
        id: entry.id,
        type: entry.type,
        action: entry.action ?? 'allow',
        ...(entry.message !== undefined ? { message: entry.message } : {}),
      };
      results.push({
        pluginId: pack.id,
        pattern: entry.pattern,
        source: 'hook-pack',
        result: entryResult,
      });
      if (isPreStage && (entry.type === 'block' || entry.action === 'deny')) {
        return {
          stage,
          allowed: false,
          reason: entry.message ?? `Blocked by hook-pack "${pack.id}" rule "${entry.id}"`,
          invoked,
          results,
          ...buildExtras(),
        };
      }
    }
  }

  if (isPreStage && signal?.aborted) return { stage, allowed: false, reason: 'It was stopped while its hooks ran', invoked, results };
  return { stage, allowed: true, invoked, results, ...(warnings.length > 0 ? { warnings } : {}), ...buildExtras() };
  });
}

export function reservePluginEventEmit(
  ctx: PluginHostDispatchContext,
  sourcePluginId: string,
  eventName: string,
  trustTier?: PluginTrustTier,
): { readonly inheritedDepth: number; readonly release: () => void } {
  if (ctx.isDisposed()) {
    throw new Error('PluginRuntimeHost has been disposed.');
  }
  const trimmed = eventName.trim();
  if (!trimmed) {
    throw new Error('Event name must be non-empty.');
  }
  const resolvedTier = trustTier ?? ctx.activePlugins.get(sourcePluginId)?.trustTier ?? 'untrusted';
  const emitCheck = isPluginEventEmissionAllowed(trimmed, resolvedTier);
  if (!emitCheck.allowed) {
    const reason = emitCheck.reason ?? `Plugin "${sourcePluginId}" is not permitted to emit event "${trimmed}".`;
    ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
    if (resolvedTier !== 'trusted' && trimmed !== '*') {
      throw new PluginTierRefusalError(reason, 'events:emit', 'trusted');
    }
    throw new Error(reason);
  }
  const nextDepth = (ctx.eventDepthStore.getStore() ?? 0) + 1;
  if (nextDepth > MAX_PLUGIN_EVENT_DEPTH) {
    const reason = `Plugin event dispatch depth limit (${MAX_PLUGIN_EVENT_DEPTH}) exceeded for "${trimmed}".`;
    ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
    throw new Error(reason);
  }
  if (ctx.getPendingEventCount() >= MAX_PLUGIN_EVENT_PENDING) {
    const reason = `Plugin event bus pending limit (${MAX_PLUGIN_EVENT_PENDING}) exceeded for "${trimmed}".`;
    ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
    throw new Error(reason);
  }
  const now = Date.now();
  let win = ctx.pluginEventWindows.get(sourcePluginId);
  if (!win || now - win.windowStartMs >= PLUGIN_EVENT_WINDOW_MS) {
    win = { count: 0, windowStartMs: now };
    ctx.pluginEventWindows.set(sourcePluginId, win);
  }
  if (win.count >= MAX_PLUGIN_EVENTS_PER_WINDOW) {
    const reason = `Plugin "${sourcePluginId}" exceeded event emission rate limit (${MAX_PLUGIN_EVENTS_PER_WINDOW} events per ${PLUGIN_EVENT_WINDOW_MS}ms).`;
    ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
    throw new Error(reason);
  }
  win.count += 1;
  ctx.setPendingEventCount(ctx.getPendingEventCount() + 1);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    ctx.setPendingEventCount(Math.max(0, ctx.getPendingEventCount() - 1));
    const bucket = ctx.activeEventReservationsByPlugin.get(sourcePluginId);
    if (bucket) {
      bucket.delete(release);
      if (bucket.size === 0) {
        ctx.activeEventReservationsByPlugin.delete(sourcePluginId);
      }
    }
  };
  let bucket = ctx.activeEventReservationsByPlugin.get(sourcePluginId);
  if (!bucket) {
    bucket = new Set();
    ctx.activeEventReservationsByPlugin.set(sourcePluginId, bucket);
  }
  bucket.add(release);
  return {
    inheritedDepth: nextDepth,
    release,
  };
}

export function releasePluginEventReservations(ctx: PluginHostDispatchContext, pluginId: string): void {
  const bucket = ctx.activeEventReservationsByPlugin.get(pluginId);
  if (!bucket) return;
  for (const release of [...bucket]) {
    release();
  }
  ctx.activeEventReservationsByPlugin.delete(pluginId);
}

export async function emitPluginEvent(
  ctx: PluginHostDispatchContext,
  eventName: string,
  payload?: unknown,
  sourcePluginId = 'host',
  internalOpts?: {
    readonly inheritedDepth?: number | undefined;
    readonly preReservedPending?: boolean | undefined;
    readonly sourceTrustTier?: PluginTrustTier | undefined;
    readonly isSystemSource?: boolean | undefined;
  },
): Promise<PluginEventEmitResult> {
  const trimmed = eventName.trim();
  if (!trimmed) {
    throw new Error('Event name must be non-empty.');
  }
  if (trimmed.length > MAX_PLUGIN_EVENT_NAME_CHARS) {
    const reason = `Event name exceeds maximum length (${MAX_PLUGIN_EVENT_NAME_CHARS} chars).`;
    ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
    return { eventName: trimmed.slice(0, MAX_PLUGIN_EVENT_NAME_CHARS), sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
  }
  if (ctx.isDisposed()) {
    return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason: 'host_disposed', errors: [] };
  }
  const isSystemSource =
    internalOpts?.isSystemSource === true
    || (
      internalOpts?.isSystemSource !== false
      && (sourcePluginId === 'host' || sourcePluginId === 'daemon')
      && !ctx.activePlugins.has(sourcePluginId)
    );
  if (!isSystemSource) {
    const sourceTier = internalOpts?.sourceTrustTier ?? ctx.activePlugins.get(sourcePluginId)?.trustTier ?? 'untrusted';
    const emitCheck = isPluginEventEmissionAllowed(trimmed, sourceTier);
    if (!emitCheck.allowed) {
      const reason = emitCheck.reason ?? `Plugin "${sourcePluginId}" is not permitted to emit event "${trimmed}".`;
      ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
      return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
    }
  }
  const currentDepth = ctx.eventDepthStore.getStore() ?? 0;
  const effectiveDepth = internalOpts?.inheritedDepth !== undefined
    ? Math.max(currentDepth + 1, internalOpts.inheritedDepth)
    : currentDepth + 1;
  if (effectiveDepth > MAX_PLUGIN_EVENT_DEPTH) {
    const reason = `Plugin event dispatch depth limit (${MAX_PLUGIN_EVENT_DEPTH}) exceeded for "${trimmed}".`;
    ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
    return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
  }
  if (!internalOpts?.preReservedPending && ctx.getPendingEventCount() >= MAX_PLUGIN_EVENT_PENDING) {
    const reason = `Plugin event bus pending limit (${MAX_PLUGIN_EVENT_PENDING}) exceeded for "${trimmed}".`;
    ctx.callbacks.log?.(sourcePluginId, 'warn', reason);
    return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
  }

  if (!internalOpts?.preReservedPending) {
    ctx.setPendingEventCount(ctx.getPendingEventCount() + 1);
  }
  let delivered = 0;
  const errors: string[] = [];

  const resolveSystemEventWorkspaceRoot = (): string | undefined => {
    if (!isSystemSource || getActivePluginWorkspaceRoot() !== undefined) {
      return undefined;
    }
    const inspectObj = (raw: unknown): string | undefined => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const rec = raw as Record<string, unknown>;
      const direct = normalizePluginWorkspaceRoot(
        typeof rec['cwd'] === 'string'
          ? rec['cwd']
          : typeof rec['workspaceRoot'] === 'string'
            ? rec['workspaceRoot']
            : undefined,
      );
      if (direct !== undefined) return direct;
      if (typeof rec['sessionId'] === 'string') {
        const fromSession = normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(rec['sessionId']));
        if (fromSession !== undefined) return fromSession;
      }
      const sess = rec['session'];
      if (sess && typeof sess === 'object' && !Array.isArray(sess)) {
        const sessRec = sess as Record<string, unknown>;
        if (typeof sessRec['worktreePath'] === 'string') {
          const wt = normalizePluginWorkspaceRoot(sessRec['worktreePath']);
          if (wt !== undefined) return wt;
        }
        if (typeof sessRec['id'] === 'string') {
          const fromSessId = normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(sessRec['id']));
          if (fromSessId !== undefined) return fromSessId;
        }
      }
      return undefined;
    };
    const direct = inspectObj(payload);
    if (direct !== undefined) return direct;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      return inspectObj((payload as Record<string, unknown>)['event']);
    }
    return undefined;
  };
  const scopedEventWorkspaceRoot = resolveSystemEventWorkspaceRoot();

  try {
    await runWithPluginWorkspaceRoot(scopedEventWorkspaceRoot, () =>
      ctx.eventDepthStore.run(effectiveDepth, async () => {
      if (ctx.callbacks.emitEvent) {
        try {
          await ctx.callbacks.emitEvent(trimmed, payload, sourcePluginId);
          delivered += 1;
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }

      const hostTargets: PluginHostEventListener[] = [];
      const exactHost = ctx.hostEventListeners.get(trimmed);
      if (exactHost) hostTargets.push(...exactHost);
      if (trimmed !== '*') {
        const wildHost = ctx.hostEventListeners.get('*');
        if (wildHost) hostTargets.push(...wildHost);
      }
      for (const listener of hostTargets) {
        try {
          await listener(payload, { eventName: trimmed, sourcePluginId });
          delivered += 1;
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }

      const orderedPlugins = [...ctx.activePlugins.values()].sort((a, b) => a.id.localeCompare(b.id));
      for (const active of orderedPlugins) {
        if (active.unloadState.unloaded || active.instance.disposed) continue;
        // Never re-deliver a plugin's own emitted event back into the emitting plugin
        if (!isSystemSource && active.id === sourcePluginId) continue;
        const grantedSet = new Set<string>(active.instance.grantedCapabilities);
        if (!isPluginEventSubscriptionAllowed(trimmed, active.trustTier, grantedSet).allowed) {
          continue;
        }
        const subscribed = active.eventSubscriptions.some(
          (s) => s.eventName === trimmed || s.eventName === '*',
        );
        if (!subscribed) continue;
        try {
          await active.instance.emitEvent(trimmed, payload);
          delivered += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.callbacks.log?.(active.id, 'error', `Event "${trimmed}" listener error: ${msg}`);
          errors.push(msg);
        }
      }
      }),
    );
  } finally {
    if (!internalOpts?.preReservedPending) {
      ctx.setPendingEventCount(Math.max(0, ctx.getPendingEventCount() - 1));
    }
  }

  return {
    eventName: trimmed,
    sourcePluginId,
    delivered,
    dropped: false,
    errors,
  };
}
