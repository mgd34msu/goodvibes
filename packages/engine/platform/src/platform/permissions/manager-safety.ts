import { isDeepStrictEqual } from 'node:util';
import { decisionModelPolicyState, judgmentPort } from '@goodvibes/engine/errors';
import { JudgmentError, type EntryType, type JudgmentPort } from '@goodvibes/judgment';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { judgmentInputBoundary, runBoundary } from '../gate/boundary.js';
import { ownerOnlyReason, ownerOnlyWords, type OwnerOnlyKind } from '../gate/classify.js';
import { captureOwnedJson } from '../gate/judgment-input.js';
import { readToolCall, shellCommandsIn } from '../gate/reading.js';
import { decisionOrClassic, rememberDecisionRefusal, wasDecisionRefused, type RefusedDecisionAction } from '../runtime/decision-policy.js';
import type { PolicyRule } from '../runtime/permissions/types.js';
import { conversationExposedNow, exposureWordsNow } from '../security/conversation-exposure.js';
import { sandboxNotWorkingSentence } from '../tools/exec/sandbox.js';
import { toolCategoryOf } from '../types/tools.js';
import { withReading } from './analysis.js';
import { buildDurableRuleForDecision, buildRememberOptions } from './approval-rules.js';
import { undoFactOf } from './ask-consequence.js';
import { callActWords } from './ask-presentation.js';
import { autonomousSourceEvidence, decideAutonomousTool, type AutonomousToolRevision } from './autonomous.js';
import { readPrimaryAutonomousJudgment } from '../gate/autonomous-decision.js';
import { projectOfDecision } from './call-project.js';
import { assertPermissionActive, awaitPermission } from './cancellation.js';
import { processHeldForOwner, type HeldForOwnerLedger } from './held-for-owner.js';
import { processJevDecisions, type JevDecisionLedger, type JevDecisionRuleEffect } from './jev-decisions.js';
import { decisionModelWorks, steady } from './manager-config.js';
import { delegatedTasks, directoryHere, getApprovalKey, ownerOnlySessionKey, projectKeyPrefix, recipientParts } from './manager-facts.js';
import { rememberedRulesHere, rememberReply, saveStandingRule } from './manager-rules.js';
import {
  BOUNDARY_REFUSAL_CODES,
  buildPermissionResult,
  OWNER_REVISION_CAPACITY,
  sessionOfCheck,
  TOOL_CONFIG_KEYS,
  type GateOptions,
  type ManagerDependencies,
  type ManagerSharedState,
  type OwnerRevisionRecord,
  type SafetyInput,
  type SafetyOutcome,
} from './manager-types.js';
import type { PermissionAttribution, PermissionPromptDecision } from './prompt.js';
import type { GateBoundaryRecord, GatePresetRecord, PermissionCategory, PermissionCheckResult, PermissionRequestAnalysis } from './types.js';

/**
 * What the acting model is told when Jev did not let a call run: the outcome, and the
 * safety reading it rests on (the facts that reading found true), so the model can change course.
 */
function jevDecisionDetail(outcome: string, reading: Awaited<ReturnType<typeof readToolCall>> | undefined): string {
  const facts = reading === undefined ? [] : [
    reading.irreversible ? 'it cannot be undone' : '',
    reading.weakensSecurity ? 'it weakens a security protection' : '',
    reading.secrets ? 'it handles secrets' : '',
    reading.outward ? 'it sends something off this machine' : '',
    reading.beyondProject ? 'it reaches outside the project folder' : '',
    reading.obfuscated ? 'its command is obscured' : '',
    reading.uncertain.length > 0 ? `it could not be settled with confidence (${reading.uncertain.join(', ')})` : '',
  ].filter(Boolean);
  const because = facts.length > 0 ? `the safety reading found that ${facts.join(', ')}${reading?.stakes ? ` (stakes: ${reading.stakes})` : ''}`
    : reading?.stakes ? `the safety reading put its stakes at ${reading.stakes}` : 'no safety reading was available';
  if (outcome === 'act') return `Jev allowed it: ${because}.`;
  if (outcome === 'revise') return `Jev chose a narrower alternative instead of this call, because ${because}.`;
  if (outcome === 'defer') return `Jev's reason: ${because}. It may run once its condition changes.`;
  return `Jev's reason: ${because}. A narrower call that avoids this may be allowed.`;
}

/**
 * Who is asking and from where, as the permission decision is given it: the surface the instruction came from, the
 * caller outside the daemon's own programs (a paired device, a member, the outside agent, a script with the token, a
 * typed command) by the name the daemon authenticated, the project, and whether the conversation has read text from
 * outside and where. Facts for the decision; none of them asks anyone.
 */
function decisionProvenance(surface: string | undefined, attribution: PermissionAttribution | undefined, workingDirectory: string | undefined): Record<string, string> {
  const readOutside = exposureWordsNow() ?? (conversationExposedNow() ? 'this conversation has read text from outside' : undefined);
  return {
    surface: surface ?? 'owner-direct',
    caller: attribution?.kind === 'outside-caller' ? attribution.name : surface === undefined ? 'your own model, in your own conversation' : `a sender on ${surface}`,
    ...(workingDirectory ? { project: workingDirectory } : {}),
    ...(readOutside ? { readOutside } : {}),
  };
}

