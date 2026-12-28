/**
 * What GoodVibes was to do and did not get done, as both apps show it: what was cut off by a restart, so that nobody
 * knows whether it was done, or what failed at every try. The person says for each whether it is tried again.
 */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { ProgramRpcCall } from './program-models.ts';

export interface OutboxRow {
  readonly id: number;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly sessionId?: string | undefined;
  readonly attempts: number;
  readonly lastError?: string | undefined;
  readonly deadLetteredAt?: number | undefined;
}

export interface OutboxPage {
  readonly rows: readonly OutboxRow[];
  /** Missing on the last page. */
  readonly nextCursor?: string | undefined;
  readonly total: number;
}

export const OUTBOX_ROWS_AT_ONCE = 200;

export const OUTBOX_LISTS = {
  'cut-off': {
    method: 'outbox.listUnknown',
    title: 'Cut off by a restart',
    what: 'The actions that were cut off',
    none: 'None. An action stands here when GoodVibes stopped in the middle of it, so that nobody knows whether it was done.',
  },
  failed: {
    method: 'daemon.outbox.deadLetters',
    title: 'Not delivered',
    what: 'The things that were not delivered',
    none: 'None. A message or another action stands here when it failed at every try.',
  },
} as const;

export type OutboxListName = keyof typeof OUTBOX_LISTS;

export interface OutboxAction {
  readonly label: string;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly said: string;
}

const LEAVE: OutboxAction = { label: 'Leave it', method: 'outbox.resolveUnknown', params: { resolution: 'abandon' }, said: 'It is left as it was.' };

/** What can be done with a row of each list. */
export const OUTBOX_ACTIONS: Readonly<Record<OutboxListName, readonly OutboxAction[]>> = {
  'cut-off': [{ label: 'Do it again', method: 'outbox.resolveUnknown', params: { resolution: 'requeue' }, said: 'It is being done again.' }, LEAVE],
  failed: [{ label: 'Try it again', method: 'daemon.outbox.requeue', params: {}, said: 'It is being tried again.' }, LEAVE],
};

export function outboxRowName({ kind, payload }: OutboxRow): string {
  switch (kind) {
    case 'run_turn': return 'A reply';
    case 'turn.suspension.wakeup': return 'Going on with a reply that was waiting';
    case 'channels.outbound': return `A message to ${typeof payload['channelId'] === 'string' ? payload['channelId'] : 'a channel'}`;
    case 'push.notify': return `A notification to ${typeof payload['deviceName'] === 'string' ? payload['deviceName'] : 'a device'}`;
    case 'ci_watch.notify': return 'Acting on a failed check';
    case 'skills.curate': return 'Writing down a proposal for a skill';
    default: return kind;
  }
}

/** Where it belongs to, and how it was tried. */
export function outboxRowAbout({ attempts, deadLetteredAt }: OutboxRow, chat: string | undefined): string {
  return [
    ...(chat ? [`in "${chat}"`] : []),
    ...(deadLetteredAt ? [`given up ${new Date(deadLetteredAt).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' })}`] : []),
    `tried ${attempts === 1 ? 'once' : `${attempts} times`}`,
  ].join(', ');
}

/** What the message says, for a row that is one. */
export const outboxRowText = ({ payload }: OutboxRow): string | undefined => (typeof payload['text'] === 'string' ? payload['text'] : undefined);

/** False when it can't be done with this row any more. */
export async function settleOutboxRow(call: ProgramRpcCall, { id }: Pick<OutboxRow, 'id'>, { method, params }: OutboxAction): Promise<boolean> {
  return (await call(method, { id, ...params }) as { readonly ok: boolean }).ok;
}

export const OUTBOX_NOT_AGAIN = 'It could not be started again: it is settled already, or its chat is closed, waiting or busy.';
