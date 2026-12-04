import type { HookDispatchOptions, HookWorkAdmission, TurnHookOwner } from './turn-ownership.js';
import { hookTimeoutSeconds, joinHookWithin, type HookExecutionOptions } from './execution.js';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname } from 'path';
import type { HookDefinition, HookChain, HookEvent, HookEventPath, HookResult, HookType } from './types.js';
import { matchesEventPath, matchesMatcher } from './matcher.js';
import { getHookPointContract, hookPatternProblem, patternReachesDecisionPoint } from './contracts.js';
import { withHookWorkObserver } from './live-work.js';
import { HookActivityTracker } from './activity.js';
import { logger } from '../utils/logger.js';
import { withCostOriginAsync } from '../runtime/cost/cost-origin.js';
import type { HooksConfig } from './types.js';
import type { AgentManager } from '../tools/agent/index.js';
import type { ToolLLM } from '../config/tool-llm.js';
import * as commandRunner from './runners/command.js';
import * as promptRunner from './runners/prompt.js';
import * as agentRunner from './runners/agent.js';
import * as httpRunner from './runners/http.js';
import * as tsRunner from './runners/typescript.js';
import { ChainEngine, DECISION_RANK } from './chain-engine.js';
import { fireHookActions } from '../workflow/hook-action-executor.js';
import { guardExecCommand } from '../tools/exec/ast-guard.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/index.js';
import type { HookActionManagerLike } from '../workflow/hook-action-executor.js';
import { summarizeError } from '../utils/error-display.js';
import { requireStopped } from '../utils/owned-work.js';

export type HookRunnerDeps = {
  readonly agentManager?: Pick<AgentManager, 'spawnOwned'> | undefined;
  readonly toolLLM?: Pick<ToolLLM, 'chat'> | undefined;
  readonly projectRoot?: string | undefined;
};

const VALID_HOOK_DECISIONS: ReadonlySet<string> = new Set(['allow', 'deny', 'ask']);

function runHook(
  hook: HookDefinition,
  event: HookEvent,
  deps: HookRunnerDeps,
  hooksBaseDirectory: string | null,
  execution?: HookExecutionOptions,
  strictJson = false,
): Promise<HookResult> {
  switch (hook.type) {
    // In the project the hooks file belongs to: a daemon's dispatcher for one project runs its hooks there.
    case 'command': return commandRunner.run(hook, event, execution, deps.projectRoot, strictJson);
    case 'prompt': return promptRunner.run(hook, event, deps.toolLLM ?? null, execution, strictJson);
    case 'agent':
      if (!deps.agentManager) {
        return Promise.resolve({ ok: false, error: 'agent hook runner is not configured in this runtime', ...(execution === undefined ? {} : { code: 'OWNED_AGENT_EXECUTION_UNSUPPORTED' as const }) });
      }
      return agentRunner.run(hook, event, deps.agentManager, execution);
    case 'http': return httpRunner.run(hook, event, execution, strictJson);
    case 'ts': {
      const projectRoot = deps.projectRoot ?? hooksBaseDirectory;
      if (!projectRoot) {
        return Promise.resolve({ ok: false, error: 'ts hook runner requires an explicit project root' });
      }
      return tsRunner.run(hook, event, projectRoot, execution);
    }
    case 'callback': {
      if (typeof hook.handler !== 'function') {
        return Promise.resolve({ ok: false, error: 'callback hook missing "handler" function' });
      }
      if (execution?.signal?.aborted) {
        return Promise.resolve({ ok: false, error: 'callback hook cancelled' });
      }
      const handler = hook.handler;
      return Promise.resolve()
        .then((): unknown => (execution !== undefined ? handler(event, execution) : handler(event)))
        .then((res: unknown): HookResult => {
          if (execution?.signal?.aborted) {
            return { ok: false, error: 'callback hook cancelled' };
          }
          if (res === undefined) return { ok: true };
          if (typeof res !== 'object' || res === null || Array.isArray(res)) {
            return strictJson ? { ok: false, error: 'invalid hook JSON response' } : { ok: true };
          }
          const rec = res as Record<string, unknown>;
          const decisionInvalid = rec['decision'] !== undefined
            && (typeof rec['decision'] !== 'string' || !VALID_HOOK_DECISIONS.has(rec['decision']));
          if (decisionInvalid && strictJson) {
            return { ok: false, error: 'invalid hook JSON response' };
          }
          if (rec['ok'] !== undefined && typeof rec['ok'] !== 'boolean' && strictJson) {
            return { ok: false, error: 'invalid hook JSON response' };
          }
          const normalized: HookResult = {
            ...(res as HookResult),
            ok: typeof rec['ok'] === 'boolean' ? rec['ok'] : true,
          };
          if (decisionInvalid) delete normalized.decision;
          return normalized;
        })
        .catch((err: unknown): HookResult => ({ ok: false, error: summarizeError(err) }));
    }
    default:
      return Promise.resolve({ ok: false, error: `unknown hook type: ${(hook as HookDefinition).type}` });
  }
}

