import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { JudgmentReadingOptions } from '@goodvibes/engine/errors';
import type { PermissionsToolConfig } from '../config/schema.js';
import type { CallRuleFact, OwnerOnlyKind } from '../gate/classify.js';
import { currentExecutionModeForReadDecision } from '../gate/execution-context.js';
import { callShellTexts, neverRunMatchIn, parseNeverRunPattern, type CallShellTexts, type NeverRunMatch, type NeverRunPattern } from '../gate/never-run.js';
import type { GatePresetName } from '../gate/presets.js';
import { exportDecisions } from '../runtime/permissions/decision-otlp.js';
import { LayeredPolicyEvaluator } from '../runtime/permissions/evaluator.js';
import { extractPathArgs } from '../runtime/permissions/rules/path-scope.js';
import type { CallSubjects, CommandClassification, PolicyRule, PermissionDecision as LayeredPermissionDecision } from '../runtime/permissions/types.js';
import { assertProjectionCurrent, projectionFunction, projectionProperty } from '../tools/input-projection.js';
import type { ToolDefinition } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { landingPath } from '../utils/path-safety.js';
import { buildDurableRuleForDecision, compileRules, sessionApprovalKey, type CompiledRules, type RememberTier } from './approval-rules.js';
import { assertPermissionActive, awaitPermission } from './cancellation.js';
import { getMode } from './manager-config.js';
import {
  absoluteReadPath,
  autonomousWorkspaceConstraint,
  callSubjects,
  directoryHere,
  getApprovalKey,
  managedVerdict,
  ownerDeniesTool,
  ownerOnlySessionKey,
  policyClassification,
  projectKeyPrefix,
} from './manager-facts.js';
import {
  buildPermissionResult,
  RULE_LAYERS,
  sessionOfCheck,
  TOOL_CONFIG_KEYS,
  type AutonomousPermissionReading,
  type ManagerDependencies,
  type ManagerSharedState,
  type PermissionConfigReader,
  type PermissionConfigSnapshot,
  type RememberedDecision,
} from './manager-types.js';
import type { PermissionPromptDecision } from './prompt.js';
import type { PermissionCategory, PermissionCheckResult, PermissionRequestAnalysis } from './types.js';
import { projectIdentity, type CompiledProjectRules } from './user-rule-store.js';

/** Sequence of decisions sent to an OTLP collector by this process, so a collector can order them. */
let exportedDecisionSequence = 0;

/** A stable OTLP trace id for one session, so a collector joins its decisions. */
function sessionTraceId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

/** A manager with no rule store matches no saved rule. */
const NO_RULES: CompiledProjectRules & { readonly revision: number } = Object.freeze({
  committed: [], remembered: [], lookup: compileRules([]), revision: 0,
});

/** The owner's hand-written mode-constraint rules in a compiled list, found once per list. */
const modeConstraintsOf = new WeakMap<CompiledRules, readonly PolicyRule[]>();
function userModeConstraints(lookup: CompiledRules): readonly PolicyRule[] {
  let found = modeConstraintsOf.get(lookup);
  if (!found) {
    found = Object.freeze(lookup.rules.filter((rule) => rule.type === 'mode-constraint'));
    modeConstraintsOf.set(lookup, found);
  }
  return found;
}

/** The owner's never-run rules in a compiled list, parsed once per list. */
const neverRunOf = new WeakMap<CompiledRules, readonly NeverRunPattern[]>();
function neverRunPatterns(lookup: CompiledRules): readonly NeverRunPattern[] {
  let found = neverRunOf.get(lookup);
  if (!found) {
    found = Object.freeze(lookup.rules.flatMap((rule) => rule.type === 'never-run' && rule.effect === 'deny'
      ? rule.commands.map(parseNeverRunPattern).filter((pattern): pattern is NeverRunPattern => pattern !== undefined) : []));
    neverRunOf.set(lookup, found);
  }
  return found;
}

/**
 * The rule lists one check matches against, read once: another process's
 * write is taken in here (one `stat`), and the lists are the store's frozen
 * copies, rebuilt only when a rule changed.
 */
