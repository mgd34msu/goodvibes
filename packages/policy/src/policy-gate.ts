/**
 * Stateful `PolicyGate` orchestrating remembered rules, policy packs, managed policy ceilings,
 * never-run rails, and tool/command evaluation.
 */

import { homedir } from 'node:os';
import type { ApprovalScope, AutonomyLevel, CallHost, CallTarget, PermissionMode } from '@goodvibes/contracts';
import { isServerFailure } from '@goodvibes/judgment';
import { ExposureTracker } from './exposure.ts';
import {
  applyManagedPolicyToAutonomyLevel,
  applyManagedPolicyToPermissionMode,
  type ManagedPolicy,
} from './managed-policy.ts';
import { UntrustedContentLedger } from './taint/index.ts';
import type {
  CompiledNeverRunPattern,
  CompiledPolicyPackRule,
  JevEvaluator,
  NeverRunPattern,
  PolicyDecision,
  PolicyPackRule,
  PolicyRequest,
  PolicyRuleStore,
  RememberedRule,
  RuleWarning,
} from './policy-types.ts';
import { isKeptAsWhole, sameThing, type KeptAnswer } from './approval-scope.ts';
import { hasMalformedRawInputCommands } from './product-reach.ts';
import {
  countsInChat,
  matchRulesFromList,
  patternAnywhere,
  validateAllowPathPrefix,
  workspaceRootsMatch,
  type FoundRule,
  type ReadOfRequest,
} from './remembered-rules.ts';
import { checkNeverRunAside, checkNeverRunWithPatterns, evaluatePolicyRequest } from './policy-gate-eval.ts';
import { remembering } from './shell-ast/judgment-cache.ts';

const YOUR_NEVER_RUN = 'your never-run rule';

/** What the person wrote beside a command that never runs. Without a note it is stored under a name made of the command. */
export function givenNote({ pattern, label }: Pick<NeverRunPattern, 'pattern'> & { readonly label?: string | undefined }): string | undefined {
  const note = label?.trim();
  // Those of 4.4.0 and before have the second of these names.
  return note && ![YOUR_NEVER_RUN, 'owner never-run rule'].some((name) => note === `${name} "${pattern}"`) ? note : undefined;
}

export class PolicyGate {
  private readonly remembered: RememberedRule[] = [];
  private readonly customNeverRun: CompiledNeverRunPattern[] = [];
  private readonly policyPackRules = new Map<string, readonly CompiledPolicyPackRule[]>();
  private readonly policyPackNeverRun = new Map<string, readonly CompiledNeverRunPattern[]>();
  private readonly attachedFoldersOf = new Map<string, (sessionId: string) => readonly string[]>();
  private jev?: JevEvaluator | undefined;
  private modelFailure: string | undefined;
  private readonly onModelFailure: (() => void) | undefined;
  private readonly managedPolicy?: ManagedPolicy | undefined;
  private readonly ruleStore?: PolicyRuleStore | undefined;
  private readonly findHost: ((toolName: string, input: Readonly<Record<string, unknown>>) => CallHost | undefined) | undefined;
  private readonly isForUser: ((toolName: string, input: Readonly<Record<string, unknown>>) => boolean) | undefined;
  private readonly findTarget: ((toolName: string, input: Readonly<Record<string, unknown>>) => CallTarget | undefined) | undefined;
  private readonly semanticAllowCache = new Map<string, { readonly decision: Extract<PolicyDecision, { action: 'allow' }>; readonly expiresAt: number }>();
  readonly exposure: ExposureTracker;
  readonly taintLedger: UntrustedContentLedger;

