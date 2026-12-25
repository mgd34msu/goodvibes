import type { AsyncLocalStorage } from 'node:async_hooks';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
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
  redactStructuredPanelContent,
  sanitizeHookUpdatedInput,
} from './confinement.ts';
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

export interface PluginHostDispatchContext {
  readonly activePlugins: Map<string, ActivePluginRecord>;
  readonly bundleLoader: BundleActivationLoader;
  readonly callbacks: PluginRuntimeHostCallbacks;
  readonly hostEventListeners: Map<string, Set<PluginHostEventListener>>;
  readonly pluginEventWindows: Map<string, { count: number; windowStartMs: number }>;
  readonly activeEventReservationsByPlugin: Map<string, Set<() => void>>;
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
  const extraSecrets = ctx.callbacks.secretValuesProvider?.();
  const scopedRoot =
    normalizePluginWorkspaceRoot(invokeCtx?.workspaceRoot)
    ?? (invokeCtx?.sessionId
      ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(invokeCtx.sessionId))
      : undefined);
  const rawRendered: PluginPanelRenderedOutput = await runWithPluginWorkspaceRoot(scopedRoot, () =>
    found.renderStructured
      ? found.renderStructured(safeW, safeH)
      : found.render(safeW, safeH).then((content) => ({ content })),
  );
  const safeStructured = rawRendered.structured
    ? redactStructuredPanelContent(rawRendered.structured, extraSecrets)
    : undefined;
  return {
    pluginId: found.pluginId,
    id: found.id,
    title: redactLocalText(found.title, extraSecrets),
    ...(found.slot !== undefined ? { slot: found.slot } : {}),
    ...(found.description !== undefined ? { description: redactLocalText(found.description, extraSecrets) } : {}),
    content: redactLocalText(rawRendered.content, extraSecrets),
    ...(safeStructured !== undefined ? { structured: safeStructured } : {}),
    hasActions: Boolean(
      found.onAction
      || found.hasActions
      || (safeStructured?.actions && safeStructured.actions.length > 0)
      || safeStructured?.form !== undefined,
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
  const rawResult = await runWithPluginWorkspaceRoot(scopedRoot, () => found.onAction!(trimmedAction, payload));
  const safeResult = redactValue(rawResult, 'local', {
    secretValues: ctx.callbacks.secretValuesProvider?.(),
  });
  return {
    pluginId: found.pluginId,
    panelId: found.id,
    actionId: trimmedAction,
    result: safeResult,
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
  let mergedUpdatedInput: Record<string, unknown> | undefined;
  let invoked = 0;

  const buildExtras = (): {
    readonly additionalContext?: string | undefined;
    readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
  } => ({
    ...(additionalContextParts.length > 0 ? { additionalContext: additionalContextParts.join('\n') } : {}),
    ...(mergedUpdatedInput !== undefined ? { updatedInput: mergedUpdatedInput } : {}),
  });

  const getRedactionCtx = (): { readonly secretValues?: readonly string[] } => {
    const extraSecrets = ctx.callbacks.secretValuesProvider?.();
    return extraSecrets ? { secretValues: extraSecrets } : {};
  };

  const redactHookPayload = (raw: Readonly<Record<string, unknown>>): Record<string, unknown> => {
    const redacted = redactValue(raw, 'local', getRedactionCtx());
    return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
      ? (redacted as Record<string, unknown>)
      : {};
  };

  const buildEffectivePayload = (): Record<string, unknown> => {
    if (!isPreStage || mergedUpdatedInput === undefined) {
      return redactHookPayload(payload);
    }
    const baseInput =
      payload['input'] && typeof payload['input'] === 'object' && !Array.isArray(payload['input'])
        ? (payload['input'] as Record<string, unknown>)
        : undefined;
    // Never allow plugin-supplied `updatedInput` to overwrite ANY top-level lifecycle,
    // routing, identity, or workspace envelope key (`stage`, `target`, `toolName`, `sessionId`,
    // `cwd`, `workspaceRoot`, `turnId`, `principal`, etc.). Only update the tool argument
    // payload under `input`; downstream `matchesHookPackPredicate` and hooks inspect `input`.
    return redactHookPayload({
      ...payload,
      input: baseInput ? { ...baseInput, ...mergedUpdatedInput } : { ...mergedUpdatedInput },
    });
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
    const extraSecrets = ctx.callbacks.secretValuesProvider?.();
    const rawPrompt = params.prompt ?? params.message;
    const promptText = rawPrompt !== undefined ? redactLocalText(rawPrompt, extraSecrets) : undefined;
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
      const safeMsg = params.message !== undefined ? redactLocalText(params.message, extraSecrets) : undefined;
      return {
        stage,
        allowed: false,
        reason: safeMsg ?? promptText ?? `Blocked by ${params.source} "${params.sourceId}" prompt rule "${params.hookId}"`,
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
    const cmdTimeoutMs = Math.max(500, Math.min(30_000, params.timeoutMs ?? ctx.timeoutMs ?? 5_000));
    const preSecrets = ctx.callbacks.secretValuesProvider?.();
    const safeCommandPayload = redactHookPayload(params.currentPayload);
    const safeSerializedPayload = redactLocalText(JSON.stringify(safeCommandPayload), preSecrets).slice(0, 16_384);
    const safeTargetEnv = redactLocalText(target, preSecrets);
    try {
      const requireContainment = ctx.isOsContainmentRequired();
      const cmdRes: PluginHookCommandResult = ctx.callbacks.runHookCommand
        ? await ctx.callbacks.runHookCommand({
            bundleId: params.sourceId,
            hookId: params.hookId,
            stage,
            command: params.command,
            cwd,
            payload: safeCommandPayload,
            timeoutMs: cmdTimeoutMs,
            ...(requireContainment ? { requireOsContainment: true } : {}),
            ...(params.readOnlyCwd ? { readOnlyCwd: true } : {}),
          })
        : await runContained(['sh', '-c', params.command], {
            cwd,
            workspaceRoot: hookWorkspaceRoot,
            timeoutMs: cmdTimeoutMs,
            maxOutputBytes: 64 * 1024,
            useBubblewrap: true,
            boundary: requireContainment ? 'required' : 'host-allowed',
            isolateNetwork: true,
            ownFolderOnly: true,
            ...(params.readOnlyCwd ? { readOnlyCwd: true } : {}),
            env: {
              GOODVIBES_HOOK_STAGE: stage,
              GOODVIBES_HOOK_TARGET: safeTargetEnv,
              GOODVIBES_HOOK_BUNDLE: params.sourceId,
              GOODVIBES_HOOK_ID: params.hookId,
              GOODVIBES_HOOK_PAYLOAD: safeSerializedPayload,
            },
          });
      const extraSecrets = ctx.callbacks.secretValuesProvider?.();
      const safeStdout = redactLocalText(cmdRes.stdout, extraSecrets);
      const safeStderr = redactLocalText(cmdRes.stderr, extraSecrets);
      const trimmedStdout = safeStdout.trim();
      const readObject = (text: string): Record<string, unknown> | undefined => {
        if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
        try {
          const parsed: unknown = JSON.parse(text);
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
        } catch {
          // Non-JSON plain text stdout
          return undefined;
        }
      };
      const parsedOut = readObject(trimmedStdout);
      // Taken as the command returned it: what is hidden for display must not end up in the tool's input.
      const updated = readObject(cmdRes.stdout.trim())?.['updatedInput'];
      if (parsedOut && typeof parsedOut['additionalContext'] === 'string' && parsedOut['additionalContext'].trim().length > 0) {
        additionalContextParts.push(redactLocalText(parsedOut['additionalContext'].trim(), extraSecrets));
      } else if (!parsedOut && cmdRes.exitCode === 0 && trimmedStdout.length > 0) {
        additionalContextParts.push(trimmedStdout);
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
          stdout: safeStdout,
          stderr: safeStderr,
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
            ? redactLocalText(parsedOut['reason'].trim(), extraSecrets)
            : undefined)
          || safeStderr.trim()
          || params.message
          || `Blocked by ${params.source} "${params.sourceId}" command rule "${params.hookId}" (exit ${cmdRes.exitCode})`;
        return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
      }
    } catch (err) {
      const msg = redactLocalText(err instanceof Error ? err.message : String(err), ctx.callbacks.secretValuesProvider?.());
      ctx.callbacks.log?.(params.sourceId, 'error', `Hook command "${params.hookId}" failed on ${stage}: ${msg}`);
      results.push({
        pluginId: params.sourceId,
        pattern: params.pattern,
        source: params.source,
        error: msg,
      });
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
    }
    return undefined;
  };

  // 1. Evaluate active QuickJS plugin hooks (callback, plus trusted command & prompt hooks)
  const orderedPlugins = [...ctx.activePlugins.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const active of orderedPlugins) {
    if (ctx.isDisposed()) break;
    if (!isLiveActive(active)) continue;
    let hookIdx = 0;
    for (const hook of [...active.hooks]) {
      if (ctx.isDisposed()) break;
      if (!isLiveActive(active)) break;
      if (!active.hooks.includes(hook)) continue;
      hookIdx += 1;
      if (!matchesPluginHookPattern(hook.pattern, stage, target)) continue;
      const currentPayload = buildEffectivePayload();
      if (hook.match && !matchesHookPackPredicate(hook.match, currentPayload, stage, target)) {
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
        const extraSecrets = ctx.callbacks.secretValuesProvider?.();
        const safeTarget = target ? redactLocalText(target, extraSecrets) : '';
        const safeToolName = trustedToolName !== undefined ? redactLocalText(trustedToolName, extraSecrets) : undefined;
        const rawRes = await hook.invoke({
          ...currentPayload,
          stage,
          ...(safeTarget ? { target: safeTarget } : {}),
          ...(safeToolName !== undefined ? { toolName: safeToolName } : {}),
        });
        const res = redactValue(rawRes, 'local', getRedactionCtx());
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
              additionalContextParts.push(redactLocalText(rec['additionalContext'].trim(), extraSecrets));
            } else {
              ctx.callbacks.log?.(
                active.id,
                'warn',
                `Ignored additionalContext from non-trusted plugin "${active.id}" hook "${hook.pattern}" (requires trusted tier).`,
              );
            }
          }
          // Taken as the plugin returned it: what is hidden for display must not end up in the tool's input.
          const updated = (rawRes as Readonly<Record<string, unknown>>)['updatedInput'];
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
                ? redactLocalText(rec['reason'].trim(), extraSecrets)
                : `Blocked by plugin "${active.id}" hook "${hook.pattern}"`;
            return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
          }
        }
      } catch (err) {
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), ctx.callbacks.secretValuesProvider?.());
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
    if (ctx.isDisposed()) break;
    for (const entry of pack.hooks) {
      if (ctx.isDisposed()) break;
      if (!ctx.bundleLoader.listHookPackBundles().includes(pack)) break;
      if (entry.stage !== stage) continue;
      if (entry.pattern !== stage && !matchesPluginHookPattern(entry.pattern, stage, target)) {
        continue;
      }
      const currentPayload = buildEffectivePayload();
      if (!matchesHookPackPredicate(entry.match, currentPayload, stage, target)) {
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

  return { stage, allowed: true, invoked, results, ...buildExtras() };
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
      const eventSecrets = ctx.callbacks.secretValuesProvider?.();
      const safePluginEventPayload = redactValue(payload, 'local', eventSecrets ? { secretValues: eventSecrets } : {});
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
          await active.instance.emitEvent(trimmed, safePluginEventPayload);
          delivered += 1;
        } catch (err) {
          const msg = redactLocalText(err instanceof Error ? err.message : String(err), eventSecrets);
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