function ruleView(deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore'>): CompiledProjectRules & { readonly revision: number } {
  const store = deps.userRuleStore;
  const project = directoryHere(deps.configReader);
  if (!store) return NO_RULES;
  if (store.evaluationRules) return store.evaluationRules(project);
  // An embedding store without compiled lists: compiled for this check.
  const committed = store.rules(project), remembered = store.rememberedRules?.(project) ?? [];
  return {
    committed,
    remembered,
    lookup: compileRules([...committed, ...remembered]),
    revision: store.committedRevision?.() ?? store.getPublicationRevision?.() ?? 0,
  };
}

/**
 * The integers the rule list a non-autonomous check reads is current by:
 * the rule store's publication revision as the check read it, the managed
 * policy bundle, and this manager's session answers. Compares are in memory;
 * another process's write was taken in when the rules were read, and the
 * claim before the call runs compares the store's committed revision again.
 */
function ruleRevisions(
  deps: Pick<ManagerDependencies, 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovalRevision'>,
  rulesRevision: number,
): () => boolean {
  const store = deps.userRuleStore;
  const read = () => [store?.getPublicationRevision?.() ?? rulesRevision,
    deps.policyRuntimeState.getRegistry().getPublicationRevision?.() ?? 0, state.sessionApprovalRevision] as const;
  const policy = read()[1], session = state.sessionApprovalRevision;
  return () => { const now = read(); return now[0] === rulesRevision && now[1] === policy && now[2] === session; };
}

/**
 * Hand one policy decision to the OTLP exporter when decision telemetry is on.
 *
 * Fire-and-forget, and deliberately so. `exportDecisions` never throws and
 * reports its own failures, and a permission decision must not wait on a
 * collector: an unreachable endpoint would otherwise stall every tool call.
 * The sequence number is process-wide and the trace id is the session's, so
 * a collector can order decisions and join those of one session.
 */
function exportDecision(
  configReader: PermissionConfigReader,
  decision: LayeredPermissionDecision,
  mode: PermissionConfigSnapshot['permissions']['mode'],
): void {
  const config = configReader.getDecisionOtlpConfig?.();
  if (!config?.enabled || !config.endpoint.trim()) return;
  const sessionId = sessionOfCheck.getStore();
  void exportDecisions([{ seq: ++exportedDecisionSequence, decision }], config,
    { mode: mode ?? 'prompt', ...(sessionId ? { traceId: sessionTraceId(sessionId) } : {}) })
    .catch((error: unknown) => {
      logger.warn('decision OTLP export failed', { error: summarizeError(error) });
    });
}

async function evaluateRuntimePolicy(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovalRevision'>,
  toolName: string,
  args: Record<string, unknown>,
  mode: PermissionConfigSnapshot['permissions']['mode'],
  classification: CommandClassification,
  options: JudgmentReadingOptions = {},
  owner?: AutonomousPermissionReading,
  subjects?: CallSubjects,
): Promise<LayeredPermissionDecision> {
  const view = ruleView(deps);
  const unchanged = owner ? undefined : ruleRevisions(deps, state, view.revision);
  const current = () => {
    options.signal?.throwIfAborted();
    if (owner) { owner.assertCurrent(); return; }
    assertProjectionCurrent(projectionFunction<() => void>(projectionProperty(options, 'assertCurrent')));
    if (!unchanged!()) throw new Error('Permission configuration changed while reading');
  };
  current();
  // Managed (registry) rules, by reference. The owner's saved rules are
  // matched once, by the store's compiled list (rememberedDecision); only a
  // hand-written mode-constraint rule, which that matcher does not read, is
  // evaluated here, between managed denies and managed allows as before.
  const managed = deps.policyRuntimeState.getRegistry().getCurrent()?.rules ?? [];
  const modeRules = userModeConstraints(view.lookup);
  const rules = modeRules.length === 0 ? managed : [...managed, ...modeRules];
  const evaluator = new LayeredPolicyEvaluator({
    mode:
      mode === 'yolo' ? 'allow-all'
      : mode === 'plan' ? 'plan'
      : 'default',
    projectRoot: (owner ? owner.frame.directory : directoryHere(deps.configReader)) ?? undefined,
    rules,
    defaultEffect: 'deny',
  });
  const decision = await evaluator.evaluateAsync(toolName, args, classification, { signal: options.signal, assertCurrent: current, subjects });
  exportDecision(deps.configReader, decision, mode);
  return decision;
}