/**
 * Why a hooks file must not be loaded, or null. Hook commands run with this
 * process's privileges, so a file any local user can rewrite, or one owned by
 * a user other than this one (or root), is refused rather than executed.
 * Non-ENOENT stat errors fail closed so permission checks cannot be bypassed.
 */
export function hooksFileRefusal(filePath: string): string | null {
  if (process.platform === 'win32') return null;
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(filePath);
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return null;
    const message = summarizeError(err);
    logger.warn('HookDispatcher: failed to inspect hooks.json permissions; refusing load', {
      filePath,
      error: message,
    });
    return `its permissions could not be inspected (${message})`;
  }
  if ((st.mode & 0o002) !== 0) return 'it is writable by every user on this machine; remove that permission (chmod o-w) and reload';
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid && st.uid !== 0) return `it is owned by another user (uid ${st.uid}); take ownership of it and reload`;
  return null;
}

const VALID_HOOK_TYPES = new Set(['command', 'prompt', 'agent', 'http', 'ts']);

/**
 * What is wrong with a hook definition, or null when it is accepted.
 * With `pattern`, the key it is listed under, the key must be able
 * to fire (see hookPatternProblem) and an optional `match` must equal it: the
 * key is the only thing that decides which events the hook runs on.
 * Programmatic callers (such as PluginAPI.registerHook) may pass
 * `{ allowCallback: true }` to also allow `'callback'` hooks with a `handler` function.
 */
export function hookDefinitionProblem(
  def: unknown,
  pattern?: string,
  options?: { readonly allowCallback?: boolean | undefined },
): string | null {
  if (pattern !== undefined) {
    const keyProblem = hookPatternProblem(pattern);
    if (keyProblem !== null) return keyProblem;
  }
  if (typeof def !== 'object' || def === null || Array.isArray(def)) return 'hook definition must be an object';
  const d = def as Record<string, unknown>;
  const allowCallback = options?.allowCallback === true;
  const validType = typeof d.type === 'string' && (VALID_HOOK_TYPES.has(d.type) || (allowCallback && d.type === 'callback'));
  if (!validType) return 'hook is missing a valid "type" field';
  switch (d.type) {
    case 'command':
      if (typeof d.command !== 'string' || d.command.trim().length === 0) return 'command hook is missing a non-empty "command" field';
      break;
    case 'http':
      if (typeof d.url !== 'string' || d.url.trim().length === 0) return 'http hook is missing a non-empty "url" field';
      break;
    case 'ts':
      if (typeof d.path !== 'string' || d.path.trim().length === 0) return 'ts hook is missing a non-empty "path" field';
      break;
    case 'prompt':
    case 'agent':
      if (typeof d.prompt !== 'string' || d.prompt.trim().length === 0) return `${d.type} hook is missing a non-empty "prompt" field`;
      break;
    case 'callback':
      if (typeof d.handler !== 'function') return 'callback hook is missing a "handler" function';
      break;
  }
  if (d.match !== undefined && typeof d.match !== 'string') return 'hook "match" must be a string when present';
  if (pattern !== undefined && typeof d.match === 'string' && d.match !== pattern) {
    return `hook "match" is "${d.match}" but it is listed under "${pattern}", which decides when it fires; move it under "${d.match}" or remove "match"`;
  }
  if (d.timeout !== undefined && (typeof d.timeout !== 'number' || !Number.isFinite(d.timeout) || d.timeout < 0)) {
    return 'hook "timeout" must be a number of seconds, 0 or more';
  }
  if (d.timeout === 0 && d.async !== true) {
    return 'hook "timeout" is 0 (no deadline), which only a background hook may have; give it a timeout in seconds or, at a point that does not wait for its hooks, set "async": true';
  }
  if (d.async === true && pattern !== undefined && patternReachesDecisionPoint(pattern)) {
    return `hook is "async" but "${pattern}" is a point that waits for its hooks to deny, ask or rewrite the call; a background hook's answer would be discarded, so remove "async" (an observer belongs under a Post or Fail point)`;
  }
  return null;
}

/** An entry of a hooks file that a load left out: a stable key (file, entry and reason) and the sentence for the owner. */
export interface HookLoadRefusal {
  readonly key: string;
  readonly text: string;
}