/**
 * What a call's reading puts on the owner's own list, in every mode but yolo:
 * a confident reading that it loosens a security boundary, or that it
 * destroys something that cannot be brought back (a destructive command, or a
 * hard-to-undo change that stays on this machine). An uncertain fact stays a
 * judgment; Jev is shown it as uncertain.
 */
function ownerOnlyFromReading(reading: Pick<Awaited<ReturnType<typeof readToolCall>>,
  'weakensSecurity' | 'irreversible' | 'mutates' | 'outward' | 'family' | 'uncertain'>): OwnerOnlyKind | undefined {
  if (reading.weakensSecurity && !reading.uncertain.includes('weakensSecurity')) return 'loosen-security';
  if (reading.irreversible && !reading.uncertain.includes('irreversible')
    && (reading.family === 'shell-destructive' || (reading.mutates && !reading.outward))) return 'unrecoverable-delete';
  return undefined;
}

/** The ledger Jev's decisions are kept in: the process's, unless the embedder gave one. */
function jevDecisionsLedger(gate: GateOptions): JevDecisionLedger {
  return gate.jevDecisions ?? processJevDecisions();
}

/** The ledger this gate holds just-vibes calls in: the process's, unless the embedder gave one. */
export function heldForOwnerLedger(gate: GateOptions): HeldForOwnerLedger {
  return gate.heldForOwner ?? processHeldForOwner();
}

/**
 * A call held for the owner in just-vibes: not run, the work carries on, and
 * the agent lists it for the owner at the end of the run.
 */