  constructor(options?: {
    readonly jev?: JevEvaluator | undefined;
    readonly exposure?: ExposureTracker | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly ruleStore?: PolicyRuleStore | undefined;
    readonly neverRunPatterns?: readonly NeverRunPattern[] | undefined;
    readonly managedPolicy?: ManagedPolicy | null | undefined;
    /** Which SSH host a call goes to, when it is one of a tool for them. */
    readonly hostOf?: ((toolName: string, input: Readonly<Record<string, unknown>>) => CallHost | undefined) | undefined;
    /** Whether a call only runs once the user has confirmed exactly this one. */
    readonly needsUser?: ((toolName: string, input: Readonly<Record<string, unknown>>) => boolean) | undefined;
    /** What a call acts on, when its input names that by an ID. */
    readonly actsOn?: ((toolName: string, input: Readonly<Record<string, unknown>>) => CallTarget | undefined) | undefined;
    /** Told when the decision model begins to fail, fails for another reason, or answers again. */
    readonly onModelFailure?: (() => void) | undefined;
  }) {
    this.jev = options?.jev;
    this.modelFailure = options?.jev?.cannotAnswer;
    this.onModelFailure = options?.onModelFailure;
    this.findHost = options?.hostOf;
    this.isForUser = options?.needsUser;
    this.findTarget = options?.actsOn;
    this.managedPolicy = options?.managedPolicy ?? undefined;
    this.exposure = options?.exposure ?? new ExposureTracker();
    this.taintLedger = options?.taintLedger ?? new UntrustedContentLedger();
    this.ruleStore = options?.ruleStore;
    if (this.ruleStore) {
      for (const rule of this.ruleStore.load()) {
        this.upsertRememberedInMemory(rule);
      }
    }
    for (const p of options?.neverRunPatterns ?? []) {
      this.addNeverRunPattern(p);
    }
  }

  private upsertRememberedInMemory(rule: RememberedRule): void {
    if (rule.id) {
      const existingIdx = this.remembered.findIndex((r) => r.id === rule.id);
      if (existingIdx >= 0) {
        this.remembered[existingIdx] = rule;
        return;
      }
    }
    this.remembered.push(rule);
  }

  clampPermissionMode(mode: PermissionMode): PermissionMode {
    return applyManagedPolicyToPermissionMode(mode, this.managedPolicy);
  }

  clampAutonomyLevel(level: AutonomyLevel): AutonomyLevel {
    return applyManagedPolicyToAutonomyLevel(level, this.managedPolicy);
  }

  requiresOsContainment(): boolean {
    return this.managedPolicy?.limits?.requireOsContainment === true;
  }

  clearSemanticCache(): void {
    this.semanticAllowCache.clear();
  }