/** What is wrong with a chain read from a file, or null when it is accepted. */
export function chainProblem(chain: unknown): string | null {
  if (typeof chain !== 'object' || chain === null || Array.isArray(chain)) return 'chain entry must be an object';
  const c = chain as Record<string, unknown>;
  if (typeof c.name !== 'string' || c.name.trim().length === 0) return 'chain is missing its "name" field';
  if (!Array.isArray(c.steps) || c.steps.length === 0) return `chain "${c.name}" is missing a non-empty "steps" array`;
  for (let i = 0; i < c.steps.length; i++) {
    const step = c.steps[i];
    if (typeof step !== 'object' || step === null || Array.isArray(step)) {
      return `chain "${c.name}" step ${i + 1} must be an object`;
    }
    const stepMatch = (step as Record<string, unknown>).match;
    if (typeof stepMatch !== 'string' || stepMatch.trim().length === 0) {
      return `chain "${c.name}" step ${i + 1} is missing its "match" field`;
    }
    const stepPatternError = hookPatternProblem(stepMatch);
    if (stepPatternError !== null) {
      return `chain "${c.name}" step ${i + 1}: ${stepPatternError}`;
    }
  }
  if (typeof c.action !== 'object' || c.action === null || Array.isArray(c.action)) return `chain "${c.name}" is missing its "action" object`;
  const action = c.action as Record<string, unknown>;
  if (typeof action.match !== 'string' || action.match.trim().length === 0) return `chain "${c.name}" action is missing its "match" field`;
  const actionError = hookDefinitionProblem(action, action.match);
  if (actionError !== null) return `chain "${c.name}" action: ${actionError}`;
  return null;
}

export class HookDispatcher {
  private hooks = new Map<string, HookDefinition[]>();
  private chains: HookChain[] = [];
  /** Hooks and chains that came from a hooks file, so a reload replaces only those. */
  private readonly loadedHooks = new WeakSet<HookDefinition>();
  private readonly loadedChains = new WeakSet<HookChain>();
  /**
   * Once hooks from a hooks file that have run, keyed by their key in the file
   * and the entry's text, so a reload does not arm them again while an edited
   * entry is armed afresh. Held for this run only.
   */
  private readonly spentOnce = new Set<string>();
  /** The spent-once key of each once hook loaded from a file, taken from the entry as it was read. */
  private readonly onceKeys = new WeakMap<HookDefinition, string>();
  /** True while hooks or chains loaded from a hooks file are registered. */
  private holdsFileHooks = false;
  /** Run before a dispatch while hooks from a file are registered; see {@link setLoadedHooksCheck}. */
  private loadedHooksCheck: (() => Promise<void>) | null = null;
  /** What the current or last {@link loadFromFile} left out of the file. */
  private loadRefusals: HookLoadRefusal[] = [];
  private loadRefusalSink: ((filePath: string, refusals: readonly HookLoadRefusal[]) => void) | null = null;
  private readonly chainEngine: ChainEngine;
  private hookActions: HookActionManagerLike | null = null;
  private hooksBaseDirectory: string | null = null;
  private readonly runnerDeps: HookRunnerDeps;
  private readonly activityTracker: HookActivityTracker;
  private activeInvocations = 0;
  private readonly activityListeners = new Set<() => void>();

  constructor(runnerDeps: HookRunnerDeps = {}, activityTracker: HookActivityTracker = new HookActivityTracker()) {
    this.runnerDeps = runnerDeps;
    this.activityTracker = activityTracker;
    // A chain's action runs through the runner directly, never back through
    // fire(): its event path is the action's own and would otherwise feed the
    // chain that just completed.
    this.chainEngine = new ChainEngine(this, (chain, event) => this.runChainAction(chain, event));
  }

  /** Actual runner lifetimes, including detached asynchronous hooks. */
  get activeInvocationCount(): number { return this.activeInvocations; }

  onActivity(listener: () => void): () => void {
    this.activityListeners.add(listener);
    this.notifyActivity(listener);
    return () => { this.activityListeners.delete(listener); };
  }

  private notifyActivity(listener?: () => void): void {
    for (const observer of listener ? [listener] : [...this.activityListeners]) {
      try { observer(); } catch { /* Observation never changes hook execution. */ }
    }
  }

  private async runTrackedHook(hook: HookDefinition, event: HookEvent, execution?: HookExecutionOptions, strictJson = false): Promise<HookResult> {
    this.activeInvocations++;
    this.notifyActivity();
    let outstanding = 1, settled = false;
    const release = () => {
      if (--outstanding === 0) { settled = true; this.activeInvocations--; this.notifyActivity(); }
    };
    const retain = (work: Promise<unknown>) => { if (!settled) { outstanding++; void work.then(release, release); } };
    try {
      const work = withHookWorkObserver(retain, () => runHook(hook, event, this.runnerDeps, this.hooksBaseDirectory, execution, strictJson));
      // A run left behind past its deadline and grace still counts as active until it really ends.
      retain(work);
      const result = await joinHookWithin(work, { name: hook.name ?? hook.type, timeoutSeconds: hookTimeoutSeconds(hook, hook.type), signal: execution?.signal });
      if (strictJson && result.decision !== undefined && !(result.decision in DECISION_RANK)) {
        return { ok: false, error: 'invalid hook JSON response' };
      }
      return result;
    }
    finally { release(); }
  }

