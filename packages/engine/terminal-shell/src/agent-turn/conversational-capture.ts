/**
 * conversational-capture.ts, what an Agent conversational turn is told
 * about recording, and what it is allowed to record with.
 *
 * ## The defect this closes
 *
 * The platform shipped `platform/personal-capture` and the daemon wired it into the
 * shared-session continuation runner, so a channel turn records what the owner
 * tells it. The Agent answers on a DIFFERENT path, its own turn (in the Agent
 * process, products/agent runtime/bootstrap.ts, or in a session the daemon hosts
 * for it, hosted-turn.ts), with its own tools and its own operator policy, and
 * that path never got the contract.
 *
 * The result, in the owner's own live session: it searched their mail, found their flight
 * itinerary, answered "plan to be at the airport by 5:55 AM", and stored
 * nothing. The next session's plans query answered "(none recorded)". Both
 * halves were available the whole time, `occasions` and `profile` were
 * registered and reachable, and nothing in the prompt said that using them was
 * part of answering.
 *
 * ## Why the text is here and not imported verbatim from the platform
 *
 * The doctrine is the platform's and is imported where it is executable:
 * `resolveCaptureAuthority` decides this turn's write authority, and
 * `CONVERSATIONAL_TURN_TOOLS` names the capability set a conversational turn
 * needs. The INSTRUCTION text cannot be imported verbatim, because the platform's
 * copy names the platform's own capture tool and its actions (`profile` action
 * `record_trip`). This product's capture surface is two different tools with
 * different verbs, `occasions` for anything dated, `profile` for fields and
 * prose, reaching the daemon through the operator gateway. Injecting the platform's
 * wording here would instruct the model to call actions this build's tools do
 * not have, which is a tool error per turn rather than a capture.
 *
 * So the rules are restated against THIS product's verbs, in the same order and
 * with the same force as the platform contract, and
 * the Agent's conversational-capture contract test pins each rule so
 * neither copy can lose one quietly.
 *
 * The one rule that is NOT restated is answering a reminder ("I know, I'm on
 * it"): the platform writes it once with the recording call as an input, so
 * this product passes its own (`occasions` action `answer` with
 * `acknowledged`), and the reminder notice its sender lands names the same call.
 *
 * ## Authority
 *
 * The Agent's surface is local: the owner is sitting at it, typing. That is the
 * `local-surface` case in the platform's authority module, and it resolves to
 * `owner-direct`, the only authority the profile write gate accepts. It is
 * derived here through `resolveCaptureAuthority` rather than written as a
 * literal so that the one place deciding "may this turn write" stays the platform's.
 */

import {
  CONVERSATIONAL_TURN_TOOLS,
  resolveCaptureAuthority,
  type CaptureAuthorityDecision,
} from '@goodvibes/engine/platform/platform/personal-capture';

/**
 * The capture-capable tools a conversational Agent turn needs registered.
 *
 * COMPOSED with the platform's list, never substituted for the Agent's own. The
 * Agent's main conversation is a full operator session, it keeps `exec`,
 * `write`, `edit`, `browser` and the rest, because that is the product. What
 * the platform list contributes is the floor: whatever else a turn can do, it must
 * be able to look things up AND record what it learned. `occasions` is this
 * product's half of the capture surface (anything dated, plans included), which
 * the platform's single `profile` tool covers on its own side.
 */
export const AGENT_CONVERSATIONAL_CAPTURE_TOOLS: readonly string[] = [
  ...CONVERSATIONAL_TURN_TOOLS,
  'occasions',
];

/**
 * Which capture tools the registry is missing, given the names it has.
 *
 * Pure and name-only so the composition root can ask the question and a test
 * can ask it without building a live registry. An empty array means a
 * conversational turn can actually do what the instruction block tells it to;
 * a non-empty one is the instruction promising something the tools cannot
 * deliver, which is the shape of the original defect.
 */
export function missingConversationalCaptureTools(
  registeredToolNames: readonly string[],
): readonly string[] {
  const present = new Set(registeredToolNames);
  return AGENT_CONVERSATIONAL_CAPTURE_TOOLS.filter((name) => !present.has(name));
}

/**
 * This turn's write authority.
 *
 * No channel identity: an Agent turn is the owner at their own keyboard. The platform
 * resolves that to `owner-direct` via `local-surface`, and a turn arriving any
 * other way would be resolved by the caller that knows where it came from.
 */
export function resolveAgentTurnCaptureAuthority(): CaptureAuthorityDecision {
  return resolveCaptureAuthority({ channel: undefined, ownerChannels: '' });
}

/**
 * The capture contract, as the operator policy carries it on every turn.
 *
 * One section, ordered by case, each with one authority rule: the owner said it
 * (`owner-direct`), you found it (the surface it came from), it is a date (the
 * two-step, because only the owner can choose the kind), it is a plan (recorded at
 * once). Then: capture the inference and use it, say what was stored, and say
 * plainly when a capture did not complete.
 */
export const AGENT_CONVERSATIONAL_CAPTURE_POLICY: string = [
  '## Personal capture (part of answering)',
  '- Record concrete owner-stated facts, preferences, dates, plans, and reminder acknowledgements in the same turn without deferring, asking permission, or writing unverified guesses: keyed fields via `profile` `set`, prose via `append` (people in `People`, never dates).',
  '- Dates & plans (`occasions`): annual/one-off dates require `propose` → relay its confirmation line verbatim so the owner picks `kind` (never guess `kind` or fabricate dates/recurrence) → `confirm`. Record stated trips via `plan_confirm` (`from`/`to` YYYY-MM-DD, `away`, details); use `plan_propose` if dates are uncertain or fetched (on refusal, propose with sender/subject).',
  '- Reminders: if the owner has a reminded date in hand ("I know"/"on it"), call `occasions` `answer:"acknowledged"` immediately and note it stays saved for next year.',
  '- Provenance & privacy: `authority:"owner-direct"` + verbatim `said` ONLY for what the owner stated this turn; true surface (`email`, `calendar-event`, `document`, `web-page`) for fetched findings, never retry a refusal with another authority, report failures plainly. Fold implied facts/collisions into the reply, confirm concretely what was stored (never "noted"/"I\'ll remember that", never quote values), never volunteer others\' details unless named (`profile action:"person"`), never put profile dates in outbound messages.',
].join('\n');