  private compileNeverRunPattern(
    input: { readonly id?: string | undefined; readonly pattern: string; readonly label?: string | undefined },
    defaultLabelPrefix: string,
  ): CompiledNeverRunPattern {
    const trimmed = input.pattern.trim();
    if (!trimmed) throw new Error('never-run pattern cannot be empty');
    const re = patternAnywhere(trimmed);
    const id = input.id?.trim() || `nr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const label = givenNote({ pattern: trimmed, label: input.label }) ?? `${defaultLabelPrefix} "${trimmed}"`;
    return { id, pattern: trimmed, re, label };
  }

  addNeverRunPattern(input: { readonly id?: string | undefined; readonly pattern: string; readonly label?: string | undefined }): NeverRunPattern {
    const compiled = this.compileNeverRunPattern(input, YOUR_NEVER_RUN);
    this.customNeverRun.push(compiled);
    this.semanticAllowCache.clear();
    return { id: compiled.id, pattern: compiled.pattern, label: compiled.label };
  }

  listNeverRunPatterns(): NeverRunPattern[] {
    return this.customNeverRun.map(({ id, pattern, label }) => ({ id, pattern, label }));
  }

  removeNeverRunPattern(id: string): boolean {
    const idx = this.customNeverRun.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    this.customNeverRun.splice(idx, 1);
    this.semanticAllowCache.clear();
    return true;
  }

  /**
   * Register volatile in-memory policy-pack rules and never-run patterns for `packId`.
   * Never persists rules into `ruleStore` (SQLite `permission_rules`) and never leaks
   * pack patterns into `listNeverRunPatterns()` (owner `permissions.neverRun` settings).
   * Packs at trust tier `'limited'` (default) may ONLY register restrictive (`deny`, `ask`, `neverRun`) rules.
   */
  setPolicyPackRules(
    packId: string,
    rules: readonly PolicyPackRule[],
    neverRunPatterns?: readonly (string | { readonly id?: string | undefined; readonly pattern: string; readonly label?: string | undefined })[],
    options?: {
      readonly trustTier?: 'trusted' | 'limited' | undefined;
      /** The folders attached to a session besides its own. */
      readonly attachedFoldersOf?: ((sessionId: string) => readonly string[]) | undefined;
    },
  ): void {
    const cleanPackId = packId.trim();
    if (!cleanPackId) throw new Error('policy pack ID cannot be empty');
    const trustTier = options?.trustTier ?? 'limited';

    const byId = new Map<string, CompiledPolicyPackRule>();
    let seq = 0;
    for (const rule of rules) {
      seq += 1;
      const toolName = rule.toolName.trim();
      if (!toolName) continue;
      if (rule.scope === 'once') continue;
      if (rule.action === 'allow' && trustTier !== 'trusted') {
        throw new Error(
          `Policy pack "${cleanPackId}" at trust tier "${trustTier}" cannot register "allow" rules; only restrictive ("deny", "ask", neverRun) rules are permitted.`,
        );
      }
      const id = rule.id?.trim() || `ppack_${cleanPackId}_${seq}`;
      const compiled: CompiledPolicyPackRule = {
        id,
        packId: cleanPackId,
        scope: rule.scope ?? 'always',
        ...(rule.sessionId !== undefined ? { sessionId: rule.sessionId } : {}),
        ...(rule.workspaceRoot !== undefined ? { workspaceRoot: rule.workspaceRoot } : {}),
        toolName,
        ...(rule.commandPrefix !== undefined ? { commandPrefix: rule.commandPrefix } : {}),
        ...(rule.commandPattern !== undefined ? { commandPattern: rule.commandPattern } : {}),
        ...(rule.pathPrefix !== undefined ? { pathPrefix: rule.pathPrefix } : {}),
        action: rule.action,
        ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
      };
      byId.set(id, compiled);
    }

    const compiledNeverRun: CompiledNeverRunPattern[] = [];
    let nrSeq = 0;
    for (const item of neverRunPatterns ?? []) {
      nrSeq += 1;
      const rawPattern = typeof item === 'string' ? item : item.pattern;
      if (!rawPattern.trim()) continue;
      const compiled = this.compileNeverRunPattern(
        typeof item === 'string'
          ? { id: `ppack_nr_${cleanPackId}_${nrSeq}`, pattern: item, label: `Policy pack ${cleanPackId}` }
          : {
              id: item.id?.trim() || `ppack_nr_${cleanPackId}_${nrSeq}`,
              pattern: item.pattern,
              label: item.label?.trim() || `Policy pack ${cleanPackId}`,
            },
        `policy pack ${cleanPackId} never-run rule`,
      );
      compiledNeverRun.push(compiled);
    }

    if (byId.size > 0) {
      this.policyPackRules.set(cleanPackId, [...byId.values()]);
    } else {
      this.policyPackRules.delete(cleanPackId);
    }
    if (compiledNeverRun.length > 0) {
      this.policyPackNeverRun.set(cleanPackId, compiledNeverRun);
    } else {
      this.policyPackNeverRun.delete(cleanPackId);
    }
    if (options?.attachedFoldersOf) this.attachedFoldersOf.set(cleanPackId, options.attachedFoldersOf);
    else this.attachedFoldersOf.delete(cleanPackId);
    this.semanticAllowCache.clear();
  }

  /** Clear all volatile in-memory policy-pack rules and never-run patterns owned by `packId`. */
  clearPolicyPackRules(packId: string): boolean {
    const removedRules = this.policyPackRules.delete(packId);
    const removedNeverRun = this.policyPackNeverRun.delete(packId);
    this.attachedFoldersOf.delete(packId);
    if (removedRules || removedNeverRun) {
      this.semanticAllowCache.clear();
      return true;
    }
    return false;
  }

  setJevEvaluator(jev: JevEvaluator | undefined): void {
    this.jev = jev;
    this.setModelFailure(jev?.cannotAnswer);
    this.semanticAllowCache.clear();
  }

  /**
   * The level High acts like while no decision model answers. Medium always asks then, as Low does. Where the managed policy
   * allows no level as high as Max, High asks then as well.
   */
  highWithoutModel(): 'max' | 'low' {
    return this.clampPermissionMode('just-vibes') === 'just-vibes' ? 'max' : 'low';
  }

  /** The decision model that is set did not answer the last time it was asked. */
  isModelFailing(): boolean {
    return this.modelFailure !== undefined;
  }

  /** Why it did not, one of `JUDGMENT_FAILURE_REASONS` where that is known. */
  whyModelFails(): string | undefined {
    return this.modelFailure;
  }

  /** Something else than a check of an action found out whether the decision model answers. */
  noteModelAnswers(answers: boolean): void {
    this.setModelFailure(answers ? undefined : 'targets-slow');
  }

  /** Something else than a check of an action got no answer, because of the server. */
  noteModelFails(reason: string): void {
    this.setModelFailure(reason);
  }

  /** The model answered another question. That ends what its server failed with, but not what it can't do with an action. */
  noteModelAnswered(): void {
    if (this.modelFailure !== undefined && isServerFailure(this.modelFailure)) this.setModelFailure(undefined);
  }

  private setModelFailure(reason: string | undefined): void {
    if (reason === this.modelFailure) return;
    this.modelFailure = reason;
    this.onModelFailure?.();
  }

  listRules(): readonly RememberedRule[] {
    return [...this.remembered];
  }

  /** Reload durable rules from the backing `ruleStore` (e.g. after `import-v3`), keeping active session-scoped rules intact. */
  reloadRules(): void {
    if (!this.ruleStore) return;
    const sessionRules = this.remembered.filter((r) => r.scope === 'session');
    this.remembered.length = 0;
    for (const rule of this.ruleStore.load()) {
      this.upsertRememberedInMemory(rule);
    }
    for (const rule of sessionRules) {
      this.upsertRememberedInMemory(rule);
    }
    this.semanticAllowCache.clear();
  }

  revokeRule(id: string): boolean {
    let removedMemory = false;
    for (let i = this.remembered.length - 1; i >= 0; i -= 1) {
      if (this.remembered[i]!.id === id) {
        this.remembered.splice(i, 1);
        removedMemory = true;
      }
    }
    const removedPersisted = this.ruleStore?.revoke?.(id) ?? false;
    if (removedMemory || removedPersisted) {
      this.semanticAllowCache.clear();
    }
    return removedMemory || removedPersisted;
  }

  /** False when the rule is refused, because the path it allows would cover too much or names no place. */
  remember(rule: {
    readonly id?: string;
    readonly scope: ApprovalScope;
    readonly sessionId?: string;
    readonly workspaceRoot?: string;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly matchKey?: string | undefined;
    readonly covers?: string | undefined;
    readonly host?: string | undefined;
    readonly inAdvance?: boolean | undefined;
    readonly action: 'allow' | 'deny';
  }): boolean {
    if (rule.scope === 'once') return true;
    let canonicalPathPrefix = rule.pathPrefix;
    if (rule.action === 'allow' && rule.pathPrefix !== undefined) {
      const homeDir = process.env['HOME']?.trim() || homedir();
      const validated = validateAllowPathPrefix(rule.pathPrefix, rule.workspaceRoot, rule.scope, homeDir);
      if (!validated.ok) {
        // Refuse to store overbroad (`/`, `~`, `$HOME`, workspace-root `.`) or unresolved relative `allow` path prefixes.
        return false;
      }
      canonicalPathPrefix = validated.lexPrefix;
    }
    const stored: RememberedRule = {
      ...rule,
      ...(canonicalPathPrefix !== undefined ? { pathPrefix: canonicalPathPrefix } : {}),
      id: rule.id ?? `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    };
    this.upsertRememberedInMemory(stored);
    this.semanticAllowCache.clear();
    if (stored.scope === 'workspace' || stored.scope === 'always') {
      this.ruleStore?.save(stored);
    }
    return true;
  }

  private matchMemory(
    req: PolicyRequest,
    filterAction?: 'allow' | 'deny',
    precomputed?: ReadOfRequest,
  ):FoundRule<RememberedRule> | undefined {
    return matchRulesFromList(this.rulesWhereItRuns(req), req, filterAction, precomputed);
  }

  /** The SSH host this call goes to. */
  hostOf({ toolName, rawInput }: PolicyRequest): CallHost | undefined {
    return rawInput && this.findHost?.(toolName, rawInput);
  }

  /** Whether this call only runs once the user has confirmed exactly this one. */
  needsUser({ toolName, rawInput }: PolicyRequest): boolean {
    return rawInput !== undefined && this.isForUser?.(toolName, rawInput) === true;
  }

  /** What this call acts on, as it is known now, when its input names that by an ID. */
  targetOf({ toolName, rawInput }: Pick<PolicyRequest, 'toolName' | 'rawInput'>): CallTarget | undefined {
    return rawInput && this.findTarget?.(toolName, rawInput);
  }

  /** The rules without those that are for another SSH host than the one this call goes to. */
  private rulesWhereItRuns(req: PolicyRequest): readonly RememberedRule[] {
    if (this.remembered.every(({ host }) => host === undefined)) return this.remembered;
    const address = this.hostOf(req)?.address;
    return this.remembered.filter(({ host }) => host === undefined || host === address);
  }

  /**
   * What the user said about a tool as a whole: `--allowed-tools`, `--disallowed-tools` and rules without a command or
   * a path. It counts at every level, and for the helpers of the session too.
   */
  matchTool(req: PolicyRequest, action: 'allow' | 'deny', scope?: ApprovalScope): RememberedRule | undefined {
    const tool = req.toolName.trim().toLowerCase();
    return this.remembered.findLast((rule) => {
      if (rule.action !== action || rule.matchKey || rule.commandPrefix || rule.pathPrefix) return false;
      if (scope !== undefined && rule.scope !== scope) return false;
      const name = rule.toolName.trim().toLowerCase();
      if (name !== tool && name !== '*') return false;
      if (!countsInChat(rule, req)) return false;
      if (rule.scope === 'workspace' && !workspaceRootsMatch(rule.workspaceRoot, req.workspaceRoot)) return false;
      if (action === 'deny') return true;
      // Up to 4.3.0 allowing one key file to be read for good was saved like this as well, but without `covers`.
      return (req.riskClass !== 'read' || rule.covers !== undefined) && !hasMalformedRawInputCommands(req);
    });
  }

  /**
   * The answer the user kept for exactly what this request does. It comes before every rule that would ask, unlike a
   * rule for the first words of a command or a path. A tool the user allowed as a whole counts as well.
   */
  matchKept(req: PolicyRequest, deletes: readonly string[], action: 'allow' | 'deny'): RememberedRule | undefined {
    return this.findKept(req, deletes, action) ?? (action === 'allow' ? this.matchTool(req, 'allow') : undefined);
  }

  private findKept(
    req: PolicyRequest,
    deletes: readonly string[],
    action: 'allow' | 'deny',
    isFromCard = false,
  ): RememberedRule | undefined {
    const tool = req.toolName.trim().toLowerCase();
    let same: readonly KeptAnswer[] | undefined;
    const needsUser = this.needsUser(req);
    const rules = this.rulesWhereItRuns(req);
    for (let i = rules.length - 1; i >= 0; i -= 1) {
      const rule = rules[i]!;
      if (!rule.matchKey || rule.action !== action || rule.toolName.trim().toLowerCase() !== tool) continue;
      if (isFromCard && rule.inAdvance) continue;
      if (!countsInChat(rule, req)) continue;
      if (rule.scope === 'workspace' && !workspaceRootsMatch(rule.workspaceRoot, req.workspaceRoot)) continue;
      same ??= [
        sameThing(req, deletes, needsUser),
        // Up to 4.4.0 a refusal of such a call was kept for whatever text is in it
        ...(needsUser && action === 'deny' ? [sameThing(req, deletes)] : []),
      ];
      if (same.some(({ matchKey }) => matchKey === rule.matchKey)) return rule;
    }
    return undefined;
  }

  /**
   * Whether the user allowed exactly this for longer than once, on its card. A tool they allowed as a whole, or with any
   * text, doesn't count, and neither does an answer that was there before the card.
   */
  hasConfirmed(req: PolicyRequest, deletes: readonly string[]): boolean {
    return this.findKept(req, deletes, 'allow', true) !== undefined && (this.needsUser(req) || isKeptAsWhole(req));
  }

  /** The rules of all packs with this action. A path in one that doesn't allow counts from every folder of the session. */
  private packRulesFor(req: PolicyRequest, action: CompiledPolicyPackRule['action']): CompiledPolicyPackRule[] {
    const found: CompiledPolicyPackRule[] = [];
    for (const [packId, rules] of this.policyPackRules) {
      let attached: readonly string[] | undefined;
      for (const rule of rules) {
        if (rule.action !== action) continue;
        if (rule.pathPrefix && action !== 'allow' && !rule.workspaceRoot) {
          attached ??= [...(req.additionalWorkspaceRoots ?? []), ...(this.attachedFoldersOf.get(packId)?.(req.sessionId) ?? [])];
          for (const folder of attached) found.push({ ...rule, workspaceRoot: folder });
        }
        found.push(rule);
      }
    }
    return found;
  }

  private matchPolicyPackRules(
    req: PolicyRequest,
    action: 'allow' | 'deny' | 'ask',
    precomputed?: ReadOfRequest,
  ):FoundRule<CompiledPolicyPackRule> | undefined {
    if (this.policyPackRules.size === 0) return undefined;
    const rules = this.packRulesFor(req, action);
    return rules.length > 0 ? matchRulesFromList(rules, req, action, precomputed) : undefined;
  }

  private policyPackWarnings(req: PolicyRequest): RuleWarning[] {
    const said = new Map<string, RuleWarning>();
    for (const rule of this.packRulesFor(req, 'warn')) {
      if (said.has(rule.id) || !matchRulesFromList([rule], req, 'warn')) continue;
      said.set(rule.id, { id: rule.id, text: `${rule.packId}: ${rule.reason ?? `uses ${req.toolName}`}` });
    }
    return [...said.values()];
  }

  /** Says why a shell command is on GoodVibes' or the user's never-run list. Everything else goes on while a long script is read for that. */
  checkNeverRunAside(command: string, workspaceRoot?: string, stop?: AbortSignal): Promise<string | undefined> {
    return checkNeverRunAside(stop, this.customNeverRun, this.policyPackNeverRun, command, workspaceRoot);
  }

  /** The same at once. For what is short: everything else stands still until it is done. */
  checkNeverRun(
    command: string,
    workspaceRoot?: string,
    rawInput?: Readonly<Record<string, unknown>>,
  ): string | undefined {
    return remembering(() => checkNeverRunWithPatterns(this.customNeverRun, this.policyPackNeverRun, command, workspaceRoot, rawInput));
  }

  evaluate(rawReq: PolicyRequest): Promise<PolicyDecision> {
    return evaluatePolicyRequest(
      {
        customNeverRun: this.customNeverRun,
        policyPackNeverRun: this.policyPackNeverRun,
        managedPolicy: this.managedPolicy,
        jev: this.jev,
        modelFailing: this.isModelFailing(),
        setModelFailing: (reason) => this.setModelFailure(reason),
        semanticAllowCache: this.semanticAllowCache,
        matchMemory: (req, filterAction, precomputed) => this.matchMemory(req, filterAction, precomputed),
        matchTool: (req, action, scope) => this.matchTool(req, action, scope),
        matchKept: (req, deletes, action) => this.matchKept(req, deletes, action),
        matchPolicyPackRules: (req, action, precomputed) => this.matchPolicyPackRules(req, action, precomputed),
        policyPackWarnings: (req) => this.policyPackWarnings(req),
      },
      { ...rawReq, actsOn: rawReq.actsOn ?? this.targetOf(rawReq) },
    );
  }
}