  /**
   * Attach the workflow tool's hook actions so hook events start the matching
   * ones. The manager's commands are admitted against the exec tool's command
   * guard (with `featureFlags` for its AST setting) once, when a hook action or
   * schedule is added; a fire runs the admitted argv. Returns a disposer that
   * detaches the manager and kills that manager's actions still running; other
   * runtimes' actions are left alone.
   */
  setHookActions(tm: HookActionManagerLike | null, featureFlags?: Pick<FeatureFlagManager, 'isEnabled'>): () => Promise<void> {
    this.hookActions = tm;
    tm?.commands.setCommandGuard(async (command) => {
      const guard = await guardExecCommand(command, featureFlags ?? null);
      return guard.allowed ? undefined : (guard.denialMessage ?? 'Command refused by the command guard.');
    });
    // Resolves once the manager's running actions have exited; rejects naming any that could not be ended.
    return async () => {
      if (this.hookActions === tm) this.hookActions = null;
      if (tm) requireStopped('Hook actions', await tm.commands.stop('hook-action'));
    };
  }

  /**
   * A check every dispatch awaits first while hooks loaded from a file are
   * registered, so the hooks file's owner can withdraw them before they run
   * (a workspace restricted from another process). Null removes it.
   */
  setLoadedHooksCheck(check: (() => Promise<void>) | null): void {
    this.loadedHooksCheck = check;
  }

  /** Run before every dispatch: reads the hooks file again first when it changed since it was loaded. */
  private hooksFileFreshness: (() => Promise<void>) | null = null;

  /**
   * A check every dispatch awaits first, whether or not hooks from a file are
   * loaded, so a hooks file edited by hand (or created) since it was loaded is
   * read again before any hook fires. Null removes it.
   */
  setHooksFileFreshnessCheck(check: (() => Promise<void>) | null): void {
    this.hooksFileFreshness = check;
  }

  /**
   * Receives, after every {@link loadFromFile}, each entry of the file that was
   * not loaded (empty when all were), so the owner is told what was left out.
   * Null removes it.
   */
  setLoadRefusalSink(sink: ((filePath: string, refusals: readonly HookLoadRefusal[]) => void) | null): void {
    this.loadRefusalSink = sink;
  }

  /** Load hooks from hooks.json file */
  loadFromFile(filePath: string): void {
    this.loadRefusals = [];
    try {
      this.loadEntriesFromFile(filePath);
    } finally {
      try { this.loadRefusalSink?.(filePath, this.loadRefusals); } catch (error) {
        logger.warn('HookDispatcher: the entries left out of the hooks file could not be reported', { filePath, error: summarizeError(error) });
      }
    }
  }

  private loadEntriesFromFile(filePath: string): void {
    this.hooksBaseDirectory = dirname(filePath);
    // No hooks file is the normal state for most installs, skip quietly
    // instead of emitting a WARN (permission probe) + ERROR (read) pair on
    // every startup for a file that was never created.
    if (!existsSync(filePath)) {
      logger.debug('HookDispatcher: no hooks file present, skipping load', { filePath });
      return;
    }
    try {
      const refusal = hooksFileRefusal(filePath);
      if (refusal !== null) {
        logger.warn(`HookDispatcher: hooks file not loaded because ${refusal}`, { filePath });
        this.loadRefusals.push({ key: `${filePath}:file:${refusal}`, text: `The hooks file ${filePath} was not loaded because ${refusal}. Fix the file; none of its hooks run until then.` });
        return;
      }

      const raw = readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      // Validate and load hooks
      if (parsed.hooks !== undefined) {
        if (typeof parsed.hooks !== 'object' || parsed.hooks === null || Array.isArray(parsed.hooks)) {
          logger.info('HookDispatcher: hooks.json "hooks" field must be an object, skipping', { filePath });
        } else {
          for (const [pattern, defs] of Object.entries(parsed.hooks as Record<string, unknown>)) {
            if (!Array.isArray(defs)) {
              this.refuseLoadedHook(filePath, pattern, undefined, 'the value must be an array of hook definitions');
              continue;
            }
            for (const def of defs as unknown[]) {
              const problem = hookDefinitionProblem(def, pattern);
              if (problem !== null) {
                this.refuseLoadedHook(filePath, pattern, def, problem);
                continue;
              }
              const loaded = def as HookDefinition;
              if (loaded.once) {
                const onceKey = `${pattern}\u0000${JSON.stringify(def)}`;
                if (this.spentOnce.has(onceKey)) {
                  logger.debug('HookDispatcher: once hook already ran in this run, not armed again', { filePath, pattern, hook: loaded.name });
                  continue;
                }
                this.onceKeys.set(loaded, onceKey);
              }
              this.register(pattern, loaded);
              this.loadedHooks.add(loaded);
              this.holdsFileHooks = true;
            }
          }
        }
      }

      // Validate and load chains
      if (parsed.chains !== undefined) {
        if (!Array.isArray(parsed.chains)) {
          logger.info('HookDispatcher: hooks.json "chains" field must be an array, skipping', { filePath });
        } else {
          for (const chain of parsed.chains as unknown[]) {
            const problem = chainProblem(chain);
            if (problem !== null) {
              logger.info(`HookDispatcher: ${problem}, skipping`, { filePath });
              this.refuseLoadedChain(filePath, chain, problem);
              continue;
            }
            const loaded = chain as HookChain;
            const refused = this.chainRegistrationProblem(loaded);
            if (refused === null) {
              this.loadedChains.add(loaded);
              this.holdsFileHooks = true;
            } else {
              this.refuseLoadedChain(filePath, chain, refused);
            }
          }
        }
      }
    } catch (err) {
      logger.error('HookDispatcher: failed to load hooks file', {
        filePath,
        error: summarizeError(err),
      });
    }
  }