/** Explicit session decisions, then current durable rules with their own scope. */
async function rememberedDecision(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision'>,
  key: string,
  toolName: string,
  args: Record<string, unknown>,
  options: JudgmentReadingOptions = {},
  owner?: AutonomousPermissionReading,
  ownerOnly?: OwnerOnlyKind,
  subjects?: CallSubjects,
): Promise<RememberedDecision | null> {
  const view = ruleView(deps);
  const unchanged = owner ? undefined : ruleRevisions(deps, state, view.revision);
  const current = () => {
    options.signal?.throwIfAborted();
    if (owner) { owner.assertCurrent(); return; }
    assertProjectionCurrent(projectionFunction<() => void>(projectionProperty(options, 'assertCurrent')));
    if (!unchanged!()) throw new Error('Remembered permission owner changed while reading');
  };
  current();
  // An answer to an owner-only item is kept under its own key: only it says the owner settled that item.
  const ownerAnswer = ownerOnly === undefined ? undefined : state.sessionApprovals.get(ownerOnlySessionKey(ownerOnly, key, args));
  const session = ownerAnswer ?? state.sessionApprovals.get(key);
  if (session !== undefined) {
    return {
      approved: session,
      effect: session ? 'allow' : 'deny',
      source: 'session_override',
      reason: session ? 'session_cached_allow' : 'session_cached_deny',
      description: 'your answer earlier in this session',
      ...(ownerAnswer !== undefined ? { ownerOnly } : {}),
      assertCurrent: current,
    };
  }
  // The store's compiled list: committed rules, then rules remembered from an
  // answer this process (matched live until the store loads them as committed
  // on restart). An admission's frame holds the publication it was read
  // under, which `current` compares, so the list here is the one it captured.
  const projectRoot = owner ? owner.frame.directory : directoryHere(deps.configReader);
  const durable = deps.userRuleStore
    ? await view.lookup.match(toolName, args, { signal: options.signal, assertCurrent: current, projectRoot: projectRoot ?? undefined, subjects })
    : null;
  current();
  if (!durable) return null;
  const approved = durable.effect === 'allow';
  const rule = durable.rule;
  return {
    approved,
    effect: durable.effect,
    source: 'user_rule',
    reason: approved ? 'user_rule_allow' : 'user_rule_deny',
    description: `the saved rule "${rule.description ?? durable.ruleId}"`,
    ...(rule.ownerOnly ? { ownerOnly: rule.ownerOnly } : {}),
    assertCurrent: current,
  };
}

/** The denial for the first path argument whose link lands somewhere a remembered rule or session answer denies. */
async function deniedWhereLinksLead(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision'>,
  toolName: string,
  args: Record<string, unknown>,
  options: JudgmentReadingOptions,
  owner?: AutonomousPermissionReading,
  sessionId?: string,
): Promise<RememberedDecision | null> {
  for (const path of extractPathArgs(args)) {
    const absolute = owner ? (owner.frame.directory ? resolve(owner.frame.directory, path) : path) : absoluteReadPath(deps.configReader, path);
    let real: string;
    try { real = landingPath(absolute); } catch { continue; }
    if (real === absolute) continue;
    const landedArgs = { path: real };
    const remembered = await rememberedDecision(deps, state, getApprovalKey(toolName, landedArgs, sessionId), toolName, landedArgs, options, owner);
    remembered?.assertCurrent();
    if (remembered?.effect === 'deny') return remembered;
  }
  return null;
}

/**
 * The one rule lookup of a decision, reported as the rule fact the
 * classifier reads: the owner's per-tool setting, managed policy, their answers
 * this session and their saved rules (the rule store's compiled list, handed
 * over by reference), and where a path's link leads. A deny is reported over
 * an ask or an allow: a tool setting, then managed policy, then a denying
 * answer or rule (including where a link leads), then an answer or rule, then
 * a managed allow. Yolo and plan mode's refusal of a change read no rule.
 */
