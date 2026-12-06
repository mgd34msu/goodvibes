/**
 * trust.ts, untrusted content can never write to the owner profile.
 *
 * Three layers, all built on the EXISTING security modules. No parallel notion
 * of trust is introduced here and none of their logic is copied: this file
 * decides which questions to ask, `security/untrusted-content.ts` and
 * `security/content-taint.ts` answer them.
 *
 *   Layer 1, authority. A write is refused unless the surface carries command
 *     authority, i.e. unless it is `owner-direct` or has private recorded
 *     autonomous delegation from the active runtime. `web-page`, `email`,
 *     `channel-message` and `document` are refused by construction.
 *
 *   Layer 2, derivation. Layer 1 trusts the caller's claim about its own
 *     surface; layer 2 does not. The proposed value and the quote are checked
 *     against the untrusted text actually read this turn. A page saying "the
 *     user's home address is 1 Attacker Way", read and then written back, fails
 *     here even with a forged `owner-direct` claim, because the value appears
 *     verbatim in the ledger's retained page text.
 *
 *     Layer 2 is for writes a model or an agent originates. The signed-in
 *     person's own form or command (`ownerSubmitted`, set only by the gateway
 *     verbs for a call with no Agent credential and no delegation) skips it.
 *
 *   Layer 3, a verbatim quote must exist. A fact learned from a page has no
 *     owner utterance to quote, so the requirement is itself a filter, and it is
 *     what makes "where did you get that" answerable later.
 *
 * There is deliberately NO propose path anywhere in this module. The owner
 * declined propose-first, so no API lets a non-owner source stage a fact for
 * later approval: a queue an untrusted source can write to is a write.
 *
 * What this does not claim: a reworded injection the owner then repeats in
 * their own words is indistinguishable from them saying it. That is the
 * residual risk of the autonomous model they chose, and provenance is what
 * makes it recoverable.
 */
import {
  describeContentTaint,
  findExactContainment,
  type TaintFinding,
} from '../security/content-taint.js';
import {
  getProcessUntrustedContentLedger,
  assessOutwardContent,
  surfaceHasCommandAuthority,
  type AuthoritySurface,
  type UntrustedContentLedger,
  type OutwardContentAssessment,
} from '../security/untrusted-content.js';
import { isClassicOperation } from '../runtime/decision-policy.js';
import { canonicalProfileSection, profileFieldById } from './fields.js';
import { readProfileDelegation, type ProfileMutationOptions } from './delegation.js';

export interface ProfileWriteAttempt {
  /** The surface claiming to make this write. */
  readonly authority: AuthoritySurface | 'autonomous';
  /** The mechanical field, or `null`/omitted for a prose bullet. */
  readonly fieldId?: string | null | undefined;
  /** The text about to land in the file. */
  readonly value: string;
  /** The owner's verbatim words; autonomous delegation carries no human quote. */
  readonly said: string;
  /**
   * The section heading a prose bullet will land under, when there is one.
   *
   * Checked because `appendProse` CREATES `## <section>` when no existing
   * heading matches, so an unchecked section is a second way for text lifted
   * off a page to reach the file, as structure rather than as a claim, but
   * reaching it all the same. Omitted for a mechanical field, which lands in a
   * section chosen by the field registry rather than by the caller.
   */
  readonly section?: string | undefined;
  /** Defaults to the process ledger, which is what production wants. */
  readonly ledger?: UntrustedContentLedger | undefined;
}

export interface ProfileWriteDecision {
  readonly allowed: boolean;
  /** Null exactly when allowed. Names the origin and the overlap when it is a taint refusal. */
  readonly reason: string | null;
  /** The overlapping text, when layer 2 refused. Empty otherwise. */
  readonly taint: readonly TaintFinding[];
}

const ALLOWED: ProfileWriteDecision = { allowed: true, reason: null, taint: [] };

function refuse(reason: string, taint: readonly TaintFinding[] = []): ProfileWriteDecision {
  return { allowed: false, reason, taint };
}

/** What the refusal calls this write, so an operator recognises it. */
function describeTarget(fieldId: string | null | undefined): string {
  if (fieldId === null || fieldId === undefined) return 'adding a note to your profile';
  const def = profileFieldById(fieldId);
  return `saving your ${def?.label ?? fieldId} to your profile`;
}

/** The name of the thing a removal is aimed at. */
function describeRemovalTarget(fieldId: string | null | undefined): string {
  if (fieldId === null || fieldId === undefined) return 'a note in your profile';
  const def = profileFieldById(fieldId);
  return `your ${def?.label ?? fieldId}`;
}