  /**
   * A hooks-file entry that was not loaded: logged at warn and listed in the
   * hook activity, so a hook the owner believes is active is not silently absent.
   */
  private refuseLoadedHook(filePath: string, pattern: string, def: unknown, reason: string): void {
    logger.warn(`HookDispatcher: hook under "${pattern}" not loaded because ${reason}`, { filePath, pattern });
    const fields = typeof def === 'object' && def !== null ? def as Record<string, unknown> : {};
    const named = typeof fields.name === 'string' && fields.name.length > 0 ? ` "${fields.name}"` : '';
    this.loadRefusals.push({
      key: `${filePath}:hook:${pattern}:${named}:${reason}`,
      text: `The hook${named} under "${pattern}" in ${filePath} was not loaded: ${reason}. Change that entry; the file is left as it is, and every other hook in it loads.`,
    });
    const hookType = typeof fields.type === 'string' && VALID_HOOK_TYPES.has(fields.type) ? fields.type as HookType : 'command';
    this.activityTracker.record({
      path: pattern as HookEventPath,
      phase: 'Lifecycle',
      category: 'config',
      specific: 'hooks-load',
      sessionId: '',
      timestamp: Date.now(),
      payload: { filePath },
    }, {
      pattern,
      hookName: typeof fields.name === 'string' ? fields.name : undefined,
      hookType,
      result: { ok: false, error: `not loaded from ${filePath}: ${reason}` },
      durationMs: 0,
      async: false,
    });
  }

  /** Register a hook programmatically. Deduplicates by (eventPattern, name) when named so reloads never leave duplicate listeners. */
  register(eventPattern: string, hook: HookDefinition): void {
    if (hook.async === true && patternReachesDecisionPoint(eventPattern)) {
      throw new Error(`hook is "async" but "${eventPattern}" is a point that waits for its hooks to deny, ask or rewrite the call; a background hook's answer would be discarded, so remove "async" (an observer belongs under a Post or Fail point)`);
    }
    const existing = this.hooks.get(eventPattern);
    if (existing) {
      if (hook.name) {
        for (let i = existing.length - 1; i >= 0; i--) {
          if (existing[i]?.name === hook.name) existing.splice(i, 1);
        }
      }
      existing.push(hook);
    } else {
      this.hooks.set(eventPattern, [hook]);
    }
  }

  /** Atomically replace all file-loaded hooks from a hooks.json path without touching programmatic or plugin hooks. */
  reloadFromFile(filePath: string): void {
    this.clearLoaded();
    this.loadFromFile(filePath);
  }

  /**
   * Register a chain programmatically. Returns false, and logs why, when a
   * chain of that name is already registered: chains are tracked by name.
   */
  registerChain(chain: HookChain): boolean {
    return this.chainRegistrationProblem(chain) === null;
  }

  /** {@link registerChain}, giving why a chain was not registered (null when it was). */
  private chainRegistrationProblem(chain: HookChain): string | null {
    try {
      this.chainEngine.register(chain);
    } catch (err) {
      logger.warn('HookDispatcher: chain not registered', { chain: chain.name, error: summarizeError(err) });
      return summarizeError(err);
    }
    this.chains.push(chain);
    return null;
  }

  /** A hooks-file chain that was not registered, kept for the owner's notice. */
  private refuseLoadedChain(filePath: string, chain: unknown, reason: string): void {
    const name = typeof chain === 'object' && chain !== null && 'name' in chain && typeof chain.name === 'string' && chain.name.length > 0 ? ` "${chain.name}"` : '';
    this.loadRefusals.push({
      key: `${filePath}:chain:${name}:${reason}`,
      text: `The hook chain${name} in ${filePath} was not loaded: ${reason}. Change that entry; the file is left as it is, and every other hook in it loads.`,
    });
  }