export async function ruleFactOf(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision'>,
  i: {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly category: PermissionCategory;
    readonly mode: GatePresetName;
    readonly tools: PermissionsToolConfig | undefined;
    readonly ownerOnly: OwnerOnlyKind | undefined;
    readonly subjects: CallSubjects | undefined;
    readonly policyEnabled: boolean;
    readonly options: JudgmentReadingOptions;
    readonly owner?: AutonomousPermissionReading | undefined;
    readonly sessionId?: string | undefined;
  },
): Promise<CallRuleFact | undefined> {
  if (i.mode === 'yolo' || (i.mode === 'plan' && i.category !== 'read')) return undefined;
  if (ownerDeniesTool(i.toolName, i.category, i.tools)) {
    const key = TOOL_CONFIG_KEYS[i.toolName] ?? 'delegate';
    return {
      effect: 'deny',
      source: 'tool-setting',
      description: i.tools?.[key] === 'deny' ? `the setting permissions.tools.${key} = deny` : 'the setting permissions.tools.write = deny',
    };
  }
  const managed = i.policyEnabled
    ? managedVerdict(await evaluateRuntimePolicy(deps, state, i.toolName, i.args, i.mode, policyClassification(i.category), i.options, i.owner, i.subjects))
    : undefined;
  if (managed === false) return { effect: 'deny', source: 'managed-policy', description: 'managed permission policy' };
  const fact = (answer: RememberedDecision, where = ''): CallRuleFact => ({
    effect: answer.effect,
    source: answer.source === 'session_override' ? 'session' : 'user-rule',
    description: `${answer.description}${where}`,
    ...(answer.ownerOnly ? { ownerOnly: answer.ownerOnly } : {}),
  });
  const sessionId = i.sessionId ?? sessionOfCheck.getStore();
  const remembered = await rememberedDecision(deps, state, getApprovalKey(i.toolName, i.args, sessionId), i.toolName, i.args, i.options, i.owner, i.ownerOnly, i.subjects);
  if (remembered?.effect !== 'deny') {
    // A link inside an allowed folder can lead to a path the owner denied: that denial applies too.
    const landed = await deniedWhereLinksLead(deps, state, i.toolName, i.args, i.options, i.owner, sessionId);
    if (landed) return fact(landed, ', where this path\'s link leads');
  }
  if (remembered) return fact(remembered);
  if (managed === true) return { effect: 'allow', source: 'managed-policy', description: 'managed permission policy' };
  return undefined;
}

/**
 * Whether a session answer denied this read key. With a session id only that
 * session's answer counts; without one (the caller does not know its session)
 * a denial from any session restricts, so an answer is never lost to a missing id.
 */
function sessionDeniesRead(state: Pick<ManagerSharedState, 'sessionApprovals'>, key: string, sessionId: string | undefined): boolean {
  const project = projectKeyPrefix();
  if (sessionId !== undefined) return state.sessionApprovals.get(`${project}session:${sessionId}|${key}`) === false;
  for (const [stored, approved] of state.sessionApprovals) {
    // Only this project's answers: a denial given in another project says nothing here.
    const own = project === '' ? stored : stored.startsWith(project) ? stored.slice(project.length) : undefined;
    if (approved === false && own !== undefined && (own === key || (own.startsWith('session:') && own.endsWith(`|${key}`)))) return true;
  }
  return false;
}

async function readAccessForPath(
  deps: Pick<ManagerDependencies, 'configReader' | 'gate' | 'featureFlags' | 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision' | 'assumeAnswering'>,
  rawPath: string,
  sessionId: string | undefined,
): Promise<'allow' | 'restricted'> {
  // A read decision uses the mode its invocation was admitted under.
  const mode = currentExecutionModeForReadDecision() ?? getMode(deps.configReader, state);
  const assertWorkspace = await autonomousWorkspaceConstraint(deps.gate, 'read');
  assertWorkspace();
  if (mode === 'yolo') return 'allow';
  const permissions = (deps.configReader.getAutonomousSnapshot?.() ?? deps.configReader.getSnapshot()).permissions;
  if (permissions?.tools?.read === 'deny') return 'restricted';
  if (typeof rawPath !== 'string' || rawPath.length === 0) return 'allow';
  const args = { path: rawPath };
  if (deps.configReader.isAutoApproveEnabled()) return 'allow';
  if (deps.featureFlags?.isEnabled('permissions-policy-engine') === true) {
    const managed = managedVerdict(await evaluateRuntimePolicy(deps, state, 'read', args, mode, 'read'));
    assertWorkspace();
    if (managed !== undefined) return managed ? 'allow' : 'restricted';
  }
  const readKey = getApprovalKey('read', { path: absoluteReadPath(deps.configReader, rawPath) }, sessionId);
  if (sessionDeniesRead(state, sessionApprovalKey('read', { path: absoluteReadPath(deps.configReader, rawPath) }), sessionId)) return 'restricted';
  const remembered = await rememberedDecision(deps, state, readKey, 'read', args);
  remembered?.assertCurrent(); assertWorkspace();
  return remembered?.effect === 'deny' ? 'restricted' : 'allow';
}