/** Why a model's write could not be compared with what was read from outside, in the owner's terms. */
function describeUncheckable(reason: Extract<OutwardContentAssessment, { kind: 'incomplete' }>['reason']): string {
  switch (reason) {
    case 'missing-sources':
      return 'a message or page read earlier was not kept whole, so it cannot be checked whether this repeats something a stranger wrote.';
    case 'protected-input':
      return 'it holds protected material (such as a secret), which is never sent to the decision model, so it cannot be checked whether this repeats something a stranger wrote.';
    case 'over-limit':
      return 'it is too long to check whether it repeats something a stranger wrote; a shorter line can be checked.';
    case 'missing-content':
      return 'the write did not say what it is about to save, so it cannot be checked.';
    case 'decision-model-disabled':
      return 'it could not be checked whether this repeats something a stranger wrote.';
  }
}

/** No-authority refusal wording, shared by both gates so they read alike. */
function noAuthority(action: string, authority: AuthoritySurface | 'autonomous', verb: string): string {
  return (
    `Refused ${action}: content from ${authority} carries no command authority, so it cannot ${verb} `
    + 'facts about you. Only you, speaking directly to the runtime, can.'
  );
}

/**
 * Layer 2, run as TWO passes over the same sources, refusing if either finds
 * derivation.
 *
 *  - Pass 1 is the Jev derivation reading (security/content-taint.ts) over a
 *    window one turn boundary wide: does the value, the owner's quoted words
 *    or the section heading carry an instruction, claim or specific value
 *    lifted from a page or message, including reworded and partly quoted
 *    forms?
 *  - Pass 2 is exact containment of the value over EVERYTHING retained: an
 *    email address, a phone number or an alias found verbatim in something a
 *    stranger wrote.
 */
async function findProfileTaint(
  value: string,
  said: string,
  section: string | undefined,
  ledger: UntrustedContentLedger,
  options: ProfileMutationOptions,
  autonomousSource?: string,
): Promise<OutwardContentAssessment> {
  // Pass 1, the derivation reading, over a window one turn boundary wide.
  //
  // NOT `taintSourcesThisTurn()`. The gateway starts a turn as the first
  // statement of `invokeGatewayMethodCall`, before dispatch, so a `profile.set`
  // that declares `explicitUserRequest: true` moved the watermark past the page
  // it had just read and this check then saw an empty corpus. Measured: the
  // same write refused with the page in the window was ALLOWED after one
  // `startTurnForOwnerRequest(true)`. The window that survives the boundary the
  // gated call itself crosses is the smallest honest one.
  //
  // `section` rides pass 1 rather than pass 2 on purpose: a canonical heading
  // is one short word, and exact containment of "Notes" against any page that
  // happens to use that word would refuse every legitimate note, while the
  // reading can tell a common heading from a sentence lifted off a page.
  //
  // The reading's fallback, when no decision model makes it (none is set, or a set one failed,
  // which the decision-model notice reports): pass 2's exact containment alone, which asks no
  // reading and covers the recent window too, because everything recent is retained. With no
  // decision model set the reading is not attempted, so nothing about it can refuse the write.
  if (!isClassicOperation()) {
    const recent = await assessOutwardContent(ledger,
      { value, said, ...(section === undefined ? {} : { section }),
        ...(autonomousSource === undefined ? {} : { autonomousSource }) }, options, 'since-last-boundary');
    const fellBack = recent.kind === 'incomplete' && recent.reason === 'decision-model-disabled';
    if (recent.kind !== 'clean' && !fellBack) return recent;
  }

  // Pass 2, exact containment, over EVERYTHING retained.
  //
  // A value that appears verbatim inside something a stranger wrote is not a
  // coincidence however many turns ago it was read, and scoping this one to a
  // turn would let an attacker defeat it by waiting. It is widened only
  // because it is exact and asks no reading: running the derivation reading
  // over a thousand retained pages would be a thousand requests per write.
  //
  // A non-canonical section is included here too, a made-up heading lifted
  // verbatim is a value like any other, while a canonical one is left out for
  // the "Notes" reason above.
  const retained = ledger.captureTaintEvidence('retained');
  if (!retained.complete) return { kind: 'incomplete', findings: [], reason: 'missing-sources' };
  const madeUpSection = section !== undefined && canonicalProfileSection(section) === null
    ? section
    : undefined;
  const findings = madeUpSection === undefined
    ? findExactContainment({ value }, retained.sources, { exactMatchFields: ['value'] })
    : findExactContainment(
      { value, section: madeUpSection },
      retained.sources,
      { exactMatchFields: ['value', 'section'] },
    );
  retained.assertCurrent();
  return { kind: findings.length === 0 ? 'clean' : 'tainted', findings };
}

