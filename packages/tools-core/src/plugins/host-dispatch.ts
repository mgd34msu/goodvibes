import type { AsyncLocalStorage } from 'node:async_hooks';
import {
  firstChars,
  HOOK_ANSWER_TOO_LONG,
  hookContext,
  HookStoppedError,
  MAX_HOOK_ANSWER_BYTES,
  MAX_HOOK_VARIABLE_BYTES,
  pluginLogName,
} from '@goodvibes/contracts';
import { changeLeftOut, type RuleWarning } from '@goodvibes/policy';
import { parseJsonExactly } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir, runContained } from '@goodvibes/sandbox';
import { FORBIDDEN_DUMP_KEYS } from '../quickjs-values.ts';
import {
  isPluginHookStage,
  matchesHookPackPredicate,
  matchesPluginHookPattern,
  PLUGIN_HOOK_STAGES,
  type BundleActivationLoader,
  type PluginHookStage,
} from './bundle-activation.ts';
import { runForPlugin } from './host-calls.ts';
import { pluginFolders, type CommandBundleKind } from './plugin-folders.ts';
import {
  hearsOfEvent,
  isPluginEventEmissionAllowed,
  isPluginEventSubscriptionAllowed,
  LIMITED_PLUGIN_MEMORY_BYTES,
  normalizePluginCommandName,
  type PluginPanelRenderedOutput,
} from './sandbox-worker.ts';
import {
  MAX_PLUGIN_EVENT_DEPTH,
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

/** Whose hook it is, as a person reads it. */
const ofWhom = (source: 'plugin' | 'hook-pack', id: string): string => `the ${source === 'plugin' ? 'plugin' : 'hook pack'} "${id}"`;

const refusedWithoutReason = (source: 'plugin' | 'hook-pack', id: string): string => `A hook of ${ofWhom(source, id)} refused this without a reason.`;

/** A plugin or a hook pack goes, and what its hooks run with it. */
export function endHooks({ hookRuns }: Pick<PluginHostDispatchContext, 'hookRuns'>, owner: HookOwner): void {
  for (const [run, its] of hookRuns) if (its === owner) run.abort(new Error('It was turned off or loaded again'));
}

export interface PluginHostDispatchContext {
  /** The folder `ecosystem` in GoodVibes' data. */
  readonly ecosystemDir: string;
  readonly activePlugins: Map<string, ActivePluginRecord>;
  readonly bundleLoader: BundleActivationLoader;
  readonly callbacks: PluginRuntimeHostCallbacks;
  readonly hostEventListeners: Map<string, Set<PluginHostEventListener>>;
  /** The hooks that run, each with the plugin or the hook pack it belongs to. */
  readonly hookRuns: Map<AbortController, HookOwner>;
  readonly eventDepthStore: AsyncLocalStorage<number>;
  readonly workspaceRoot?: string | undefined;
  readonly getWorkspaceRootFn?: (() => string) | undefined;
  readonly resolveSessionWorkspaceRootFn?: ((sessionId: string) => string | undefined) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly isDisposed: () => boolean;
  readonly isOsContainmentRequired: () => boolean;
  readonly getEffectiveWorkspaceRoot: () => string;
}

const panelKeyOf = ({ pluginId, id }: PluginRuntimePanelRegistration): string => `${pluginId}:${id}`;

/**
 * The panel called `plugin:panel`, or only `panel` when a single plugin has one of that name. Capital letters matter
 * only between two that differ in nothing else.
 */
export function panelNamed(
  panels: Iterable<PluginRuntimePanelRegistration>,
  name: string,
): PluginRuntimePanelRegistration | undefined {
  const wanted = name.trim();
  const nameOf = wanted.includes(':') ? panelKeyOf : ({ id }: PluginRuntimePanelRegistration) => id;
  const alike = [...panels].filter((panel) => nameOf(panel).toLowerCase() === wanted.toLowerCase());
  const same = alike.filter((panel) => nameOf(panel) === wanted);
  const [found, ...others] = same.length > 0 ? same : alike;
  if (found && others.length > 0) {
    throw new Error(`More than one plugin has a panel called "${wanted}". Name the plugin too: ${[found, ...others].map(panelKeyOf).join(', ')}.`);
  }
  return found;
}

const livePanel = (ctx: PluginHostDispatchContext, name: string): PluginRuntimePanelRegistration | undefined =>
  panelNamed([...ctx.activePlugins.values()].filter(isLiveActive).flatMap(({ panels }) => panels), name);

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
  const found = livePanel(ctx, panelId);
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
  const found = livePanel(ctx, panelId);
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

/** Whether a plugin has something to say at this stage, or may have, depending on what it is about. */
export function hasPluginHooks(ctx: PluginHostDispatchContext, stage: PluginHookStage, target: string): boolean {
  const isOne = (pattern: string): boolean => pattern === stage || matchesPluginHookPattern(pattern, stage, target);
  return [...ctx.activePlugins.values()].some((active) => isLiveActive(active) && active.hooks.some(({ pattern }) => isOne(pattern)))
    || ctx.bundleLoader.listHookPackBundles().some(({ hooks }) => hooks.some((entry) => entry.stage === stage && isOne(entry.pattern)));
}

export async function runPluginHooks(
  ctx: PluginHostDispatchContext,
  stage: PluginHookStage,
  payload: Readonly<Record<string, unknown>> = {},
  /** Ends what runs, and nothing more is started. */
  signal?: AbortSignal,
  /** The name of the program that makes the call, when it takes no other one for it. */
  takesNoChange?: string,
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
  const warn = (warning: RuleWarning): void => {
    if (sessionId !== undefined) ctx.callbacks.onHookWarning?.(sessionId, warning);
    else warnings.push(warning);
  };
  const note = (source: CommandBundleKind, ownerId: string, level: string, text: string): void =>
    ctx.callbacks.log?.(pluginLogName(ownerId, source), level, text);
  /** What a hook that lets things go on warns of or writes into the log. */
  const say = (source: CommandBundleKind, ownerId: string, hookId: string, how: string | undefined, text: unknown): void => {
    const said = typeof text === 'string' ? text.trim() : '';
    if (how === 'warn') {
      const warning = said || `Its hook "${hookId}" warns without saying why.`;
      note(source, ownerId, 'warn', warning);
      warn({ id: `${ownerId}_${hookId}`, text: `${ownerId}: ${warning}` });
    } else if (how === 'log') {
      note(source, ownerId, 'info', said || `Its hook "${hookId}" ran on ${stage}${target ? ` for ${target}` : ''}.`);
    }
  };
  let mergedUpdatedInput: Record<string, unknown> | undefined;
  const change = (source: CommandBundleKind, pluginId: string, hookId: string, updated: object): void => {
    const notTaken = Object.keys(updated).filter((name) => FORBIDDEN_DUMP_KEYS.has(name));
    if (notTaken.length > 0) note(source, pluginId, 'warn', `Its hook "${hookId}" can't change ${notTaken.join(', ')}: no argument can have that name.`);
    const made: Record<string, unknown> = Object.fromEntries(Object.entries(updated).filter(([name]) => !FORBIDDEN_DUMP_KEYS.has(name)));
    if (Object.keys(made).length === 0) return;
    const input = payload['input'] && typeof payload['input'] === 'object' ? { ...payload['input'] } : undefined;
    const leftOut = takesNoChange && changeLeftOut(takesNoChange, { id: pluginId, name: `The plugin “${pluginId}”` }, input, made);
    if (leftOut) warn(leftOut);
    else mergedUpdatedInput = { ...mergedUpdatedInput, ...made };
  };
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
    // payload under `input`, which downstream `matchesHookPackPredicate` and hooks inspect,
    // and the message a reply is for, which stands under `prompt`.
    const { prompt } = mergedUpdatedInput;
    return {
      ...payload,
      ...(typeof payload['prompt'] === 'string' && typeof prompt === 'string' && prompt.trim() ? { prompt } : {}),
      input: baseInput ? { ...baseInput, ...mergedUpdatedInput } : { ...mergedUpdatedInput },
    };
  };

  /** What a hook runs ends with its `signal`: when the user stops it, when the reply is stopped, or when the plugin goes. */
  const startHook = (source: 'plugin' | 'hook-pack', name: string): { readonly signal: AbortSignal; readonly end: () => void } => {
    const stopped = new AbortController();
    const ending = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
    ctx.hookRuns.set(stopped, `${source}:${name}`);
    const ended = ctx.callbacks.onHookRun?.({ name, stage, target, sessionId, stop: () => stopped.abort(new HookStoppedError()) });
    return {
      signal: ending,
      end: () => {
        ctx.hookRuns.delete(stopped);
        ended?.(ending.aborted);
      },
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
        reason: params.message ?? promptText ?? refusedWithoutReason(params.source, params.sourceId),
        invoked,
        results,
        ...buildExtras(),
      };
    }
    say(params.source, params.sourceId, params.hookId, params.action, params.message);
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
      note(params.source, params.sourceId, 'error', errMsg);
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
      note(params.source, params.sourceId, 'warn', msg);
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
    const run = startHook(params.source, params.sourceId);
    try {
      const nrCheck = await ctx.callbacks.checkNeverRun?.(params.command, cwd, run.signal);
      run.signal.throwIfAborted();
      const nrBlocked = typeof nrCheck === 'string' ? nrCheck.trim().length > 0 : Boolean(nrCheck?.blocked);
      if (nrBlocked) {
        const nrReason =
          typeof nrCheck === 'string'
            ? nrCheck.trim()
            : (nrCheck?.reason?.trim() || `A hook of ${ofWhom(params.source, params.sourceId)} has a command that is never run.`);
        note(params.source, params.sourceId, 'warn', nrReason);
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
            signal: run.signal,
            ...(requireContainment ? { requireOsContainment: true } : {}),
            ...(params.readOnlyCwd ? { readOnlyCwd: true } : {}),
          })
        : await runContained(['sh', '-c', params.command], {
            cwd,
            workspaceRoot: hookWorkspaceRoot,
            input,
            timeoutMs: params.timeoutMs,
            signal: run.signal,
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
      if (cmdRes.aborted) throw run.signal.reason;
      if (cmdRes.truncated && isPreStage) {
        const reason = `${HOOK_ANSWER_TOO_LONG}. It belongs to ${ofWhom(params.source, params.sourceId)}.`;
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
      if (isPreStage && updated && typeof updated === 'object' && !Array.isArray(updated)) change(params.source, params.sourceId, params.hookId, updated);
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
      const isRefusal = isPreStage && (jsonDenied || cmdRes.exitCode === 2);
      if (!isRefusal && (cmdRes.timedOut || cmdRes.exitCode !== 0)) {
        const how = cmdRes.timedOut ? 'It ran out of its time' : `It ended with ${cmdRes.exitCode}`;
        const wrote = firstChars(cmdRes.stderr.trim(), 300);
        note(params.source, params.sourceId, 'error', `Hook command "${params.hookId}" failed on ${stage}: ${how}${wrote ? `: ${wrote}` : '.'}`);
      }
      const ownReason = typeof parsedOut?.['reason'] === 'string' ? parsedOut['reason'].trim() : '';
      if (isPreStage && (jsonDenied || exitDenied)) {
        const reason =
          ownReason
          || hookContext(cmdRes.stderr.trim())
          || params.message
          || (cmdRes.timedOut ? `A hook of ${ofWhom(params.source, params.sourceId)} took too long to answer.` : refusedWithoutReason(params.source, params.sourceId));
        return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
      }
      say(params.source, params.sourceId, params.hookId, parsedOut?.['decision'] === 'warn' ? 'warn' : params.action, ownReason || params.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      note(params.source, params.sourceId, 'error', `Hook command "${params.hookId}" failed on ${stage}: ${msg}`);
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
          reason: `A hook of ${ofWhom(params.source, params.sourceId)} failed: ${msg}`,
          invoked,
          results,
          ...buildExtras(),
        };
      }
    } finally {
      run.end();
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
      if (hook.match && !await matchesHookPackPredicate(hook.match, currentPayload, stage, target, attachedFolders, signal)) {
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

      const run = startHook('plugin', active.id);
      try {
        const res = await runForPlugin(run.signal, () => hook.invoke({
          ...currentPayload,
          stage,
          ...(target ? { target } : {}),
          ...(trustedToolName !== undefined ? { toolName: trustedToolName } : {}),
        }));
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
              change('plugin', active.id, `${hook.pattern}#${hookIdx}`, updated);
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
                : refusedWithoutReason('plugin', active.id);
            return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
          }
          if (rec['decision'] === 'warn') say('plugin', active.id, `${hook.pattern}#${hookIdx}`, 'warn', rec['reason']);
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
        if (isPreStage && err instanceof HookStoppedError) return { stage, allowed: false, reason: msg, invoked, results, ...buildExtras() };
      } finally {
        run.end();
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
      if (!await matchesHookPackPredicate(entry.match, currentPayload, stage, target, attachedFolders, signal)) {
        continue;
      }
      invoked += 1;

      if (entry.type === 'prompt') {
        if (pack.trustTier !== 'trusted') {
          const msg = `Prompt hook "${entry.id}" from hook-pack "${pack.id}" requires trusted tier.`;
          note('hook-pack', pack.id, 'warn', msg);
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
          note('hook-pack', pack.id, 'warn', msg);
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
          reason: entry.message ?? refusedWithoutReason('hook-pack', pack.id),
          invoked,
          results,
          ...buildExtras(),
        };
      }
      const warns = entry.type === 'warn' || entry.action === 'warn';
      say('hook-pack', pack.id, entry.id, warns ? 'warn' : entry.type === 'log' ? 'log' : entry.action, entry.message);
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
): { readonly inheritedDepth: number } {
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
  return { inheritedDepth: nextDepth };
}

export async function emitPluginEvent(
  ctx: PluginHostDispatchContext,
  eventName: string,
  payload?: unknown,
  sourcePluginId = 'host',
  internalOpts?: {
    readonly inheritedDepth?: number | undefined;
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

  /** Gives it to a plugin that listens. Tells why the plugin couldn't take it. */
  const giveTo = async ({ id, instance, events, unloadState }: ActivePluginRecord): Promise<string | undefined> => {
    const problem = (level: string, reason: string): string => {
      ctx.callbacks.log?.(id, level, reason);
      return reason;
    };
    try {
      const outcome = await events.give(effectiveDepth, payload, async () => {
        if (unloadState.unloaded) return;
        await instance.emitEvent(trimmed, payload);
      });
      if (outcome === 'given') return undefined;
      const room = LIMITED_PLUGIN_MEMORY_BYTES / 1024 / 1024;
      return problem('warn', `Plugin "${id}" is ${room} MB behind with its events, so it doesn't hear of "${trimmed}".`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      problem('error', `Event "${trimmed}" listener error: ${reason}`);
      return reason;
    }
  };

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

      const listening = [...ctx.activePlugins.values()].sort((a, b) => a.id.localeCompare(b.id)).filter((active) => {
        if (active.unloadState.unloaded || active.instance.disposed) return false;
        // Never re-deliver a plugin's own emitted event back into the emitting plugin
        if (!isSystemSource && active.id === sourcePluginId) return false;
        const grantedSet = new Set<string>(active.instance.grantedCapabilities);
        return isPluginEventSubscriptionAllowed(trimmed, active.trustTier, grantedSet).allowed
          && active.eventSubscriptions.some((s) => hearsOfEvent(s.eventName, trimmed));
      });
      // All at the same time: what one of them does with it can take as long as it likes
      for (const problem of await Promise.all(listening.map(giveTo))) {
        if (problem === undefined) delivered += 1;
        else errors.push(problem);
      }
    }),
  );

  return {
    eventName: trimmed,
    sourcePluginId,
    delivered,
    dropped: false,
    errors,
  };
}