/**
 * Search, map and read tools share explicit owner rules without per-path Jev calls.
 * `sessionId` is the hosted session asking; a session's own "deny for this
 * session" answer to a read then holds for the files those tools surface.
 */
export async function readAccess(
  deps: Pick<ManagerDependencies, 'configReader' | 'gate' | 'featureFlags' | 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision' | 'assumeAnswering'>,
  rawPath: string,
  sessionId?: string,
): Promise<'allow' | 'restricted'> {
  const lexical = await readAccessForPath(deps, state, rawPath, sessionId);
  if (lexical === 'restricted' || typeof rawPath !== 'string' || rawPath.length === 0) return lexical;
  // A link can lead somewhere the owner's rules deny: judge where it really lands too.
  const absolute = absoluteReadPath(deps.configReader, rawPath);
  let real: string;
  try { real = landingPath(absolute); } catch { return lexical; }
  return real === absolute ? lexical : readAccessForPath(deps, state, real, sessionId);
}

/**
 * Keep what an owner's answer asked to be remembered, for later decisions
 * only; the decision this answer settles is already made. A session answer
 * is keyed exactly as session decisions are read (getApprovalKey); any other
 * tier becomes the same durable rule the approval broker matches, written to
 * disk now. An answer that edited the arguments is about different
 * arguments, so nothing is remembered from it.
 */
export async function rememberReply(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision'>,
  toolName: string,
  args: Record<string, unknown>,
  reply: PermissionPromptDecision,
  modified: Record<string, unknown> | undefined,
  ownerOnly?: OwnerOnlyKind,
): Promise<string | undefined> {
  const tier = reply.rememberTier ?? (reply.remember === true ? 'session' : undefined);
  if (tier === undefined) return undefined;
  if (modified !== undefined && !isDeepStrictEqual(modified, args)) return undefined;
  const approved = reply.approved === true;
  if (tier === 'session') {
    const key = getApprovalKey(toolName, args);
    state.sessionApprovals.set(ownerOnly === undefined ? key : ownerOnlySessionKey(ownerOnly, key, args), approved);
    // Search and map tools ask about one absolute path at a time (readAccess),
    // so a read answer is also kept for each file it covered.
    if (toolName === 'read') for (const path of extractPathArgs(args)) state.sessionApprovals.set(getApprovalKey('read', { path: absoluteReadPath(deps.configReader, path) }), approved);
    state.sessionApprovalRevision++;
    return undefined;
  }
  const rule = buildDurableRuleForDecision({ toolName, args, tier, effect: approved ? 'allow' : 'deny', ...(ownerOnly && approved ? { ownerOnly } : {}) });
  const store = deps.userRuleStore;
  // The project the call was asked about (call-project.ts): "in this project" is that one, never the daemon's folder.
  const project = directoryHere(deps.configReader);
  const notSaved = (why: string): string => {
    logger.warn('PermissionManager: remembered decision not kept', { tool: toolName, tier, why });
    return `Your choice to ${approved ? 'allow' : 'deny'} this ${tier === 'tool' ? 'tool' : tier === 'path' ? 'path' : tier === 'command-class' ? 'command class' : 'command'} was not saved (${why}); it applies to this call only, and you will be asked again.`;
  };
  if (!rule) return notSaved('the choice does not apply to these arguments');
  if (!store?.remember) return notSaved('no rule store is available');
  // A rule with no project would match in every project, wider than the choice that was made.
  if (!project) return notSaved('there is no project to scope the rule to');
  try {
    // A rule made here is scoped to the project it was made in.
    const session = sessionOfCheck.getStore();
    await store.remember({ rule, tier, tool: toolName, createdAt: Date.now(), project: projectIdentity(project), ...(session !== undefined ? { session } : {}) });
    return undefined;
  } catch (error: unknown) {
    return notSaved(summarizeError(error));
  }
}