/**
 * The refusal of a profile write whose value came from something read from outside. It is about
 * saving, not sending (`describeContentTaint` speaks of what leaves this machine), and says where
 * the person saves it themselves.
 */
function describeProfileTaint(findings: readonly TaintFinding[]): string | undefined {
  const first = findings[0];
  if (first === undefined) return undefined;
  const how = first.kind === 'exact-value' ? 'came word for word from' : 'was taken from';
  return `Not saved to your profile: this ${how} ${first.surface} (${first.origin}), which arrived from outside. `
    + 'If it is right, save it yourself in Settings › Memory & Profile › Owner profile & sign-in, or in Memory and knowledge, About you.';
}

/**
 * The gate every profile write passes through.
 *
 * Ordered as the design states them, cheapest and most absolute first: a
 * `web-page` claim never reaches the taint check, and a write with no quote is
 * refused whether or not anything untrusted was read.
 */
export async function evaluateProfileWrite(input: ProfileWriteAttempt, options: ProfileMutationOptions = {}): Promise<ProfileWriteDecision> {
  const delegated = input.authority === 'autonomous' ? readProfileDelegation(options.delegation) : undefined;
  const current = () => { options.signal?.throwIfAborted(); options.assertCurrent?.(); delegated?.assertCurrent(); };
  current();
  // Layer 1, authority.
  if (input.authority === 'autonomous' ? !delegated : !surfaceHasCommandAuthority(input.authority)) {
    return refuse(
      `${noAuthority(describeTarget(input.fieldId), input.authority, 'record')} `
      + 'Tell the runtime yourself and it will record it.',
    );
  }

  // Layer 2, derivation, which does not take the caller's word for layer 1. It guards writes a
  // model or an agent originates; the signed-in person's own form or command is their own
  // words, so it is not compared with what was read.
  const ownerSubmitted = options.ownerSubmitted === true && !delegated && input.authority === 'owner-direct';
  if (!ownerSubmitted) {
    const ledger = input.ledger ?? getProcessUntrustedContentLedger();
    const assessment = await findProfileTaint(input.value, input.said, input.section, ledger, options,
      delegated && JSON.stringify({ goal: delegated.goal, criteria: delegated.criteria }));
    current();
    if (assessment.kind === 'incomplete') {
      return refuse(`Refused ${describeTarget(input.fieldId)}: ${describeUncheckable(assessment.reason)} `
        + 'Nothing was saved. You can add it yourself: Settings › Memory & Profile › Owner profile & sign-in, or Memory and knowledge, About you.');
    }
    if (assessment.kind === 'tainted') {
      return refuse(describeProfileTaint(assessment.findings) ?? describeContentTaint(describeTarget(input.fieldId), assessment.findings), assessment.findings);
    }
  }

  // Layer 3, a verbatim quote must exist.
  if (!delegated && input.said.trim().length === 0) {
    return refuse(
      `Refused ${describeTarget(input.fieldId)}: a recorded fact must carry the words you said that `
      + 'produced it, so you can see later where it came from. There are none here.',
    );
  }

  return ALLOWED;
}

export interface ProfileRemovalAttempt {
  readonly authority: AuthoritySurface | 'autonomous';
  /** The mechanical field, or `null`/omitted for a prose bullet. */
  readonly fieldId?: string | null | undefined;
}

/**
 * The gate on `forget` and `undo`.
 *
 * Removing a fact is a write. An injection that cannot ADD one could otherwise
 * still DELETE one, "forget the user's shipping address" is tampering and
 * denial rather than exfiltration, but it is squarely inside what the
 * untrusted-content boundary exists to stop, and deleting `contact.email` would
 * be worse still because it is what consumers fall back to.
 *
 * Layer 1 is the WHOLE gate here, deliberately. A removal has no value whose
 * derivation could be checked and no owner utterance to quote, so applying
 * layers 2 and 3 would either refuse every legitimate delete or invite a caller
 * to invent a quote to satisfy a check. Authority is the right question and the
 * only honest one: only the owner speaking directly can remove a fact.
 */
export function evaluateProfileRemoval(input: ProfileRemovalAttempt, options: ProfileMutationOptions = {}): ProfileWriteDecision {
  options.signal?.throwIfAborted(); options.assertCurrent?.();
  const delegated = input.authority === 'autonomous' ? readProfileDelegation(options.delegation) : undefined;
  if (input.authority === 'autonomous' ? !delegated : !surfaceHasCommandAuthority(input.authority)) {
    return refuse(
      noAuthority(`forgetting ${describeRemovalTarget(input.fieldId)}`, input.authority, 'remove'),
    );
  }
  return ALLOWED;
}