  /**
   * Fire an event and run all matching hooks.
   *
   * All matching hooks run sequentially. At a point that can deny, decisions
   * fold by rank, deny > ask > allow: one replaces the outcome (with its
   * reason) only when it ranks higher, so the first deny wins and a later
   * allow never erases an earlier ask. Every hook still runs.
   * For all hooks: additionalContext strings are concatenated.
   * At a point whose contract is `fail_closed`, a hook that fails without a decision denies.
   * Once hooks are removed as they are selected to run, so two overlapping fires run one once.
   * Chains advance on every event and run their action when their last step matches.
   * Async hooks fire and forget.
   */
  async fire(event: HookEvent, options?: HookDispatchOptions): Promise<HookResult> {
    // Attribute any LLM usage a hook drives to the hook path (cost-origin scope),
    // so cost.attribution.get grouped by 'hook' reflects hook-caused spend.
    const owner = options?.owner;
    if (owner && event.sessionId !== owner.sessionId) throw new Error('Hook event session does not match its turn owner');
    const fire = (admitHook?: HookWorkAdmission) => withCostOriginAsync({ hook: event.path }, () => this.fireInScope(event, owner, admitHook));
    return owner ? owner.dispatch(fire) : fire();
  }

  private async fireInScope(event: HookEvent, owner?: TurnHookOwner, admitHook?: HookWorkAdmission): Promise<HookResult> {
    if (this.hooksFileFreshness) {
      try {
        await this.hooksFileFreshness();
      } catch (error) {
        logger.warn('HookDispatcher: the hooks file was not read again after it changed; the hooks loaded before stay', { error: summarizeError(error) });
      }
    }
    const contract = getHookPointContract(event.path);
    const canDeny = contract?.canDeny ?? event.phase === 'Pre';
    // At a fail-closed point a guard that failed has not said yes: its failure refuses.
    const failClosed = canDeny && contract?.failurePolicy === 'fail_closed';
    const strictJson = failClosed || canDeny;

    let skipFileHooksForDispatch = false;
    if (this.holdsFileHooks && this.loadedHooksCheck) {
      try {
        await this.loadedHooksCheck();
      } catch (error) {
        const message = summarizeError(error);
        if (failClosed) {
          // Do not silently drop fail-closed hooks on a transient trust-store I/O error:
          // keep loaded hooks intact and refuse this fail-closed event.
          logger.warn('HookDispatcher: the check on hooks loaded from a file failed at a fail-closed point; refusing call without withdrawing loaded hooks', {
            path: event.path,
            error: message,
          });
          return {
            ok: false,
            decision: 'deny',
            error: message,
            reason: `Hook trust check at ${event.path} failed (${message}), so the call was refused. Retry once the trust store is readable.`,
          };
        }
        // Non-fail-closed point: skip file-loaded hooks only for this dispatch instead of
        // calling clearLoaded(), which would silently drop fail-closed hooks for subsequent calls.
        logger.warn('HookDispatcher: the check on hooks loaded from a file failed; skipping file-loaded hooks for this dispatch', {
          path: event.path,
          error: message,
        });
        skipFileHooksForDispatch = true;
      }
    }
    const matchingEntries: Array<{ pattern: string; hook: HookDefinition }> = [];

    for (const [pattern, defs] of this.hooks.entries()) {
      if (matchesEventPath(pattern, event.path)) {
        for (const hook of defs) {
          // Skip hooks explicitly disabled via disableHook() or `enabled: false`
          // in hooks.json. Strict === false preserves the default (undefined = enabled).
          if (hook.enabled === false) continue;
          if (skipFileHooksForDispatch && this.loadedHooks.has(hook)) continue;
          const specificValue = event.specific;
          if (matchesMatcher(hook.matcher, specificValue, event.effects)) {
            matchingEntries.push({ pattern, hook });
          }
        }
      }
    }

    const aggregated: HookResult = { ok: true };
    const contextParts: string[] = [];
    let updatedInput = undefined as Record<string, unknown> | undefined;

    // Folds one hook's (or chain action's) result into the event's outcome.
    const absorb = (result: HookResult, hookName?: string): void => {
      if (!result.ok) {
        aggregated.ok = false;
        if (!aggregated.error) aggregated.error = result.error;
        if (!aggregated.code) aggregated.code = result.code;
        if (failClosed) {
          if (aggregated.decision !== 'deny') {
            aggregated.decision = 'deny';
            aggregated.reason = (result.decision === 'deny' && result.reason)
              ? result.reason
              : `Hook ${hookName ? `'${hookName}' ` : ''}at ${event.path} failed (${result.error ?? 'no reason given'}), so the call was refused. Fix or remove the hook, then retry.`;
          }
          return;
        }
        // Fail-open point: a failed hook must not inject context, mutate input, or
        // allow a call; only an explicit deny/ask folds if it outranks the current decision.
        if (canDeny && (result.decision === 'deny' || result.decision === 'ask')
          && DECISION_RANK[result.decision] > (aggregated.decision ? DECISION_RANK[aggregated.decision] : 0)) {
          aggregated.decision = result.decision;
          aggregated.reason = result.reason;
        }
        return;
      }

      // Decisions fold by rank, deny > ask > allow: a decision replaces the
      // outcome only when it ranks higher, and its reason travels with it, so
      // the first deny wins and a later allow never erases an earlier ask.
      if (canDeny && result.decision && result.decision in DECISION_RANK
        && DECISION_RANK[result.decision] > (aggregated.decision ? DECISION_RANK[aggregated.decision] : 0)) {
        aggregated.decision = result.decision;
        aggregated.reason = result.reason;
      }

      // Shallow-merge updatedInput across multiple hooks so later hooks do not wipe earlier keys.
      if (result.updatedInput && typeof result.updatedInput === 'object' && !Array.isArray(result.updatedInput) && (contract?.canMutateInput ?? true)) {
        updatedInput = { ...(updatedInput ?? {}), ...result.updatedInput };
      }

      if (result.additionalContext && (contract?.canInjectContext ?? true)) {
        contextParts.push(result.additionalContext);
      }
    };

    for (const { pattern, hook } of matchingEntries) {
      if (owner?.signal.aborted) break;
      // A once hook is claimed before it runs, so a second fire that selected
      // it while this one is still awaiting it does not run it again.
      if (hook.once && !this.claimOnce(pattern, hook)) continue;
      // Async hooks run in the background under their own deadline: the turn neither waits for them nor cancels them.
      // Never allow fire-and-forget async execution at a decision or fail-closed point.
      if (hook.async && !canDeny && !failClosed) {
        const asyncStart = Date.now();
        const execute = (signal?: AbortSignal) => this.runTrackedHook(hook, event, signal ? { signal } : undefined, strictJson)
          .then((result) => {
            this.activityTracker.record(event, {
              pattern,
              hookName: hook.name,
              hookType: hook.type,
              result,
              durationMs: Date.now() - asyncStart,
              async: true,
              turnId: owner?.turnId,
            });
          })
          .catch((err) => {
            const message = summarizeError(err);
            logger.error('HookDispatcher: async hook error', {
              path: event.path,
              error: message,
            });
            this.activityTracker.record(event, {
              pattern,
              hookName: hook.name,
              hookType: hook.type,
              result: { ok: false, error: message },
              durationMs: Date.now() - asyncStart,
              async: true,
              turnId: owner?.turnId,
            });
          });
        // The dispatcher counts it (activeInvocationCount) until it ends; its deadline and grace bound it.
        void execute();
        continue;
      }

      let result: HookResult;
      const hookStart = Date.now();
      try {
        result = await (admitHook
          ? admitHook((signal) => this.runTrackedHook(hook, event, { signal }, strictJson))
          : this.runTrackedHook(hook, event, undefined, strictJson));
      } catch (err) {
        const message = summarizeError(err);
        logger.error('HookDispatcher: hook threw unexpectedly', {
          path: event.path,
          error: message,
        });
        result = { ok: false, error: message };
      }
      this.activityTracker.record(event, {
        pattern,
        hookName: hook.name,
        hookType: hook.type,
        result,
        durationMs: Date.now() - hookStart,
        async: false,
        turnId: owner?.turnId,
      });

      absorb(result, hook.name);
    }

    // Chains advance on every event, including one no hook matched.
    if (!owner?.signal.aborted) {
      try {
        const chainResult = await this.chainEngine.evaluate(event, (chain, chainEvent) => (
          skipFileHooksForDispatch && this.loadedChains.has(chain)
            ? Promise.resolve({ ok: true })
            : this.runChainAction(chain, chainEvent, owner, admitHook)
        ));
        if (chainResult) absorb(chainResult);
      } catch (err) {
        logger.error('HookDispatcher: chain evaluation failed', { path: event.path, error: summarizeError(err) });
      }
    }

    if (updatedInput) aggregated.updatedInput = updatedInput;
    if (contextParts.length > 0) aggregated.additionalContext = contextParts.join('\n');

    // Hook action dispatch is asynchronous; failures are logged and do not change
    // the hook result returned to the caller.
    if (this.hookActions && !owner?.signal.aborted) {
      fireHookActions(event, this.hookActions).catch((err) => {
        logger.warn('HookDispatcher: hook action dispatch failed', {
          path: event.path,
          error: summarizeError(err),
        });
      });
    }

    return aggregated;
  }

