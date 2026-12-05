import { refusal, type Refusal } from '@goodvibes/engine/errors';
import { toolAskWords } from '../permissions/tool-ask-words.js';
import type { SharedApprovalRecord } from './approval-broker.js';
import { formatApprovalRef, type ApprovalReading } from './approval-lifecycle.js';
import type {
  NewOwnerItem,
  OwnerAnswer,
  OwnerAnswerDelivery,
  OwnerAnswerDeliveryState,
  OwnerAsker,
  OwnerAskerPresence,
  OwnerInboxListFilter,
  OwnerInboxListReport,
  OwnerInboxPort,
  OwnerItem,
  OwnerItemKind,
  OwnerItemStatus,
} from './owner-inbox-types.js';
import {
  OWNER_ANSWER_AGENT_METADATA,
  OWNER_ANSWER_SESSION_METADATA,
  OWNER_ASKER_SESSION_FILE_METADATA,
  sessionFileMatches,
  type StoredOwnerEntry,
  type StoredOwnerItem,
  type StoredOwnerItemKind,
} from './question-store.js';

/**
 * Metadata key saying which process keeps the asker: `hosted` for a hosted
 * session and `daemon` for an agent the daemon runs (including a channel's
 * turn). Absent: a terminal app's session (TUI, Agent, headless).
 */
export const OWNER_ASKER_HOST_METADATA = 'askerHost';

/**
 * The wire event a question, claim, purchase window or queued action is
 * published on when it is posted, answered, withdrawn or expires by an answer
 * attempt. Approvals keep their own `approval-update`.
 */
export const OWNER_INBOX_UPDATE_WIRE_EVENT = 'owner-inbox-update';

export const OWNER_ITEM_KINDS: readonly OwnerItemKind[] = ['approval', 'question', 'claim', 'purchase', 'queued-action', 'decision', 'report'];
export const OWNER_ITEM_LIMITS = Object.freeze({
  titleChars: 200,
  detailChars: 4000,
  options: 8,
  optionChars: 40,
  answerTextChars: 4000,
  keyChars: 200,
  metadataEntries: 16,
});

export const APPROVE = 'approve';
export const DENY = 'deny';
export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 500;

const POSTABLE_KINDS: ReadonlySet<string> = new Set<StoredOwnerItemKind>(['question', 'claim', 'purchase', 'queued-action', 'decision', 'report']);
const ITEM_STATUSES: ReadonlySet<string> = new Set<OwnerItemStatus>(['open', 'answered', 'withdrawn', 'expired']);
const ITEM_KINDS: ReadonlySet<string> = new Set<string>(OWNER_ITEM_KINDS);
const DELIVERY_STATES: ReadonlySet<string> = new Set<OwnerAnswerDeliveryState>(['delivered', 'waiting', 'undeliverable']);

export class OwnerInboxInputError extends Error {
  readonly field: string;
  constructor(message: string, field: string) {
    super(message);
    this.name = 'OwnerInboxInputError';
    this.field = field;
  }
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new OwnerInboxInputError(`${field} must be non-empty text.`, field);
  if (value.length > max) throw new OwnerInboxInputError(`${field} is longer than ${max} characters.`, field);
  return value.trim();
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  return requireText(value, field, max);
}

/** The time an item sorts by: when it closed, else when it was posted. */
export function sortTime(item: OwnerItem): number {
  return item.closedAt ?? item.createdAt;
}

/** A list cursor (`<time>:<id>`, the last item of the page before): undefined when absent, null when it is not one the list wrote. */
export function parseOwnerInboxCursor(cursor: string | undefined): { readonly time: number; readonly id: string } | undefined | null {
  if (cursor === undefined || cursor === '') return undefined;
  const colon = cursor.indexOf(':');
  const time = colon > 0 ? Number(cursor.slice(0, colon)) : Number.NaN;
  const id = colon > 0 ? cursor.slice(colon + 1) : '';
  return Number.isFinite(time) && id ? { time, id } : null;
}