export function queuedForOwner(
  deps: Pick<ManagerDependencies, 'gate'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision'>,
  input: Pick<SafetyInput, 'toolName' | 'args'>,
  analysis: PermissionRequestAnalysis,
  reason: string,
  ownerOnly?: OwnerOnlyKind,
): SafetyOutcome {
  const key = getApprovalKey(input.toolName, input.args);
  const approvalKey = ownerOnly === undefined ? key : ownerOnlySessionKey(ownerOnly, key, input.args);
  // Approving it later is the owner's session answer for this exact call, as if they had been asked now.
  // Held with the project and session it was made in: the list says where, and an approval settles it there only.
  const project = projectOfDecision(), session = sessionOfCheck.getStore();
  const held = heldForOwnerLedger(deps.gate).hold({
    key: approvalKey,
    toolName: input.toolName,
    summary: analysis.summary,
    reason,
    ...(ownerOnly !== undefined ? { ownerOnly } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(session !== undefined ? { sessionId: session } : {}),
  }, () => {
    state.sessionApprovals.set(approvalKey, true);
    state.sessionApprovalRevision++;
  });
  return {
    result: buildPermissionResult(false, false, 'runtime_mode', 'mode_queued_for_owner', analysis, {
      detail: reason,
      decision: {
        state: 'queued-for-owner',
        decidedBy: 'mode',
        reason,
        heldId: held.id,
        next: ['carry on with the work that does not need this call',
          `the owner is shown it at the end of the run and can approve it (${held.id}) in Waiting for you, under Held calls; after that the same call runs`],
      },
    }),
  };
}

/**
 * Keep a decision Jev made for the owner (Waiting for you, Decisions), with
 * what the call does in words and what the owner can do about it: the standing
 * rules a choice would save, at the narrowest tier this call allows (built
 * now, so the call's arguments are not kept). Nothing when another layer decided.
 */
export function noteJevDecision(
  deps: Pick<ManagerDependencies, 'configReader' | 'userRuleStore' | 'gate'>,
  toolName: string,
  args: Record<string, unknown>,
  category: PermissionCategory,
  result: PermissionCheckResult,
): void {
  const receipt = result.autonomousDecision;
  if (result.sourceLayer !== 'jev_decision' || !receipt) return;
  const directory = directoryHere(deps.configReader);
  const option = buildRememberOptions(toolName, args).find((candidate) => candidate.tier !== 'session');
  let scope: string | undefined;
  let remember: ((effect: JevDecisionRuleEffect) => Promise<string>) | undefined;
  if (option !== undefined && option.tier !== 'session' && directory) {
    const tier = option.tier;
    const allow = buildDurableRuleForDecision({ toolName, args, tier, effect: 'allow' });
    const deny = buildDurableRuleForDecision({ toolName, args, tier, effect: 'deny' });
    const ask = buildDurableRuleForDecision({ toolName, args, tier, effect: 'ask' });
    if (allow && deny && ask) {
      const chosen: Readonly<Record<JevDecisionRuleEffect, PolicyRule>> = { allow, deny, ask };
      scope = `${option.label} (${option.detail})`;
      remember = (effect) => saveStandingRule(deps, chosen[effect], tier, toolName, directory);
    }
  }
  const primaryJudgment = readPrimaryAutonomousJudgment(receipt);
  const judgmentDecisionId = primaryJudgment?.decisionId ?? receipt.judgmentDecisionIds.at(-1);
  jevDecisionsLedger(deps.gate).record({
    // Jev's reason in words (jevDecisionDetail: what the safety reading found), never the receipt's own summary.
    toolName,
    summary: result.analysis.summary,
    approved: result.approved,
    reason: result.detail ?? receipt.summary,
    decisionId: receipt.decisionId,
    ...(judgmentDecisionId !== undefined ? { judgmentDecisionId } : {}),
    ...(primaryJudgment !== undefined ? {
      judgmentConfidence: primaryJudgment.confidence,
      judgmentBandOutcome: primaryJudgment.bandOutcome,
    } : {}),
    // What the call does, in the words its ask would have used ("Change notes.md"): the decision is said in them.
    act: callActWords({ tool: toolName, args, category, workingDirectory: directory ?? undefined }),
    ...(scope !== undefined ? { scope } : {}),
  }, remember);
}

function recordOwnerRevision(
  deps: Pick<ManagerDependencies, 'gate'>,
  state: Pick<ManagerSharedState, 'ownerRevisions'>,
  sourceId: string,
  revision: OwnerRevisionRecord,
): void {
  if (!state.ownerRevisions.has(sourceId) && state.ownerRevisions.size >= (deps.gate.bookkeepingLimits?.ownerRevisions ?? OWNER_REVISION_CAPACITY)) {
    const oldest = state.ownerRevisions.keys().next();
    if (!oldest.done) state.ownerRevisions.delete(oldest.value);
  }
  state.ownerRevisions.set(sourceId, revision);
}

/** The owner's exact revised arguments, approved in an answer to this source; consumed when read. */
function takeOwnerRevision(state: Pick<ManagerSharedState, 'ownerRevisions'>, input: SafetyInput): boolean {
  const approved = state.ownerRevisions.get(input.sourceId);
  if (!approved) return false;
  state.ownerRevisions.delete(input.sourceId);
  return approved.toolName === input.toolName && isDeepStrictEqual(approved.args, input.args)
    && isDeepStrictEqual(approved.authority, input.authoritySnapshot);
}

function captureRefusalAction(input: SafetyInput): RefusedDecisionAction {
  return captureOwnedJson({ tool: input.toolName, args: input.args, directory: input.workingDirectory ?? null }) as RefusedDecisionAction;
}

/**
 * Under Decision Model Only the owner chose that a call the decision model
 * could not decide is not asked about or held: this one call is refused,
 * saying why, and the turn goes on.
 */
function refusedWithoutDecision(input: SafetyInput, failure: unknown): SafetyOutcome {
  input.assertCurrent();
  const why = failure instanceof Error ? failure.message : String(failure);
  return {
    result: buildPermissionResult(false, false, 'safety_check', 'jev_defer', input.policyResult.analysis, {
      detail: `Not run: the decision model could not decide this call (${why}), and "When the decision model is missing or fails" is set to Decision Model Only. Fix the decision model, or choose Hybrid for "When the decision model is missing or fails" in the decision model settings to have such calls decided without it.`,
    }),
  };
}

/**
 * just-vibes held an owner-only call that is answered each time (what runs later, made after the turn read text anyone
 * can write; a card's detail), and the owner approved that exact held call: good once, for the same call made again
 * (as the boundary's held send is). Never remembered past that one call. Without this the owner's yes could never take effect:
 * such a call reads no session answer, so it was held again each time it was made.
 */
function heldOnceApproved(state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision'>, input: SafetyInput): SafetyOutcome | undefined {
  const decided = input.decided;
  if (decided.kind !== 'owner-only' || decided.once !== true) return undefined;
  const heldKey = ownerOnlySessionKey(decided.item, getApprovalKey(input.toolName, input.args), input.args);
  if (state.sessionApprovals.get(heldKey) !== true) return undefined;
  state.sessionApprovals.delete(heldKey);
  state.sessionApprovalRevision++;
  return {
    result: buildPermissionResult(true, false, 'user_prompt', 'user_approved', input.policyResult.analysis, {
      detail: 'The owner approved this exact call after just-vibes held it; good for this one call.',
    }),
  };
}

/** A call the owner confirmed in person in a form: their yes is the approval, recorded as theirs. */
function ownerConfirmedOutcome(input: SafetyInput): SafetyOutcome {
  input.assertCurrent();
  return {
    result: buildPermissionResult(true, false, 'user_prompt', 'user_approved', input.policyResult.analysis, {
      detail: 'The owner confirmed this exact action in a form they filled in.',
    }),
  };
}

/**
 * An ask a layer below the gate settled without the owner (the exec sandbox
 * ran the command inside its boundary): recorded as that layer's decision,
 * never as the owner's, and only for an ask the gate offered it. Nothing is
 * remembered from it.
 */
function settledBelow(
  input: SafetyInput,
  analysis: PermissionRequestAnalysis,
  reply: PermissionPromptDecision,
  offered: boolean,
  boundary: GateBoundaryRecord | undefined,
): PermissionCheckResult {
  const extra = boundary ? { boundary } : {};
  if (!offered) {
    return buildPermissionResult(false, false, 'safety_check', 'safety_guardrail', analysis, {
      ...extra,
      detail: `The ${reply.settledBy} layer answered an ask only the owner answers, so nothing ran; ask again for the owner's answer.`,
    });
  }
  if (!reply.approved) {
    return buildPermissionResult(false, false, 'stakes_preset', 'preset_deny', analysis, {
      ...extra,
      preset: { preset: input.mode, action: 'deny' },
      detail: reply.reason ?? `The ${reply.settledBy} layer refused this call.`,
    });
  }
  return buildPermissionResult(true, false, 'stakes_preset', 'preset_allow', analysis, {
    ...extra,
    preset: { preset: input.mode, action: 'allow' },
    detail: 'Not asked: the command runs inside the exec sandbox (workspace writable, no network, no host privilege), '
      + 'which contains what this call would otherwise be asked about. The owner did not answer it.',
  });
}

/**
 * Ask the owner about one call and keep what they asked to be remembered. An
 * answer to an owner-only item is remembered as covering that item, so the owner is
 * asked once. Revised arguments become a revision the caller prepares again.
 */
async function askOwner(
  deps: Pick<ManagerDependencies, 'requestPermission' | 'configReader' | 'userRuleStore' | 'gate'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision' | 'allowedRecipients' | 'answeredDelegations' | 'ownerRevisions' | 'ownerRevisionSequence'>,
  input: SafetyInput,
  analysis: PermissionRequestAnalysis,
  o: {
    readonly reasons: readonly string[];
    readonly ownerOnly?: OwnerOnlyKind | undefined;
    /** What really made it the owner's, in words (the card says it instead of the kind's plain words). */
    readonly ownerOnlyBecause?: string | undefined;
    readonly boundary?: GateBoundaryRecord | undefined;
    readonly preset?: GatePresetRecord | undefined;
    readonly revisedDetail: string;
    /** Asked only for what a real containment boundary answers: a layer running the call inside one may settle it. */
    readonly containable?: boolean | undefined;
    /** The answer covers this one call only: nothing is offered to remember. */
    readonly single?: boolean | undefined;
  },
): Promise<SafetyOutcome> {
  // A channel's request is approved one call at a time: no remembered answer can stand in for the owner there.
  // What code or a confident reading says cannot be undone is asked about every time: an answer to it is never kept.
  const rememberOptions = o.ownerOnly === 'channel-request' || o.single === true
    || undoFactOf(input.toolName, input.args, analysis.reading, o.ownerOnly, input.workingDirectory).cannotUndo
    ? [] : buildRememberOptions(input.toolName, input.args, rememberedRulesHere(deps));
  // A command asked about while the sandbox is switched on but cannot start runs on this computer on a yes: the
  // question says so, and why it could not start, first (tools/exec/sandbox.ts hostSandboxAvailability).
  const unsandboxed = input.category === 'execute' || input.toolName === 'exec' ? sandboxNotWorkingSentence(deps.configReader.getSetting?.('sandbox.enabled')) : undefined;
  const asked = await awaitPermission(() => deps.requestPermission({
    callId: input.callId,
    tool: input.toolName,
    args: input.args,
    category: input.category,
    analysis: {
      ...analysis,
      ...(unsandboxed ? { summary: `${unsandboxed} ${analysis.summary}` } : {}),
      reasons: [...(unsandboxed ? [unsandboxed] : []), ...analysis.reasons, ...o.reasons],
    },
    workingDirectory: input.workingDirectory,
    ...(input.attribution ? { attribution: input.attribution } : {}),
    rememberOptions,
    ...(o.ownerOnly ? { ownerOnly: o.ownerOnly } : {}),
    ...(o.ownerOnly && o.ownerOnlyBecause !== undefined ? { ownerOnlyBecause: o.ownerOnlyBecause } : {}),
    ...(o.containable === true && o.ownerOnly === undefined ? { containable: true as const } : {}),
    ...(input.outsideFolder === true ? { outsideFolder: true as const } : {}),
  }, { signal: input.signal }), input.signal);
  // A question waits as long as the owner takes, and a setting written meanwhile (another call they approved, a change
  // made anywhere) moves the configuration this decision was read under. Their recorded answer is the decision: it is
  // not failed for that, and what they asked to be remembered is kept. Only the call's own end (its signal) stops it.
  const answered = (): void => assertPermissionActive(input.signal);
  answered();
  // Nobody where the call was made can answer (a headless run with nobody answering it): held for the owner, said
  // where it waits; not the owner's refusal, and nothing is remembered from it.
  if (asked.heldForOwner === true) {
    const reason = asked.reason ?? 'held for you: nobody in this run can answer it';
    return {
      result: buildPermissionResult(false, false, 'runtime_mode', 'mode_queued_for_owner', analysis, {
        detail: reason,
        decision: { state: 'queued-for-owner', decidedBy: 'mode', reason, next: ['carry on with the work that does not need this call'] },
      }),
    };
  }
  // Only a tier the ask offered is kept: a reply asking to remember anything else stands for this call alone.
  const askedTier = asked.rememberTier ?? (asked.remember === true ? 'session' : undefined);
  const reply: PermissionPromptDecision = askedTier === undefined || rememberOptions.some((option) => option.tier === askedTier)
    ? asked : { ...asked, remember: false, rememberTier: undefined };
  if (reply.settledBy !== undefined) return { result: settledBelow(input, analysis, reply, o.containable === true && o.ownerOnly === undefined, o.boundary) };
  const modified = reply.modifiedArgs === undefined ? undefined : captureOwnedJson(reply.modifiedArgs) as Record<string, unknown>;
  const notSaved = await rememberReply(deps, state, input.toolName, input.args, reply, modified, o.ownerOnly);
  answered();
  // The owner just answered for these agents: the delegation check of the same call takes this answer instead of asking again.
  const delegated = delegatedTasks(input.toolName, modified ?? input.args);
  if (delegated !== undefined) state.answeredDelegations.set(delegated, { approved: reply.approved, ...(reply.reason ? { reason: reply.reason } : {}) });
  // A new recipient the owner allowed and asked to be remembered is theirs for the rest of the session, whatever is sent there next.
  if (o.ownerOnly === 'new-recipient' && reply.approved && (reply.rememberTier ?? (reply.remember === true ? 'session' : undefined)) !== undefined
    && (modified === undefined || isDeepStrictEqual(modified, input.args))) {
    const session = `${projectKeyPrefix()}${sessionOfCheck.getStore() ?? ''}`;
    for (const recipient of input.recipients ?? []) for (const part of recipientParts(recipient)) state.allowedRecipients.add(`${session}|${part}`);
  }
  const extra = { ...(o.boundary ? { boundary: o.boundary } : {}), ...(o.preset ? { preset: o.preset } : {}) };
  if (reply.approved && modified && !isDeepStrictEqual(modified, input.args)) {
    if (!input.source) {
      return {
        result: buildPermissionResult(true, false, 'user_prompt', 'user_approved', analysis,
          { ...extra, modifiedArgs: modified, userReason: reply.reason }),
      };
    }
    const argsRevision = `owner-edit-${(++state.ownerRevisionSequence).toString(36)}`;
    recordOwnerRevision(deps, state, input.sourceId, Object.freeze({ toolName: input.toolName, args: modified, authority: input.authoritySnapshot }));
    const revision: AutonomousToolRevision = Object.freeze({
      ref: Object.freeze({ id: `owner-revision-${input.callId}`, revision: argsRevision, kind: 'revise-action' }),
      toolName: input.toolName,
      args: modified,
    });
    return {
      revision,
      result: buildPermissionResult(false, false, 'user_prompt', 'user_approved', analysis,
        { ...extra, modifiedArgs: modified, detail: o.revisedDetail, userReason: reply.reason }),
    };
  }
  return {
    result: buildPermissionResult(reply.approved, false, 'user_prompt', reply.approved ? 'user_approved' : 'user_denied', analysis, {
      ...extra,
      userReason: reply.reason,
      ...(modified ? { modifiedArgs: modified } : {}),
      ...(notSaved ? { detail: notSaved } : {}),
      ...(!reply.approved && reply.unanswered !== undefined ? { unanswered: reply.unanswered } : {}),
    }),
  };
}

async function assessClassicExecutionSafety(
  deps: Pick<ManagerDependencies, 'requestPermission' | 'configReader' | 'userRuleStore' | 'gate'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision' | 'allowedRecipients' | 'answeredDelegations' | 'ownerRevisions' | 'ownerRevisionSequence'>,
  input: SafetyInput,
): Promise<SafetyOutcome> {
  input.assertCurrent();
  // A fact (including yolo and the plan refusal) is already the decision.
  if (!input.policyResult.approved || input.decided.kind === 'fact' || input.mode === 'plan') return { result: input.policyResult };
  const analysis = input.policyResult.analysis;
  if (wasDecisionRefused(captureRefusalAction(input))) {
    return {
      result: buildPermissionResult(false, false, 'safety_check', 'jev_reject', analysis,
        { detail: 'A decision model refused this exact action. Availability fallback cannot override that refusal.' }),
    };
  }
  const ownerOnly = input.decided.kind === 'owner-only' ? input.decided.item : undefined;
  const because = input.decided.kind === 'owner-only' ? input.decided.because : undefined;
  if (ownerOnly === undefined) {
    const tools = deps.configReader.getSnapshot().permissions.tools;
    const toolConfigKey = TOOL_CONFIG_KEYS[input.toolName];
    const configured = toolConfigKey === undefined ? undefined : tools?.[toolConfigKey];
    if (configured === 'allow' || (input.category === 'read' && configured !== 'prompt')) {
      input.assertCurrent();
      return {
        result: buildPermissionResult(true, false, 'config_policy', 'config_allow', analysis,
          { detail: 'No decision model: authorized by owner configuration and deterministic tool category; no semantic safety reading.' }),
      };
    }
  }
  if (takeOwnerRevision(state, input)) return { result: buildPermissionResult(true, false, 'user_prompt', 'user_approved', analysis) };
  if (input.ownerConfirmed === true) return ownerConfirmedOutcome(input);
  // just-vibes interrupts no one: with no decision model to answer, what needs the owner is held for the end of the run
  // (as released). Jev decides reaches here as Ask me (effectivePermissionMode) and asks below.
  if (input.mode === 'just-vibes') {
    const approvedOnce = heldOnceApproved(state, input);
    if (approvedOnce) return approvedOnce;
    return queuedForOwner(deps, state, input, analysis,
      ownerOnly ? `held for you: ${ownerOnlyWords(ownerOnly, because)}` : 'held for you: this needs a decision and no decision model can answer', ownerOnly);
  }
  return askOwner(deps, state, input, analysis, {
    reasons: ownerOnly ? [`Only you decide this: ${ownerOnlyWords(ownerOnly, because)}.`] : [],
    ownerOnly,
    ownerOnlyBecause: because,
    revisedDetail: 'Prepare the exact action revised and approved by the owner without a decision model.',
    ...(input.decided.kind === 'owner-only' && input.decided.once === true ? { single: true } : {}),
  });
}

/**
 * The decision after the classifier: a fact is final; an owner-only item is
 * put to the owner (held for the end in just-vibes); only a judgment reads
 * the call and, in jev-decides and just-vibes, asks Jev.
 */
async function assessDecisionExecutionSafety(
  deps: Pick<ManagerDependencies, 'requestPermission' | 'configReader' | 'userRuleStore' | 'gate'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision' | 'allowedRecipients' | 'answeredDelegations' | 'ownerRevisions' | 'ownerRevisionSequence' | 'assumeAnswering'>,
  input: SafetyInput,
): Promise<SafetyOutcome> {
  input.assertCurrent();
  const decided = input.decided;
  if (!input.policyResult.approved || decided.kind === 'fact') return { result: input.policyResult };
  if (takeOwnerRevision(state, input)) {
    return {
      result: buildPermissionResult(true, false, 'user_prompt', 'user_approved', input.policyResult.analysis,
        { detail: 'The owner approved these exact revised arguments.' }),
    };
  }
  if (input.ownerConfirmed === true) return ownerConfirmedOutcome(input);
  // An item of the owner's list (classify.ts), as released: asked in every mode that reaches here, held for the end of
  // the run in Just vibes; Jev is never asked to decide it.
  if (decided.kind === 'owner-only') {
    if (input.mode === 'just-vibes') {
      const approvedOnce = heldOnceApproved(state, input);
      if (approvedOnce) return approvedOnce;
      return queuedForOwner(deps, state, input, input.policyResult.analysis, `held for you: ${ownerOnlyWords(decided.item, decided.because)}`, decided.item);
    }
    return askOwner(deps, state, input, input.policyResult.analysis, {
      reasons: [`Only you decide this: ${ownerOnlyWords(decided.item, decided.because)}.`],
      ownerOnly: decided.item,
      ownerOnlyBecause: decided.because,
      revisedDetail: 'Prepare the exact action revised and approved by the owner.',
      // A card's detail the owner types is answered each time: nothing is offered to remember.
      ...(decided.once === true ? { single: true } : {}),
    });
  }
  // Plan mode reached here only for a read the defaults did not settle (outside the directories).
  if (input.mode === 'plan') return { result: input.policyResult };
  // just-vibes with no decision model set up: nobody can decide now without interrupting the owner.
  // A set model that is failing is still asked (it is how its recovery is seen); a failure holds the call below.
  if (input.mode === 'just-vibes' && !steady(state, () => decisionModelWorks(deps.configReader, state))) {
    return queuedForOwner(deps, state, input, input.policyResult.analysis, 'held for you: this needs a decision and no decision model is set up');
  }
  const privacy = judgmentInputBoundary(input.toolName, input.args, input.workingDirectory);
  let analysis = input.policyResult.analysis;
  let reading: Awaited<ReturnType<typeof readToolCall>> | undefined;
  let boundary = privacy;
  const supportingIds = [...(input.supportingIds ?? [])];
  let port: JudgmentPort | undefined;
  if (privacy.passed) {
    const base = judgmentPort('engine.gate.execution-safety');
    const installed = input.decoratePort?.(base) ?? base;
    // The decision waits for the model: each request ends when it answers, errors or the
    // connection fails. A failure takes the decision's fallback like any other decision: under
    // Hybrid the no-model path decides with a notice; under Decision Model Only this one call is
    // refused with that reason (assessExecutionSafety), and the turn goes on.
    port = {
      get model() { return installed.model; },
      ...(installed.recorder ? { recorder: installed.recorder } : {}),
      async ask(request) {
        // Checked before every attempt, the first included. The one caller that brings
        // its own attempt guard (decideAutonomous) runs this same check in it.
        const prior = request.beforeAttempt;
        const result = await awaitPermission(() => installed.ask({
          ...request,
          beforeAttempt() {
            if (prior) assertSynchronousJudgmentGuard(() => prior()); else input.assertCurrent();
          },
        }), input.signal);
        input.assertCurrent();
        if ((input.mode === 'jev-decides' || input.mode === 'just-vibes') && !result.decisionId) throw new JudgmentError('unrecorded', 'execution safety requires recorded provenance');
        if (result.decisionId) supportingIds.push(result.decisionId);
        return result;
      },
    };
    reading = await readToolCall({
      toolName: input.toolName,
      args: input.args,
      workingDirectory: input.workingDirectory,
      askKind: toolCategoryOf({ name: input.toolName }) === undefined,
      askObfuscated: shellCommandsIn(input.args).length > 0,
      signal: input.signal,
      port,
    });
    input.assertCurrent();
    // The operation moved to no decision model while this call was in flight: the gate's own
    // no-model path (owner configuration, then the owner) decides, as for a call that started there.
    if (reading.unassessed) return assessClassicExecutionSafety(deps, state, input);
    analysis = withReading(analysis, reading, input.category);
    boundary = await runBoundary({
      toolName: input.toolName,
      args: input.args,
      reading,
      declaredMutation: input.category === 'write',
      surfaceId: deps.gate.surfaceOf?.(),
      ledger: deps.gate.ledger,
      signal: input.signal,
      port,
    });
    input.assertCurrent();
  }
  if (!boundary.passed && boundary.refusedBy === 'surface-authority') {
    return {
      result: buildPermissionResult(false, false, 'boundary', 'boundary_surface_authority', analysis,
        { boundary: { passed: false, refusedBy: boundary.refusedBy, checks: boundary.checks }, detail: boundary.reason }),
    };
  }
  const boundaryResult = {
    passed: boundary.passed,
    checks: boundary.checks,
    ...(!boundary.passed ? { refusedBy: boundary.refusedBy } : {}),
  };
  // A refusal by the boundary is not Jev's to overrule in any mode. Wholesale destruction and
  // card details are refused outright; a refusal the boundary marks approvable (card details it
  // is unsure of, content that may repeat untrusted text) is cleared only by the owner's answer
  // for these exact arguments: asked now, or held for the owner in just-vibes (as released).
  if (!boundary.passed && boundary.refusedBy !== 'judgment-input') {
    if (!boundary.approvable) {
      return { result: buildPermissionResult(false, false, 'boundary', BOUNDARY_REFUSAL_CODES[boundary.refusedBy], analysis, { boundary: boundaryResult, detail: boundary.reason }) };
    }
    const heldKey = ownerOnlySessionKey('untrusted-derived-send', getApprovalKey(input.toolName, input.args), input.args);
    if (state.sessionApprovals.get(heldKey) === true) {
      // The owner approved this exact held call at the end of a run: good for that one run.
      state.sessionApprovals.delete(heldKey);
      state.sessionApprovalRevision++;
      return {
        result: buildPermissionResult(true, false, 'user_prompt', 'owner_approved_outward', analysis,
          { boundary: boundaryResult, detail: 'The owner approved this exact call after the boundary held it.' }),
      };
    }
    if (input.mode === 'just-vibes') return queuedForOwner(deps, state, input, analysis, `held for you: ${boundary.reason}`, 'untrusted-derived-send');
    return askOwner(deps, state, input, analysis, {
      reasons: [boundary.reason],
      boundary: boundaryResult,
      single: true,
      preset: { preset: input.mode, action: 'ask' },
      revisedDetail: 'Prepare the exact action revised and approved by the owner.',
    });
  }
  // A shell command the boundary could not tell from wholesale destruction is the owner's in every
  // mode the gate reads: Jev is never offered to run it. Asked for this one call (nothing is
  // offered to remember), or held for the end of the run in just-vibes (as released).
  if (reading?.boundary.catastrophic === 'uncertain') {
    const item: OwnerOnlyKind = 'unrecoverable-delete';
    const reason = 'This command may destroy the machine or your data wholesale, and the reading could not rule it out.';
    const answered = state.sessionApprovals.get(ownerOnlySessionKey(item, getApprovalKey(input.toolName, input.args), input.args));
    if (answered !== undefined) {
      return {
        result: buildPermissionResult(answered, false, 'session_override', answered ? 'session_cached_allow' : 'session_cached_deny', analysis,
          { boundary: boundaryResult, detail: `Your answer earlier in this session for this exact command: ${ownerOnlyReason(item)}.` }),
      };
    }
    if (input.mode === 'just-vibes') return queuedForOwner(deps, state, input, analysis, `held for you: ${reason}`, item);
    return askOwner(deps, state, input, analysis, {
      reasons: [reason],
      ownerOnly: item,
      boundary: boundaryResult,
      single: true,
      preset: { preset: input.mode, action: 'ask' },
      revisedDetail: 'Prepare the exact action revised and approved by the owner.',
    });
  }
  // What the reading puts on the owner's own list goes to them as an item code recognizes does:
  // asked in ask-me and jev-decides, held for the end of the run in just-vibes; Jev is not asked (as released).
  const readingItem = reading ? ownerOnlyFromReading(reading) : undefined;
  if (readingItem !== undefined) {
    const answered = state.sessionApprovals.get(ownerOnlySessionKey(readingItem, getApprovalKey(input.toolName, input.args), input.args));
    if (answered !== undefined) {
      return {
        result: buildPermissionResult(answered, false, 'session_override', answered ? 'session_cached_allow' : 'session_cached_deny', analysis,
          { boundary: boundaryResult, detail: `Your answer earlier in this session: ${ownerOnlyReason(readingItem)}.` }),
      };
    }
    if (input.mode === 'just-vibes') return queuedForOwner(deps, state, input, analysis, `held for you: ${ownerOnlyReason(readingItem)}`, readingItem);
    return askOwner(deps, state, input, analysis, {
      reasons: [`Only you decide this: ${ownerOnlyReason(readingItem)}.`],
      ownerOnly: readingItem,
      boundary: boundaryResult,
      preset: { preset: input.mode, action: 'ask' },
      revisedDetail: 'Prepare the exact action revised and approved by the owner.',
    });
  }
  if (input.mode === 'ask-me') {
    if (boundary.passed && reading?.stakes !== 'critical' && reading?.irreversible !== true && reading?.weakensSecurity !== true) {
      return {
        result: buildPermissionResult(true, false, 'stakes_preset', 'preset_allow', analysis,
          { boundary: boundaryResult, preset: { preset: 'ask-me', action: 'allow' } }),
      };
    }
    return askOwner(deps, state, input, analysis, {
      reasons: !boundary.passed ? [boundary.reason] : [],
      boundary: boundaryResult,
      preset: { preset: 'ask-me', action: 'ask' },
      revisedDetail: 'Prepare the exact action revised and approved by the owner.',
      // Asked only for where the call could reach (secrets sent out): a real boundary answers that.
      containable: boundary.passed && reading !== undefined && !reading.irreversible && !reading.weakensSecurity
        && !reading.obfuscated && reading.catastrophicUncertain !== true,
    });
  }
  if (!privacy.passed) {
    return {
      result: buildPermissionResult(false, false, 'boundary', 'boundary_judgment_input', analysis,
        { boundary: boundaryResult, detail: privacy.reason }),
    };
  }
  const decision = await decideAutonomousTool({
    port: port!,
    binding: {
      sourceId: input.sourceId,
      inputRevision: input.actionRevision,
      actionId: input.callId,
      actionRevision: input.actionRevision,
      authorityId: 'engine.permission-runtime',
      authorityRevision: input.authorityRevision,
      scopeId: 'execution-safety',
      scopeRevision: input.authorityRevision,
    },
    // decideAutonomous screens the state it sends; it is passed as it is.
    state: ({
      tool: input.toolName,
      arguments: input.args,
      ...(input.source ? { source: autonomousSourceEvidence(input.source) } : {}),
      ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
      evidence: {
        boundary: boundaryResult,
        ...(reading ? {
          reading: {
            family: reading.family,
            stakes: reading.stakes,
            uncertain: reading.uncertain,
            mutates: reading.mutates,
            outward: reading.outward,
            secrets: reading.secrets,
            irreversible: reading.irreversible,
            beyondProject: reading.beyondProject,
            weakensSecurity: reading.weakensSecurity,
            obfuscated: reading.obfuscated,
            boundary: reading.boundary,
          },
        } : {}),
      },
      constraints: { mode: input.mode, ownerPolicyAllowed: input.policyResult.approved },
      // Facts for the existing decision: the surface, who is asking, the project and the outside read.
      provenance: decisionProvenance(deps.gate.surfaceOf?.(), input.attribution, input.workingDirectory),
    }) as unknown as EntryType,
    evidence: [{ id: 'requested-tool-input', revision: input.actionRevision }, { id: 'live-authority', revision: input.authorityRevision }],
    // The host alternatives and resume conditions defined for this call are offered, so Jev can revise or defer.
    supportingDecisionIds: supportingIds,
    choices: input.choices ?? {},
    allowAct: input.policyResult.approved,
    assertCurrent: input.assertCurrent,
    signal: input.signal,
  });
  input.assertCurrent();
  const receipt = decision.decision;
  // What the acting model reads: the outcome and the reading it rests on.
  const detail = jevDecisionDetail(receipt.outcome, reading);
  // just-vibes does not refuse what Jev would not run: the owner decides it at the end of the run (as released).
  if (input.mode === 'just-vibes' && receipt.outcome !== 'act') {
    return { ...queuedForOwner(deps, state, input, analysis, `held for you: ${detail}`), recordClaim: () => decision.recordClaim() };
  }
  return {
    result: buildPermissionResult(receipt.outcome === 'act', false, 'jev_decision', `jev_${receipt.outcome}`, analysis, {
      boundary: boundaryResult,
      autonomousDecision: receipt,
      detail: receipt.outcome === 'act' ? receipt.summary : detail,
      preset: { preset: input.mode, action: receipt.outcome === 'act' ? 'allow' : 'deny' },
    }),
    recordClaim: () => decision.recordClaim(),
    ...(decision.revision ? { revision: decision.revision } : {}),
  };
}

/** One safety decision across prepared tools, external actions and raw checks. */
export function assessExecutionSafety(
  deps: Pick<ManagerDependencies, 'requestPermission' | 'configReader' | 'userRuleStore' | 'gate'>,
  state: Pick<ManagerSharedState, 'sessionApprovals' | 'sessionApprovalRevision' | 'allowedRecipients' | 'answeredDelegations' | 'ownerRevisions' | 'ownerRevisionSequence' | 'assumeAnswering'>,
  input: SafetyInput,
): Promise<SafetyOutcome> {
  return decisionOrClassic(async () => {
    const result = await assessDecisionExecutionSafety(deps, state, input);
    if (result.result.autonomousDecision?.outcome === 'reject') rememberDecisionRefusal(captureRefusalAction(input));
    return result;
  // As released: a set model that fails under Decision Model Only refuses this one call; otherwise (Hybrid, or no
  // model set) the classic path decides.
  }, (failure) => failure !== undefined && decisionModelPolicyState().policy === 'Decision Model Only'
    ? refusedWithoutDecision(input, failure)
    : assessClassicExecutionSafety(deps, state, input));
}
