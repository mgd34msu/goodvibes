import type { OperatorMethodId, OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import {
  readTelegramCursorPreview,
  readTelegramCursorMigrationResult,
  type TelegramCursorPreview,
} from '@goodvibes/engine/platform/platform/channels/telegram-cursor';
// The union profile.forget accepts as a target (a field id OR a raw line index), named in
// lib/owner-profile.ts beside the readers for the same verbs' output. The generated
// OperatorMethodInput<'profile.forget'> has both properties optional, so this narrower
// type is what stops a caller passing neither. Type-only import: no runtime dependency.
import type { ProfileForgetInput } from '../owner-profile';
import {
  EXTRA_METHOD_ROUTES,
  interpolateRoute,
  invokeGatewayMethod,
  invokeOperator,
  requestJson,
} from './transport';

// ─── Calendar (calendar.*) ───────────────────────────────────────────────────
// The two writes narrow `confirm` to literal `true`, so a caller cannot pass
// `confirm: false` and meet the daemon's refusal at run time instead.

export type CalendarEventsListResult = OperatorMethodOutput<'calendar.events.list'>;
export type CalendarEventSummary = CalendarEventsListResult['events'][number];
export type CalendarEventsListInput = OperatorMethodInput<'calendar.events.list'>;
export type CalendarEventDetail = OperatorMethodOutput<'calendar.events.get'>;
export type CalendarEventCreateInput = OperatorMethodInput<'calendar.events.create'> & { readonly confirm: true };
export type CalendarEventCreateResult = OperatorMethodOutput<'calendar.events.create'>;
export type CalendarIcsImportInput = OperatorMethodInput<'calendar.ics.import'> & { readonly confirm: true };
export type CalendarIcsImportResult = OperatorMethodOutput<'calendar.ics.import'>;
export type CalendarIcsExportInput = OperatorMethodInput<'calendar.ics.export'>;
export type CalendarIcsExportResult = OperatorMethodOutput<'calendar.ics.export'>;

// ─── Email (email.*) ─────────────────────────────────────────────────────────
// `unreadable` lists the messages the daemon could not parse, each with its reason;
// MailView renders it, so a window where every message failed is not shown as an
// empty inbox.

export type EmailInboxListInput = OperatorMethodInput<'email.inbox.list'>;
export type EmailInboxListResult = OperatorMethodOutput<'email.inbox.list'>;
export type EmailInboxMessage = EmailInboxListResult['messages'][number];
export type EmailUnreadableMessage = NonNullable<EmailInboxListResult['unreadable']>[number];
export type EmailMessageDetail = OperatorMethodOutput<'email.inbox.read'>;
export type EmailAttachment = NonNullable<EmailMessageDetail['attachments']>[number];
/**
 * email.send is an irreversible external send: `confirm` is literal `true`, and the view
 * sets it only from a confirmation sheet that showed the recipients.
 */
export type EmailSendInput = OperatorMethodInput<'email.send'> & { readonly confirm: true };
export type EmailSendResult = OperatorMethodOutput<'email.send'>;
/** Drafts append to the account's Drafts folder and need no `confirm`: nothing leaves the account. */
export type EmailDraftCreateInput = OperatorMethodInput<'email.draft.create'>;
export type EmailDraftCreateResult = OperatorMethodOutput<'email.draft.create'>;
/** `email.draft.update`: replace the saved draft named by `uid` in the Drafts generation `uidValidity`. */
export type EmailDraftUpdateInput = OperatorMethodInput<'email.draft.update'>;
export type EmailDraftUpdateResult = OperatorMethodOutput<'email.draft.update'>;

// ---------------------------------------------------------------------------
// Compile-time conformance for the profile write bodies.
//
// `profile.forget` is the one profile verb whose body is a local type rather than the
// generated input (the generated one makes fieldId, section and text all optional, so it
// cannot express "a target is required"). These two guards close the gap that let two
// breaking changes land silently:
//
//   * OnlyDeclaredKeys catches a property we send that the contract does not declare,
//     which is exactly how the retired `lineIndex` would have surfaced, and how a future
//     retirement will. Assignability alone does NOT catch this: excess properties are
//     only rejected on fresh object literals, and these bodies are built as variables.
//   * The assignment below catches the other direction, a required property we omit,
//     which is how the newly-required `authority` would have surfaced.
//
// AllKeys distributes over the union so each member's keys are checked, not just the
// keys the members share (plain `keyof` on a union yields only the common ones).
//
// DO NOT REPLACE THIS WITH "just type the parameter". Measured against a closed union
// parameter type, tsc rejects a stale property in only two of the four ways a body gets
// built:
//
//   fresh literal, stale field written inline ......... rejected (excess-property check)
//   spread + stale field written inline ............... rejected (same check still applies)
//   built as a variable ............................... SLIPS THROUGH
//   stale field carried in by the spread .............. SLIPS THROUGH
//
// The last two rows are the ones that matter here, because `profile.forget`'s body IS a
// spread-built literal: `{ ...forgetTargetInput(target), authority }`. If a retired
// property returns to the spread SOURCE's type, no amount of parameter typing at the call
// site sees it, and rewriting the call into branched fresh literals does not help either,
// since the spread still carries it.
//
// This guard covers both of them, measured rather than assumed. Seeding the retired
// `lineIndex` back onto ProfileForgetTarget fails HERE, at this assertion, and does so
// identically whether the body is spread-built or assigned to a variable first: the guard
// reads the DECLARED type and never looks at a call site, so how the body is constructed
// cannot affect it.
//
// What it deliberately does not cover: a key invented at one call site and never declared
// anywhere. That is not contract drift, it is a typo, and the runtime conformance test in
// hooks/useOwnerProfile.test.tsx catches it by checking each sent body against the
// contract's own inputSchema, verified, four failures. So the division is:
// this guard catches the TYPE going stale, that test catches a body going rogue.
// ---------------------------------------------------------------------------
type AllKeys<T> = T extends unknown ? keyof T : never;

type OnlyDeclaredKeys<TMethodId extends OperatorMethodId, TBody> =
  [Exclude<AllKeys<TBody>, keyof OperatorMethodInput<TMethodId>>] extends [never] ? true : never;

const PROFILE_FORGET_SENDS_ONLY_DECLARED_KEYS: OnlyDeclaredKeys<'profile.forget', ProfileForgetInput> = true;
void PROFILE_FORGET_SENDS_ONLY_DECLARED_KEYS;

const PROFILE_FORGET_BODY_IS_ACCEPTED: OperatorMethodInput<'profile.forget'> = {} as ProfileForgetInput;
void PROFILE_FORGET_BODY_IS_ACCEPTED;

async function telegramCursorAction(actionId: 'cursor-migration-preview' | 'cursor-migration-commit', body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const route = EXTRA_METHOD_ROUTES['channels.actions.invoke'];
  if (route?.method !== 'POST') throw new Error('The connected client does not provide channel recovery actions.');
  const { path } = interpolateRoute(route, { surface: 'telegram', actionId });
  const result = await requestJson(path, { method: 'POST', body, signal, explicitUserRequest: true });
  if (!result || typeof result !== 'object' || Array.isArray(result) || !('actionId' in result) || result.actionId !== actionId
    || !('surface' in result) || result.surface !== 'telegram' || !('result' in result)) throw new Error('The channel recovery response did not match this request.');
  return result.result;
}

// Calendar (calendar.*), REST-routed through EXTRA_METHOD_ROUTES.
export const calendarClient = {
  events: {
    list: (input?: CalendarEventsListInput) =>
      invokeOperator('calendar.events.list', input ?? {}),
    get: (eventId: string, calendarId?: string) =>
      invokeOperator('calendar.events.get', { eventId, ...(calendarId ? { calendarId } : {}) }),
    create: (input: CalendarEventCreateInput) =>
      invokeOperator('calendar.events.create', input),
  },
  ics: {
    export: (input?: CalendarIcsExportInput) =>
      invokeOperator('calendar.ics.export', input ?? {}),
    import: (input: CalendarIcsImportInput) =>
      invokeOperator('calendar.ics.import', input),
  },
};

// Email (email.*), REST-routed through EXTRA_METHOD_ROUTES.
export const emailClient = {
  inbox: {
    list: (input?: EmailInboxListInput) =>
      invokeOperator('email.inbox.list', input ?? {}),
    read: (uid: number) =>
      invokeOperator('email.inbox.read', { uid }),
    // ws-only verbs, through the control-plane invoke endpoint like checkpoints.*.
    update: (input: OperatorMethodInput<'email.inbox.update'>) =>
      invokeGatewayMethod('email.inbox.update', input),
  },
  attachment: {
    get: (input: OperatorMethodInput<'email.attachment.get'>) =>
      invokeGatewayMethod('email.attachment.get', input),
  },
  drafts: {
    list: (input: OperatorMethodInput<'email.drafts.list'> = {}) =>
      invokeGatewayMethod('email.drafts.list', input),
  },
  send: (input: EmailSendInput) =>
    invokeOperator('email.send', input),
  draft: {
    create: (input: EmailDraftCreateInput, idempotencyKey?: string) =>
      invokeOperator('email.draft.create', input, undefined, idempotencyKey),
    // Replaces the saved draft (uid + uidValidity from email.drafts.list): the folder keeps one copy. ws-only.
    update: (input: EmailDraftUpdateInput): Promise<EmailDraftUpdateResult> =>
      invokeGatewayMethod('email.draft.update', input),
  },
};

// Occasions and plans (occasions.*, docs/occasions.md).
// Every verb is a real REST route (table-routed through
// EXTRA_METHOD_ROUTES, same as checkin.*/ci.*/principals.*): occasions.confirm,
// occasions.plans.confirm, the update verbs and the remove verbs write to the owner's profile and take
// `authority`, callers pass the SAME WEBUI_PROFILE_AUTHORITY/WEBUI_PROFILE_SURFACE
// owner-profile.ts exports (docs/occasions.md §7: these three verbs "write to the
// owner's profile ... go through the profile's own write gate", the identical gate
// profile.set/append/forget/undo answer to). Nothing here computes a proximity word,
// a lead-time adjustment or a nudge date, every one of those stays server-side
// (docs/occasions.md §7's own governing line: "a consumer that computed anything
// beyond calling these and rendering the answers would be a second implementation of
// a rule that lives in the daemon").
export const occasionsClient = {
  list: () => invokeOperator('occasions.list', {}),
  pending: () => invokeOperator('occasions.pending', {}),
  propose: (input: OperatorMethodInput<'occasions.propose'>) => invokeOperator('occasions.propose', input),
  confirm: (input: OperatorMethodInput<'occasions.confirm'>) => invokeOperator('occasions.confirm', input),
  remove: (input: OperatorMethodInput<'occasions.remove'>) => invokeOperator('occasions.remove', input),
  answer: (input: OperatorMethodInput<'occasions.answer'>) => invokeOperator('occasions.answer', input),
  gifts: (occasionId: string) => invokeOperator('occasions.gifts', { occasionId }),
  sweep: () => invokeOperator('occasions.sweep', {}),
  state: () => invokeOperator('occasions.state', {}),
  conflict: {
    resolve: (occasionId: string) => invokeOperator('occasions.conflict.resolve', { occasionId }),
  },
  interview: {
    get: (interviewId: string) => invokeOperator('occasions.interview.get', { interviewId }),
    answer: (input: OperatorMethodInput<'occasions.interview.answer'>) =>
      invokeOperator('occasions.interview.answer', input),
    record: (input: OperatorMethodInput<'occasions.interview.record'>) =>
      invokeOperator('occasions.interview.record', input),
  },
  plans: {
    list: () => invokeOperator('occasions.plans.list', {}),
    propose: (input: OperatorMethodInput<'occasions.plans.propose'>) =>
      invokeOperator('occasions.plans.propose', input),
    confirm: (input: OperatorMethodInput<'occasions.plans.confirm'>) =>
      invokeOperator('occasions.plans.confirm', input),
  },
};

// Channel profiles (channels.profiles.*) and the Telegram cursor recovery actions.
export const channelsClient = {
  telegramCursor: {
    preview: async (signal?: AbortSignal) => readTelegramCursorPreview(await telegramCursorAction('cursor-migration-preview', {}, signal)),
    commit: async (preview: Extract<TelegramCursorPreview, { readonly state: 'unbound' }>, signal?: AbortSignal) => {
      const { previewId, accountId, offset } = preview;
      const result = readTelegramCursorMigrationResult(await telegramCursorAction('cursor-migration-commit', { previewId, confirm: true }, signal));
      if (result.accountId !== accountId || result.offset !== offset) throw new Error('The cursor acknowledgement did not match the selected preview. Refresh its status.');
      return result;
    },
  },
  profiles: {
    list: () => invokeOperator('channels.profiles.list', {}),
    get: (surfaceKind: string, channelId?: string) =>
      invokeOperator('channels.profiles.get', channelId ? { surfaceKind, channelId } : { surfaceKind }),
    set: (input: OperatorMethodInput<'channels.profiles.set'>) => invokeOperator('channels.profiles.set', input),
    delete: (surfaceKind: string, channelId?: string) =>
      invokeOperator('channels.profiles.delete', channelId ? { surfaceKind, channelId } : { surfaceKind }),
  },
};

// Check-in (checkin.*): the proactive-contact configuration, its run receipts, and a
// manual run-now trigger.
export const checkinClient = {
  config: {
    get: () => invokeOperator('checkin.config.get', {}),
    set: (input: OperatorMethodInput<'checkin.config.set'>) => invokeOperator('checkin.config.set', input),
  },
  receipts: {
    list: (limit?: number) => invokeOperator('checkin.receipts.list', limit ? { limit } : {}),
  },
  // The key is the press's (IntentKey): a repeat after a lost answer runs the check-in once.
  run: (idempotencyKey?: string) => invokeOperator('checkin.run', {}, undefined, idempotencyKey),
};

// Principals (principals.*): the named-identity registry.
//
// On the `{ id, ...input }` spread form used here and by sessions.steer / followUp /
// messages.create: a property arriving THROUGH a spread is not excess-property
// checked, so a stale key in the spread source compiles clean no matter how the
// parameter is typed (measured, see the profile.forget guard block above).
// These four are safe for a structural reason rather than a checked one: every spread
// source is DERIVED from the contract (OperatorMethodInput<…>, or an Omit of it), so it
// cannot hold a key the contract does not, and a retirement removes it from both sides
// in the same regeneration. Replace any of these sources with a hand-authored type and
// that protection is gone silently, such a type needs its own OnlyDeclaredKeys guard,
// which is exactly why profile.forget has one.
export const principalsClient = {
  list: () => invokeOperator('principals.list', {}),
  get: (principalId: string) => invokeOperator('principals.get', { principalId }),
  create: (input: OperatorMethodInput<'principals.create'>) => invokeOperator('principals.create', input),
  update: (principalId: string, input: Omit<OperatorMethodInput<'principals.update'>, 'principalId'>) =>
    invokeOperator('principals.update', { principalId, ...input }),
  delete: (principalId: string) => invokeOperator('principals.delete', { principalId }),
  resolve: (input: OperatorMethodInput<'principals.resolve'>) => invokeOperator('principals.resolve', input),
};

// Owner profile (profile.*, docs/owner-profile.md §11.1): the one hand-editable
// Markdown document at daemon scope holding what the platform knows about the owner
//, identity, contact, location, commerce, preferences, people, places, work, notes.
//
// ROUTING: all nine are REST-routed through EXTRA_METHOD_ROUTES, which is derived
// from the generated webui-facade artifact.
//
// AUTHORITY AND USER-REQUEST: the caller sends `authority` (WEBUI_PROFILE_AUTHORITY,
// 'owner-direct', owner-profile.ts: the owner typing into their own settings page) on
// every profile write, because the daemon answers an absent or unrecognised value with
// a 400. `explicitUserRequest` is not sent: an absent one reads as no claim either way,
// since no live transport populates it, and declaring it from here would be this
// surface asserting something it cannot know. The gates that do NOT trust the
// caller's self-description, the derivation check against the untrusted-content
// ledger, and the requirement that a verbatim owner utterance exists, still run.
//
// CONTAINMENT: `person` takes a NAME and there is deliberately no enumerate-all
// counterpart (§10), `read` returns everything and is for the owner looking at their
// own profile, never for a composition path assembling outbound content.
export const profileClient = {
  read: () => invokeOperator('profile.read', {}),
  get: (fieldId: string) => invokeOperator('profile.get', { fieldId }),
  person: (name: string) => invokeOperator('profile.person', { name }),
  provenance: (fieldId: string) => invokeOperator('profile.provenance', { fieldId }),
  set: (input: OperatorMethodInput<'profile.set'>) => invokeOperator('profile.set', input),
  append: (input: OperatorMethodInput<'profile.append'>) => invokeOperator('profile.append', input),
  // Narrower than OperatorMethodInput<'profile.forget'>, which still declares the
  // RETIRED lineIndex and makes every property optional: the daemon 400s on a body
  // missing a target, missing an authority, or carrying a lineIndex at all. A prose
  // line is named by its section and exact text, never its position (§9.2).
  forget: (input: ProfileForgetInput) => invokeOperator('profile.forget', input),
  undo: (input: OperatorMethodInput<'profile.undo'>) => invokeOperator('profile.undo', input),
  status: () => invokeOperator('profile.status', {}),
};