/** The cursor that reads the items after `item` in the inbox's order (newest first). */
export function ownerInboxCursorOf(item: Pick<OwnerItem, 'id' | 'createdAt' | 'closedAt'>): string {
  return `${item.closedAt ?? item.createdAt}:${item.id}`;
}

/** Every item the filter matches, newest first, read a page at a time with the list's cursor. */
export async function listEveryOwnerItem(port: Pick<OwnerInboxPort, 'list'>, filter: Omit<OwnerInboxListFilter, 'limit' | 'cursor'> = {}): Promise<OwnerItem[]> {
  return [...(await listEveryOwnerItemReport(port, filter)).items];
}

/** Every item, page by page, and why the daemon's part is missing when a page came back without it. */
export async function listEveryOwnerItemReport(
  port: Pick<OwnerInboxPort, 'list' | 'listReport'>,
  filter: Omit<OwnerInboxListFilter, 'limit' | 'cursor'> = {},
): Promise<OwnerInboxListReport> {
  const items: OwnerItem[] = [];
  const seen = new Set<string>();
  let missing: Pick<OwnerInboxListReport, 'unreachable' | 'daemon'> = {};
  let cursor: string | undefined;
  for (;;) {
    const pageFilter = { ...filter, limit: MAX_LIST_LIMIT, ...(cursor !== undefined ? { cursor } : {}) };
    const report: OwnerInboxListReport = port.listReport ? await port.listReport(pageFilter) : { items: await port.list(pageFilter) };
    if (missing.unreachable === undefined && report.unreachable !== undefined) {
      missing = { unreachable: report.unreachable, ...(report.daemon !== undefined ? { daemon: report.daemon } : {}) };
    }
    const page = report.items;
    for (const item of page) if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
    const last = page[page.length - 1];
    if (page.length < MAX_LIST_LIMIT || last === undefined) return { items, ...missing };
    const next = ownerInboxCursorOf(last);
    if (next === cursor) return { items, ...missing };
    cursor = next;
  }
}