  /**
   * Removes a once hook from the registry; false when another fire already took
   * it. A hook read from a hooks file is also marked spent, so reloading the
   * file does not arm it again.
   */
  private claimOnce(pattern: string, hook: HookDefinition): boolean {
    const defs = this.hooks.get(pattern);
    const idx = defs?.indexOf(hook) ?? -1;
    if (!defs || idx === -1) return false;
    defs.splice(idx, 1);
    if (defs.length === 0) this.hooks.delete(pattern);
    const onceKey = this.onceKeys.get(hook);
    if (onceKey !== undefined) this.spentOnce.add(onceKey);
    return true;
  }

  private async runChainAction(
    chain: HookChain,
    event: HookEvent,
    owner?: TurnHookOwner,
    admitHook?: HookWorkAdmission,
  ): Promise<HookResult> {
    const hook = chain.action;
    if (hook.enabled === false) return { ok: true };
    const contract = getHookPointContract(event.path);
    const canDeny = contract?.canDeny ?? event.phase === 'Pre';
    const strictJson = canDeny || contract?.failurePolicy === 'fail_closed';
    const start = Date.now();
    let result: HookResult;
    try {
      result = await (admitHook
        ? admitHook((signal) => this.runTrackedHook(hook, event, { signal }, strictJson))
        : this.runTrackedHook(hook, event, undefined, strictJson));
    } catch (err) {
      const message = summarizeError(err);
      logger.error('HookDispatcher: chain action threw unexpectedly', { chain: chain.name, path: event.path, error: message });
      result = { ok: false, error: message };
    }
    this.activityTracker.record(event, {
      pattern: `chain:${chain.name}`,
      hookName: hook.name ?? chain.name,
      hookType: hook.type,
      result,
      durationMs: Date.now() - start,
      async: false,
      turnId: owner?.turnId,
    });
    return result;
  }

