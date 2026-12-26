/** The messaging channels, as the apps show and change them. */
import type { ProgramRpcCall } from './program-models.ts';
import { isRefused } from './rpc-error.ts';

export interface MessagingChannel {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  /** Where it leads to, without its secrets. */
  readonly target: string;
  readonly enabled: boolean;
  /** Missing when messages go to the project used last. */
  readonly projectId?: string | undefined;
  readonly listenerActive?: boolean | undefined;
  /** The names of the secrets it can't listen or answer without and that are not saved. */
  readonly missingSecrets?: readonly string[] | undefined;
  /** Why what was written while nothing listened can't be fetched, or what of it was left out, in whole sentences. */
  readonly missedProblem?: string | undefined;
  /** Only added accounts can write to GoodVibes here. */
  readonly accountRequired?: boolean | undefined;
  readonly allowedSenderIds?: readonly string[] | undefined;
  /** What other senders write waits for the user. */
  readonly quarantineNonOwner?: boolean | undefined;
  /** The one-time code that adds an account, while it waits to be sent. */
  readonly accountCode?: string | undefined;
}

export interface ChannelListener {
  readonly start: string;
  readonly stop: string;
  readonly label: string;
}

/** How GoodVibes listens to a channel; missing where the service brings the messages by itself. */
export function channelListener({ kind, target }: Pick<MessagingChannel, 'kind' | 'target'>): ChannelListener | undefined {
  if (kind === 'ntfy') return { start: 'channels.ntfy.startSubscriber', stop: 'channels.ntfy.stopSubscriber', label: 'Stream' };
  if (/^https?:\/\//i.test(target.trim())) return undefined;
  if (kind === 'telegram') return { start: 'channels.telegram.startPolling', stop: 'channels.telegram.stopPolling', label: 'Polling' };
  if (kind === 'slack') return { start: 'channels.slack.startSocket', stop: 'channels.slack.stopSocket', label: 'Socket' };
  if (kind === 'discord') return { start: 'channels.discord.startGateway', stop: 'channels.discord.stopGateway', label: 'Gateway' };
  return undefined;
}

/** Which secrets a channel still waits for, if any. */
export function missingSecretsText({ missingSecrets: missing = [] }: Pick<MessagingChannel, 'missingSecrets'>): string | undefined {
  return missing.length > 0 ? `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing` : undefined;
}

/** Several account IDs typed in one line. A phone number may be written with spaces. */
export function typedAccountIds(kind: string, text: string): string[] {
  return text.split(kind === 'whatsapp' ? ',' : /[,\s]+/).map((id) => id.trim()).filter((id) => id.length > 0);
}

/** Changes only what is named, `null` for none. What was changed elsewhere in the meantime stays. */
export async function changeChannel(
  call: ProgramRpcCall,
  channelId: string,
  change: { readonly enabled?: boolean; readonly projectId?: string | null; readonly allowedSenderIds?: readonly string[] | null },
): Promise<void> {
  const { profiles } = await call('channels.listProfiles', {}) as { readonly profiles: readonly MessagingChannel[] };
  const now = profiles.find(({ id }) => id === channelId);
  if (!now) throw new Error('This channel was removed.');
  // Left out, `enabled` would switch a channel on that is off.
  await call('channels.upsertProfile', { id: now.id, kind: now.kind, label: now.label, enabled: now.enabled, ...change });
}

interface Delivery {
  readonly delivered: boolean;
  readonly error?: string;
}

function assertDelivered({ delivered, error }: Delivery): void {
  if (!delivered) throw new Error(error ?? 'The channel did not take the message.');
}

/** Throws the reason when the channel did not take the message. */
export async function sendToChannel(call: ProgramRpcCall, channelId: string, text: string): Promise<void> {
  assertDelivered(await call('channels.send', { channelId, text }) as Delivery);
}

/** A message that did not arrive in its channel. */
export interface UndeliveredMessage {
  readonly id: string;
  readonly channelId: string;
  /** Where it was to go, without its secrets. */
  readonly originalTarget: string;
  readonly text: string;
  readonly errorReason: string;
  readonly createdAt: number;
}

/** What an unknown sender wrote to a Telegram bot, or came here in a backup without an answer. It waits until the user decides on it. */
export interface HeldMessage {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly text: string;
  readonly createdAt: number;
  /** Not from an unknown sender: it had no answer yet when the backup this home comes from was made. */
  readonly isFromBackup?: boolean | undefined;
}

/** A part of the messages that wait, the newest first, and how many wait in all. */
export interface WaitingMessages<Message> {
  readonly items: readonly Message[];
  readonly total: number;
}

interface WaitingPart {
  readonly limit: number;
  readonly offset: number;
}

/** A service up to 4.4.0 gives the newest 100 of all channels and no total. */
function waitingMessages<Message extends { readonly channelId: string }>(all: readonly Message[], total: number | undefined, channelId: string | undefined): WaitingMessages<Message> {
  const items = channelId === undefined ? all : all.filter((message) => message.channelId === channelId);
  return { items, total: total ?? items.length };
}

/** Of one channel, or of all of them. */
export async function undeliveredMessages(call: ProgramRpcCall, part: WaitingPart, channelId?: string): Promise<WaitingMessages<UndeliveredMessage>> {
  const { items, total } = await call('channels.dlq.list', { status: 'queued', ...(channelId ? { channelId } : {}), ...part }) as {
    readonly items: readonly UndeliveredMessage[];
    readonly total?: number;
  };
  return waitingMessages(items, total, channelId);
}

/** Of one channel, or of all of them. `isFromBackup` takes only those of a backup, or only those of unknown senders. */
export async function heldMessages(
  call: ProgramRpcCall,
  part: WaitingPart,
  { channelId, isFromBackup }: { readonly channelId?: string; readonly isFromBackup?: boolean } = {},
): Promise<WaitingMessages<HeldMessage>> {
  const { reviews, total } = await call('channels.delegated.list', {
    state: 'pending',
    ...(channelId ? { channelId } : {}),
    ...(isFromBackup === undefined ? {} : { isFromBackup }),
    ...part,
  }) as {
    readonly reviews: ReadonlyArray<Omit<HeldMessage, 'text'> & { readonly content: string }>;
    readonly total?: number;
  };
  const messages = reviews.map(({ content, ...message }): HeldMessage => ({ ...message, text: content }));
  return waitingMessages(messages.filter((message) => isFromBackup === undefined || isFromBackup === Boolean(message.isFromBackup)), total, channelId);
}

/** `false` when the channel has another address by now and `toNewAddress` was not said. Throws the reason when the channel did not take it. */
export async function sendMessageAgain(call: ProgramRpcCall, id: string, toNewAddress = false): Promise<boolean> {
  let delivery: Delivery;
  try {
    delivery = await call('channels.dlq.replay', { id, ...(toNewAddress ? { toCurrent: true } : {}) }) as Delivery;
  } catch (err) {
    if (!toNewAddress && isRefused(err, 'CHANNEL_MOVED')) return false;
    throw err;
  }
  assertDelivered(delivery);
  return true;
}

export async function decideHeldMessage(call: ProgramRpcCall, id: string, decision: 'approved' | 'denied'): Promise<void> {
  await call('channels.delegated.resolve', { id, decision });
}