function metadataText(item: Pick<OwnerItem, 'metadata'>, key: string): string | undefined {
  const value = item.metadata?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The session an item's answer goes back to, when a session asked it. */
export function answerSessionOf(item: Pick<OwnerItem, 'metadata'>): string | undefined {
  return metadataText(item, OWNER_ANSWER_SESSION_METADATA);
}

/**
 * Whether session `sessionId`, whose saved file is `sessionFile` (its identity;
 * undefined for a session that has none), asked `item`. A namesake in another
 * app or project is another session.
 */
export function isAskedBySession(item: Pick<OwnerItem, 'metadata'>, sessionId: string | undefined, sessionFile: string | undefined): boolean {
  if (sessionId === undefined || answerSessionOf(item) !== sessionId) return false;
  return sessionFileMatches(metadataText(item, OWNER_ASKER_SESSION_FILE_METADATA), sessionFile);
}

/** The agent that asked an item, when one did. */
export function answerAgentOf(item: Pick<OwnerItem, 'metadata'>): string | undefined {
  return metadataText(item, OWNER_ANSWER_AGENT_METADATA);
}

/** Who asked an item, or undefined when no session or agent did (a claim, a purchase window). */
export function askerOf(item: Pick<OwnerItem, 'metadata'>): OwnerAsker | undefined {
  const session = answerSessionOf(item);
  const agent = answerAgentOf(item);
  if (session === undefined && agent === undefined) return undefined;
  const host = metadataText(item, OWNER_ASKER_HOST_METADATA);
  const sessionFile = metadataText(item, OWNER_ASKER_SESSION_FILE_METADATA);
  return {
    ...(session !== undefined ? { session } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(host === 'hosted' || host === 'daemon' ? { host } : {}),
    ...(sessionFile !== undefined ? { sessionFile } : {}),
  };
}

function askerLabel(asker: OwnerAsker, presence: OwnerAskerPresence | undefined): string {
  if (asker.session === undefined) return `agent ${asker.agent ?? 'unknown'}`;
  const title = presence && presence.state !== 'gone' ? presence.title?.trim() : undefined;
  const kind = asker.host === 'hosted' ? 'hosted session' : 'session';
  // A person reads the session by its title, never by its id.
  return title ? `the ${kind} "${clip(title, 60)}"` : `the ${kind} that asked`;
}

/** What an answer to `asker` becomes now, when the asker has not yet taken it. Read, never written. */
function askerDelivery(asker: OwnerAsker, presence: OwnerAskerPresence): OwnerAnswerDelivery {
  const to = askerLabel(asker, presence);
  if (presence.state === 'gone') return { state: 'undeliverable', to, reason: `${presence.reason} The answer is kept on the question.` };
  if (presence.state === 'attached') return { state: 'delivered', to };
  const reopens = presence.reopens ?? (asker.session !== undefined ? `${to} is next opened` : `${to} runs again`);
  return { state: 'waiting', to, reason: `Saved; it will be delivered when ${reopens}.` };
}

/** The line the asking conversation is given when its question closes. */
export function questionClosedText(item: OwnerItem): string {
  const question = `question ${item.id} ("${item.title}")`;
  if (item.status === 'answered') {
    const parts = [item.answer?.option, item.answer?.text].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
    const from = item.answeredBy ? ` from ${item.answeredBy.surface}` : '';
    return `[Owner answer] The owner answered your ${question}${from}: ${parts.length > 0 ? parts.join(' - ') : '(no text)'}`;
  }
  if (item.status === 'withdrawn') return `[Owner answer] Your ${question} was withdrawn${item.withdrawnReason ? `: ${item.withdrawnReason}` : ''}. It will not be answered.`;
  return `[Owner answer] Your ${question} expired unanswered. Decide without it or ask again.`;
}

/** Validate a producer's item; the store trusts what it is given. */
export function validateNewOwnerItem(input: NewOwnerItem): Omit<StoredOwnerItem, 'id' | 'createdAt'> {
  if (!POSTABLE_KINDS.has(input.kind)) {
    throw new OwnerInboxInputError('kind must be question, claim, purchase, queued-action, decision or report; permission asks are raised through approvals.', 'kind');
  }
  const options = input.options ?? [];
  if (!Array.isArray(options) || options.length > OWNER_ITEM_LIMITS.options) {
    throw new OwnerInboxInputError(`options must be a list of at most ${OWNER_ITEM_LIMITS.options} choices.`, 'options');
  }
  const seen = new Set<string>();
  const cleanOptions = options.map((option) => {
    const text = requireText(option, 'options', OWNER_ITEM_LIMITS.optionChars);
    // A choice may be a short phrase ("Hi there"): a typed answer names it by its words (/questions answer).
    if (seen.has(text.toLowerCase())) throw new OwnerInboxInputError(`option "${text}" is listed twice.`, 'options');
    seen.add(text.toLowerCase());
    return text;
  });
  if (input.expiresAt !== undefined && (!Number.isFinite(input.expiresAt) || input.expiresAt <= 0)) {
    throw new OwnerInboxInputError('expiresAt must be a time in milliseconds.', 'expiresAt');
  }
  let metadata: Record<string, string | number | boolean> | undefined;
  if (input.metadata !== undefined) {
    const entries = Object.entries(input.metadata);
    if (entries.length > OWNER_ITEM_LIMITS.metadataEntries
      || entries.some(([, value]) => !['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'string' && value.length > 1000))) {
      throw new OwnerInboxInputError(`metadata must hold at most ${OWNER_ITEM_LIMITS.metadataEntries} short text, number or true/false values.`, 'metadata');
    }
    metadata = Object.fromEntries(entries);
  }
  const detail = input.detail === undefined ? '' : input.detail;
  if (typeof detail !== 'string' || detail.length > OWNER_ITEM_LIMITS.detailChars) {
    throw new OwnerInboxInputError(`detail is longer than ${OWNER_ITEM_LIMITS.detailChars} characters.`, 'detail');
  }
  const sessionId = optionalText(input.sessionId, 'sessionId', 200);
  const askedBy = optionalText(input.askedBy, 'askedBy', 200);
  const key = optionalText(input.key, 'key', OWNER_ITEM_LIMITS.keyChars);
  return {
    kind: input.kind,
    title: requireText(input.title, 'title', OWNER_ITEM_LIMITS.titleChars),
    detail,
    options: cleanOptions,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(askedBy !== undefined ? { askedBy } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

export function storedStatus(entry: StoredOwnerEntry, now: number, claimGone: (token: string) => boolean): OwnerItemStatus {
  if (entry.withdrawnReason !== undefined) return 'withdrawn';
  if (entry.answer !== undefined) return 'answered';
  // A decision whose choice is being applied was claimed inside its deadline: it stays open until that commits.
  if (entry.item.expiresAt !== undefined && entry.item.expiresAt <= now
    && (entry.applyingToken === undefined || claimGone(entry.applyingToken))) return 'expired';
  return 'open';
}

function storedDelivery(entry: StoredOwnerEntry, presence: (asker: OwnerAsker) => OwnerAskerPresence): OwnerAnswerDelivery | undefined {
  if (entry.answer === undefined) return undefined;
  const asker = askerOf(entry.item);
  if (asker === undefined) return undefined;
  if (entry.delivery) {
    return { state: entry.delivery.state, to: askerLabel(asker, undefined), ...(entry.delivery.reason !== undefined ? { reason: entry.delivery.reason } : {}) };
  }
  return askerDelivery(asker, presence(asker));
}

export function projectStored(entry: StoredOwnerEntry, now: number, presence: (asker: OwnerAsker) => OwnerAskerPresence, claimGone: (token: string) => boolean): OwnerItem {
  const { item } = entry;
  const status = storedStatus(entry, now, claimGone);
  const delivery = storedDelivery(entry, presence);
  return {
    id: item.id,
    kind: item.kind,
    status,
    ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}),
    title: item.title,
    detail: item.detail,
    options: item.options,
    ...(item.askedBy !== undefined ? { askedBy: item.askedBy } : {}),
    createdAt: item.createdAt,
    ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
    ...(entry.answer !== undefined ? { answer: entry.answer } : {}),
    ...(entry.answeredBy !== undefined ? { answeredBy: entry.answeredBy } : {}),
    ...(entry.closedAt !== undefined ? { closedAt: entry.closedAt }
      : status === 'expired' && item.expiresAt !== undefined ? { closedAt: item.expiresAt } : {}),
    ...(entry.withdrawnReason !== undefined ? { withdrawnReason: entry.withdrawnReason } : {}),
    ...(item.key !== undefined ? { key: item.key } : {}),
    ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
  };
}

export function approvalStatus(record: SharedApprovalRecord): OwnerItemStatus {
  switch (record.status) {
    case 'pending':
    case 'claimed':
      return 'open';
    case 'approved':
    case 'denied':
      return 'answered';
    case 'expired':
      return 'expired';
    case 'cancelled':
      return 'withdrawn';
  }
}

function approvalDetail(record: SharedApprovalRecord): string {
  const { request } = record;
  const worded = toolAskWords(request.tool, request.args ?? {});
  const risk = worded?.risk === null ? undefined : worded?.risk ?? `Risk: ${request.analysis.riskLevel}`;
  const lines = [
    ...(worded?.lines ?? []),
    ...(risk && !(worded?.lines ?? []).includes(risk) ? [risk] : []),
    ...request.analysis.reasons.map((reason) => `- ${reason}`),
    ...(request.workingDirectory && request.attribution?.kind !== 'outside-caller' ? [`In: ${request.workingDirectory}`] : []),
    ...(record.requiresOwnerDecision && worded === undefined ? ['Approve it on the device that raised it; it can be denied from here.'] : []),
  ];
  return clip(lines.join('\n'), OWNER_ITEM_LIMITS.detailChars);
}

/** The last surface named on the approval's audit trail for the action that closed it. */
function approvalClosingSurface(record: SharedApprovalRecord): string {
  for (let index = record.audit.length - 1; index >= 0; index--) {
    const entry = record.audit[index]!;
    if (entry.action === record.status) {
      return entry.actorSurface ?? 'unknown surface';
    }
  }
  return 'unknown surface';
}

/** `localNode`: this inbox's node; another node's approval (listed through the group) is named `<id>@<node>`. */
export function projectApproval(record: SharedApprovalRecord, reading?: ApprovalReading, localNode?: string): OwnerItem {
  const status = approvalStatus(record);
  const answered = record.status === 'approved' || record.status === 'denied';
  // The choices are the viewer's allowed actions when there is a reading: an agent reading the inbox is offered none.
  const options = status !== 'open' ? [APPROVE, DENY]
    : reading ? [...(reading.allowedActions.includes('approve') ? [APPROVE] : []), ...(reading.allowedActions.includes('deny') ? [DENY] : [])]
      : record.requiresOwnerDecision ? [DENY] : [APPROVE, DENY];
  return {
    revision: record.revision,
    ...(reading !== undefined ? { reading } : {}),
    id: localNode === undefined || record.homeNode === localNode ? record.id : formatApprovalRef({ node: record.homeNode, id: record.id }),
    kind: 'approval',
    status,
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    title: clip(`${record.request.tool}: ${record.request.analysis.summary}`, OWNER_ITEM_LIMITS.titleChars),
    detail: approvalDetail(record),
    ...(record.request.attribution?.kind === 'outside-caller' ? { askedBy: clip(record.request.attribution.name, 200) } : {}),
    options,
    createdAt: record.createdAt,
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    ...(answered ? {
      answer: {
        option: record.status === 'approved' ? APPROVE : DENY,
        ...(record.decision?.reason !== undefined ? { text: record.decision.reason } : {}),
      },
    } : {}),
    ...(status !== 'open' && record.resolvedBy !== undefined
      ? { answeredBy: { actor: record.resolvedBy, surface: approvalClosingSurface(record) } }
      : {}),
    ...(record.resolvedAt !== undefined ? { closedAt: record.resolvedAt } : {}),
  };
}

/** The refusal for an answer that arrived after the item stopped being open. */
export function closedRefusal(item: OwnerItem): Refusal {
  if (item.status === 'answered') {
    const by = item.answeredBy;
    const what = item.answer?.option ?? (item.answer?.text !== undefined ? 'a written answer' : 'an answer');
    return refusal({
      code: 'ALREADY_ANSWERED',
      state: `answered ${what}${by ? ` by ${by.actor} from ${by.surface}` : ''}`,
      reason: `Already answered by ${by ? `${by.actor} from ${by.surface}` : 'someone else'}: ${what}`,
      next: ['Nothing to do; the first answer stands.'],
      status: 409,
    });
  }
  if (item.status === 'expired') {
    return refusal({
      code: 'EXPIRED',
      state: 'expired unanswered',
      reason: 'This item expired before it was answered.',
      next: ['Ask the agent or subsystem that raised it to raise it again if it is still wanted.'],
      status: 409,
    });
  }
  return refusal({
    code: 'WITHDRAWN',
    state: 'withdrawn',
    reason: `This item was withdrawn${item.withdrawnReason ? `: ${item.withdrawnReason}` : ''}.`,
    next: ['Nothing to do; whoever raised it no longer needs an answer.'],
    status: 409,
  });
}

export function decisionInProgressRefusal(): Refusal {
  return refusal({
    code: 'DECISION_IN_PROGRESS',
    state: 'still open',
    status: 409,
    reason: 'A choice on this decision is being applied right now.',
    next: ['Show it again in a moment; the choice being applied decides it.'],
  });
}

export function unknownRefusal(id: string): Refusal {
  return refusal({
    code: 'NOT_FOUND',
    state: 'not in the inbox',
    reason: `No inbox item has the id ${id}.`,
    next: ['List the inbox again and answer an id it shows.'],
    status: 404,
  });
}

export function invalidAnswerRefusal(item: OwnerItem, reason: string): Refusal {
  return refusal({
    code: 'INVALID_ARGUMENT',
    state: 'still open',
    reason,
    next: [item.options.length > 0 ? `Answer with one of: ${item.options.join(', ')}.` : 'Answer with text.'],
    status: 400,
  });
}

export function checkOwnerAnswer(item: OwnerItem, answer: OwnerAnswer): { answer: OwnerAnswer } | { refusal: Refusal } {
  const text = typeof answer.text === 'string' && answer.text.trim().length > 0 ? answer.text.trim() : undefined;
  if (text !== undefined && text.length > OWNER_ITEM_LIMITS.answerTextChars) {
    return { refusal: invalidAnswerRefusal(item, `The answer is longer than ${OWNER_ITEM_LIMITS.answerTextChars} characters.`) };
  }
  if (item.options.length === 0) {
    if (text === undefined) return { refusal: invalidAnswerRefusal(item, 'This item takes a written answer.') };
    return { answer: { text } };
  }
  const wanted = typeof answer.option === 'string' ? answer.option.trim().toLowerCase() : '';
  const option = item.options.find((candidate) => candidate.toLowerCase() === wanted);
  if (option === undefined) {
    return { refusal: invalidAnswerRefusal(item, wanted ? `"${answer.option}" is not one of this item's choices.` : 'Choose one of this item\'s choices.') };
  }
  return { answer: { option, ...(text !== undefined ? { text } : {}) } };
}

export function matchesFilter(item: OwnerItem, filter: OwnerInboxListFilter, kinds: ReadonlySet<OwnerItemKind> | null): boolean {
  const status = filter.status ?? 'open';
  if (status === 'open' && item.status !== 'open') return false;
  if (status === 'closed' && item.status === 'open') return false;
  if (kinds && !kinds.has(item.kind)) return false;
  // An open decision waits on no one: it is listed only where it is asked for by kind (/decisions).
  if (!kinds && status === 'open' && item.kind === 'decision') return false;
  if (filter.sessionId !== undefined && item.sessionId !== filter.sessionId) return false;
  return true;
}

export function newestFirst(a: OwnerItem, b: OwnerItem): number {
  return sortTime(b) - sortTime(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Read an answer's delivery from the wire; undefined when it is not one. */
export function readOwnerAnswerDelivery(value: unknown): OwnerAnswerDelivery | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record['state'] !== 'string' || !DELIVERY_STATES.has(record['state']) || typeof record['to'] !== 'string') return undefined;
  return {
    state: record['state'] as OwnerAnswerDeliveryState,
    to: record['to'],
    ...(typeof record['reason'] === 'string' ? { reason: record['reason'] } : {}),
  };
}

/** Read an inbox item from the wire; undefined when it is not one. */
export function readOwnerItem(value: unknown): OwnerItem | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record['id'] !== 'string' || typeof record['kind'] !== 'string' || !ITEM_KINDS.has(record['kind'])
    || typeof record['status'] !== 'string' || !ITEM_STATUSES.has(record['status'])
    || typeof record['title'] !== 'string' || typeof record['detail'] !== 'string'
    || !Array.isArray(record['options']) || !record['options'].every((option) => typeof option === 'string')
    || typeof record['createdAt'] !== 'number') {
    return undefined;
  }
  if (record['delivery'] === undefined) return record as unknown as OwnerItem;
  const { delivery: rawDelivery, ...rest } = record;
  const delivery = readOwnerAnswerDelivery(rawDelivery);
  return { ...(rest as unknown as OwnerItem), ...(delivery ? { delivery } : {}) };
}