/** Save a standing rule the owner chose from a decision, scoped to the project it was made in; resolves with what it covers. */
export async function saveStandingRule(
  deps: Pick<ManagerDependencies, 'userRuleStore'>,
  rule: PolicyRule,
  tier: Exclude<RememberTier, 'session'>,
  toolName: string,
  project: string,
): Promise<string> {
  const store = deps.userRuleStore;
  if (!store?.remember) throw new Error('This app has no permission rule store, so no standing rule can be saved here.');
  await store.remember({ rule, tier, tool: toolName, createdAt: Date.now(), project: projectIdentity(project) });
  return rule.description ?? `${rule.effect} ${toolName} calls like this`;
}

/**
 * The owner's never-run rule this call's shell texts match, read in every
 * mode (yolo included). The rule store is loaded first; a file that cannot
 * be read refuses, since a never-run rule in it cannot be checked. Costs
 * nothing beyond a list read when no never-run rule exists.
 */
export async function neverRunMatch(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore'>,
  texts: CallShellTexts,
  directory: string | undefined,
  signal: AbortSignal | undefined,
): Promise<NeverRunMatch | undefined> {
  const store = deps.userRuleStore;
  if (!store) return undefined;
  if (texts.commands.length === 0 && texts.argv.length === 0 && texts.code.length === 0 && texts.pieces.length === 0) return undefined;
  // Not loaded yet (nothing published): wait for the load, which throws while the file cannot be read.
  if ((store.committedRevision?.() ?? store.getPublicationRevision?.() ?? 1) === 0) {
    const ready = store.awaitReady ?? store.init;
    if (ready) await awaitPermission(() => ready.call(store), signal);
  }
  return neverRunMatchIn(texts, neverRunPatterns(ruleView(deps).lookup), directory);
}

/** The refusal a never-run match gives, recorded as the owner's rule. */
export function neverRunResult(match: NeverRunMatch, analysis: PermissionRequestAnalysis): PermissionCheckResult {
  return buildPermissionResult(false, true, 'user_rule', 'user_rule_deny', analysis, {
    detail: `Your never-run rule "${match.rule}" refuses this call: ${match.why} (${match.command}). It applies in every permission mode, YOLO included; `
      + 'only you can remove it, in Permissions and safety, Rules.',
  });
}

/**
 * After the owner's yes to a call that waited on them: the refusal of a rule in force now (a never-run rule, a deny rule
 * kept or remembered, the tool set to refuse in the settings as they are now), or undefined when none refuses it. Their
 * yes settles what they were asked; it never outweighs a refusal put in force while they were asked.
 */
export async function refusedSinceAsked(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore' | 'policyRuntimeState'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision'>,
  i: {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly definition: ToolDefinition | undefined;
    readonly category: PermissionCategory;
    readonly mode: GatePresetName;
    readonly ownerOnly: OwnerOnlyKind | undefined;
    readonly directory: string | undefined;
    readonly analysis: PermissionRequestAnalysis;
    readonly signal: AbortSignal | undefined;
  },
): Promise<PermissionCheckResult | undefined> {
  const neverRun = await neverRunMatch(deps, callShellTexts(i.toolName, i.args, i.definition), i.directory, i.signal);
  if (neverRun) return neverRunResult(neverRun, i.analysis);
  // The settings as written now, another process's write included (the daemon writes this program's settings file).
  deps.configReader.flushPendingChanges?.();
  const permissions = deps.configReader.getAutonomousSnapshot?.()?.permissions ?? deps.configReader.getSnapshot().permissions;
  const rule = await ruleFactOf(deps, state, {
    toolName: i.toolName,
    args: i.args,
    category: i.category,
    mode: i.mode,
    tools: permissions?.tools,
    ownerOnly: i.ownerOnly,
    subjects: callSubjects(i.args, i.definition),
    policyEnabled: false,
    options: { ...(i.signal ? { signal: i.signal } : {}), assertCurrent: () => assertPermissionActive(i.signal) },
  });
  if (rule?.effect !== 'deny') return undefined;
  const [layer, , denyCode, persisted] = RULE_LAYERS[rule.source];
  return buildPermissionResult(false, persisted, layer, denyCode, i.analysis, {
    detail: `Refused after your yes: ${rule.description} refuses it, put in force while the question waited.`,
  });
}

/** The rules kept from the owner's answers that apply in this project. */
export function rememberedRulesHere(deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore'>): readonly PolicyRule[] {
  const project = directoryHere(deps.configReader);
  const store = deps.userRuleStore;
  if (!store || !project) return [];
  return [...store.rules(project), ...(store.rememberedRules?.(project) ?? [])].filter((rule) => rule.origin === 'user');
}