  /** Get all registered hooks (for debugging/inspection) */
  getHooks(): Map<string, HookDefinition[]> {
    return new Map(this.hooks);
  }

  /** Get all registered chains */
  getChains(): HookChain[] {
    return [...this.chains];
  }

  /** Remove all hooks (for testing) */
  clear(): void {
    this.hooks.clear();
    this.chains = [];
    this.chainEngine.clear();
  }

  /**
   * Remove the hooks and chains that were read from a hooks file, leaving
   * those registered at runtime (for example by an approved `hooks add`).
   * A reload calls this before loading the file again.
   */
  clearLoaded(): void {
    this.holdsFileHooks = false;
    for (const [pattern, defs] of [...this.hooks.entries()]) {
      const kept = defs.filter((hook) => !this.loadedHooks.has(hook));
      if (kept.length === 0) this.hooks.delete(pattern);
      else this.hooks.set(pattern, kept);
    }
    this.chains = this.chains.filter((chain) => {
      if (!this.loadedChains.has(chain)) return true;
      this.chainEngine.unregister(chain.name);
      return false;
    });
  }

  /**
   * List all registered hooks as a flat array with their event pattern included.
   */
  listHooks(): Array<{ pattern: string; hook: HookDefinition }> {
    const result: Array<{ pattern: string; hook: HookDefinition }> = [];
    for (const [pattern, defs] of this.hooks.entries()) {
      for (const hook of defs) {
        result.push({ pattern, hook });
      }
    }
    return result;
  }

  /**
   * Enable all occurrences of a named hook across every pattern (sets enabled: true).
   * Returns true if at least one hook was found, false otherwise.
   */
  enableHook(name: string): boolean {
    let changed = false;
    for (const defs of this.hooks.values()) {
      for (const hook of defs) {
        if (hook.name === name) {
          hook.enabled = true;
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Disable all occurrences of a named hook across every pattern (sets enabled: false).
   * Returns true if at least one hook was found, false otherwise.
   */
  disableHook(name: string): boolean {
    let changed = false;
    for (const defs of this.hooks.values()) {
      for (const hook of defs) {
        if (hook.name === name) {
          hook.enabled = false;
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Remove one exact hook definition from a single event pattern by object identity.
   * Does not affect hooks on other patterns or other definitions sharing the same name.
   */
  unregisterExact(pattern: string, definition: HookDefinition): boolean {
    const defs = this.hooks.get(pattern);
    if (!defs) return false;
    const idx = defs.indexOf(definition);
    if (idx === -1) return false;
    defs.splice(idx, 1);
    if (defs.length === 0) this.hooks.delete(pattern);
    return true;
  }

  /**
   * Remove all occurrences of a named hook from the registry across every pattern.
   * Returns true if at least one hook was removed, false if not found.
   */
  unregister(name: string): boolean {
    let removed = false;
    for (const [pattern, defs] of [...this.hooks.entries()]) {
      for (let i = defs.length - 1; i >= 0; i--) {
        if (defs[i]?.name === name) {
          defs.splice(i, 1);
          removed = true;
        }
      }
      if (defs.length === 0) this.hooks.delete(pattern);
    }
    return removed;
  }
}
