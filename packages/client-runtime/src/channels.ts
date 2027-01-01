/** The messaging channels, as the apps show and change them. */
import type { ProgramRpcCall } from './program-models.ts';
import { isRefused } from './rpc-error.ts';
import { filledIn, type AccessField } from './sign-in-fields.ts';
import { storeKeys } from './credential-form-save.ts';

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
  /** GoodVibes listens to it or goes on trying to, until it is stopped. */
  readonly listenerBegun?: boolean | undefined;
  /** It is not known yet whether that works. */
  readonly listenerConnecting?: boolean | undefined;
  /** The names of the secrets it can't listen or answer without and that are not saved. */
  readonly missingSecrets?: readonly string[] | undefined;
  /** Its secret address is no longer saved, and nothing else of it is lost. */
  readonly isAddressMissing?: boolean | undefined;
  /** Why what was written while nothing listened can't be fetched, or what of it was left out, in whole sentences. */
  readonly missedProblem?: string | undefined;
  /** Why nothing comes from it now though it should be listened to, in whole sentences. */
  readonly listenProblem?: string | undefined;
  /** Only added accounts can write to GoodVibes here. */
  readonly accountRequired?: boolean | undefined;
  readonly allowedSenderIds?: readonly string[] | undefined;
  /** What other senders write waits for the user. */
  readonly quarantineNonOwner?: boolean | undefined;
  /** The one-time code that adds an account, while it waits to be sent. */
  readonly accountCode?: string | undefined;
}

/** A messaging service, and what a channel of it leads to. */
export interface ChannelKind {
  readonly name: string;
  readonly target: string;
  readonly example: string;
  /** What has to be there for it, in whole sentences. */
  readonly help: string;
}

/** By the `kind` of a channel, in the order they are offered. */
export const CHANNEL_KINDS: Readonly<Record<string, ChannelKind>> = {
  webhook: { name: 'Webhook', target: 'Address', example: 'https://example.com/hook', help: 'GoodVibes only sends there.' },
  slack: {
    name: 'Slack',
    target: 'Channel ID',
    example: 'C0123456789',
    help: 'It uses the sign-in for Slack. With an address at hooks.slack.com GoodVibes only sends.',
  },
  discord: {
    name: 'Discord',
    target: 'Channel ID',
    example: '123456789',
    help: 'It uses the sign-in for Discord. With the address of a webhook GoodVibes only sends.',
  },
  telegram: {
    name: 'Telegram',
    target: 'Chat ID',
    example: '123456789',
    help: 'It uses the sign-in for Telegram. In a group, only the accounts you add can write to GoodVibes.',
  },
  whatsapp: {
    name: 'WhatsApp',
    target: 'ID of the phone number, and your number',
    example: '1234567890:15551234567',
    help: `The ID is the one WhatsApp Business gives the number. With * for your number, several accounts can write. It uses the sign-in for WhatsApp.`,
  },
  ntfy: {
    name: 'ntfy',
    target: 'Address of the topic',
    example: 'https://ntfy.sh/my-topic',
    help: 'A topic that needs a sign-in uses the one for ntfy.',
  },
  homeassistant: {
    name: 'Home Assistant',
    target: 'Notify service',
    example: 'notify.mobile_app_phone',
    help: 'Or persistent_notification, which shows it in Home Assistant itself.',
  },
  matrix: {
    name: 'Matrix',
    target: 'Server and room',
    example: 'https://server|!room',
    help: 'GoodVibes only sends there, with the sign-in for Matrix. Matrix shows the ID of a room in the settings of the room. All of it belongs here, such as !abc:example.com.',
  },
  teams: { name: 'Microsoft Teams', target: 'Address of the incoming webhook', example: 'https://…', help: 'GoodVibes only sends there. Teams shows the address where you add the webhook.' },
  mattermost: {
    name: 'Mattermost',
    target: 'Server and channel ID',
    example: 'https://server|channel',
    help: 'GoodVibes only sends there, with the sign-in for Mattermost. The address of an incoming webhook works too, without a sign-in.',
  },
  irc: {
    name: 'IRC',
    target: 'Server and channel',
    example: 'ircs://server:6697/#room',
    help: 'GoodVibes only sends there. It needs encryption, so the address begins with ircs://. A server that wants a password uses the sign-in for IRC.',
  },
};

export const channelKindName = (kind: string): string => CHANNEL_KINDS[kind]?.name ?? kind;

/** Where a channel leads to, as it is shown: the service puts a mark where it leaves out what others could write there with. */
export const channelAddress = (target: string): string => target.replace(/\[REDACTED(?:_[A-Z]+)*\]/g, '…');

/** The calls that begin and end listening to a channel. */
export interface ChannelListener {
  readonly start: string;
  readonly stop: string;
}

/** A service whose channels need a sign-in of its own, by the kind of the channel. */
export interface ChannelSignIn {
  readonly kind: string;
  readonly name: string;
  readonly fields: readonly AccessField[];
  /** Each field is stored under its `key`. Without it the channels save them. */
  readonly isStoredByKey?: true | undefined;
}

export const CHANNEL_SIGN_INS: readonly ChannelSignIn[] = [
  {
    kind: 'slack',
    name: 'Slack',
    isStoredByKey: true,
    fields: [
      { key: 'SLACK_BOT_TOKEN', label: 'Bot token', isSecret: true, help: 'With it GoodVibes writes there. It begins with xoxb-.' },
      { key: 'SLACK_APP_TOKEN', label: 'App-level token', isSecret: true, help: 'With it GoodVibes reads what is written. It begins with xapp-.' },
      { key: 'SLACK_SIGNING_SECRET', label: 'Signing secret', isSecret: true, help: 'Only when Slack sends what is written by webhook.' },
    ],
  },
  {
    kind: 'discord',
    name: 'Discord',
    isStoredByKey: true,
    fields: [{ key: 'DISCORD_BOT_TOKEN', label: 'Bot token', isSecret: true, help: 'Discord shows it once, under Bot in the settings of your app.' }],
  },
  {
    kind: 'telegram',
    name: 'Telegram',
    isStoredByKey: true,
    fields: [{ key: 'TELEGRAM_BOT_TOKEN', label: 'Bot token', isSecret: true, help: 'You get it from @BotFather in Telegram.' }],
  },
  {
    kind: 'whatsapp',
    name: 'WhatsApp',
    fields: [
      { key: 'whatsappAccessToken', label: 'Access token', isSecret: true },
      { key: 'whatsappAppSecret', label: 'App secret', isSecret: true, help: 'GoodVibes knows by it that a message comes from WhatsApp.' },
      { key: 'whatsappVerifyToken', label: 'Verify token', isSecret: true, help: 'The same as in the settings of the webhook at WhatsApp.' },
    ],
  },
  {
    kind: 'ntfy',
    name: 'ntfy',
    fields: [
      { key: 'ntfyServerUrl', label: 'Server that wants it', help: 'As https://ntfy.sh. Without one, all your topics use the token.' },
      { key: 'ntfyAccessToken', label: 'Access token', isSecret: true },
    ],
  },
  {
    kind: 'matrix',
    name: 'Matrix',
    fields: [{ key: 'matrixAccessToken', label: 'Access token', isSecret: true }],
  },
  {
    kind: 'teams',
    name: 'Microsoft Teams',
    fields: [
      { key: 'teamsServiceUrl', label: 'Server that wants it', help: "Only for one that isn't Microsoft's." },
      { key: 'teamsBotToken', label: 'Bot token', isSecret: true },
    ],
  },
  {
    kind: 'mattermost',
    name: 'Mattermost',
    fields: [{ key: 'mattermostToken', label: 'Access token', isSecret: true }],
  },
  {
    kind: 'irc',
    name: 'IRC',
    fields: [
      { key: 'ircServerUrl', label: 'Server that wants it', help: 'As ircs://irc.example.com:6697. Without one, all your IRC channels use the password.' },
      { key: 'ircPassword', label: 'Password', isSecret: true },
    ],
  },
];

/** Saves what was typed; a field that is empty stays as it is saved. */
export async function saveChannelSignIn(
  call: ProgramRpcCall,
  { isStoredByKey }: Pick<ChannelSignIn, 'isStoredByKey'>,
  typed: Readonly<Record<string, string>>,
): Promise<void> {
  if (isStoredByKey) await storeKeys(call, filledIn(typed));
  else await call('channels.extended.configure', filledIn(typed));
}

/** How GoodVibes listens to a channel; missing where the service brings the messages by itself. */
export function channelListener({ kind, target }: Pick<MessagingChannel, 'kind' | 'target'>): ChannelListener | undefined {
  if (kind === 'ntfy') return { start: 'channels.ntfy.startSubscriber', stop: 'channels.ntfy.stopSubscriber' };
  if (/^https?:\/\//i.test(target.trim())) return undefined;
  if (kind === 'telegram') return { start: 'channels.telegram.startPolling', stop: 'channels.telegram.stopPolling' };
  if (kind === 'slack') return { start: 'channels.slack.startSocket', stop: 'channels.slack.stopSocket' };
  if (kind === 'discord') return { start: 'channels.discord.startGateway', stop: 'channels.discord.stopGateway' };
  return undefined;
}

/** While its service can't be reached, nothing comes from a channel, though GoodVibes goes on trying. */
export function listeningText({ listenerActive, listenerConnecting, listenProblem }: Pick<MessagingChannel, 'listenerActive' | 'listenerConnecting' | 'listenProblem'>): string {
  if (listenerConnecting) return 'Connecting…';
  return listenerActive && !listenProblem ? 'listening' : 'not listening';
}

/** Begins to listen to a channel. False when it still connects then, or was stopped before the service answered. */
export async function startListening(call: ProgramRpcCall, { start }: ChannelListener, channelId: string): Promise<boolean> {
  const { started, isConnecting } = await call(start, { channelId }) as { readonly started: boolean; readonly isConnecting?: boolean };
  return started && isConnecting !== true;
}

/** The sign-in that a channel uses. A channel that only sends to the address of a webhook needs none. */
export function signInOfChannel({ kind, target }: Pick<MessagingChannel, 'kind' | 'target'>): ChannelSignIn | undefined {
  const onlySends = ['slack', 'discord', 'mattermost'].includes(kind) && /^https?:\/\/[^|]*$/i.test(target.trim());
  return onlySends ? undefined : CHANNEL_SIGN_INS.find((signIn) => signIn.kind === kind);
}

/** What of its sign-in a channel still waits for, if anything, by the names the fields for it have. */
export function missingSecretsText({ kind, missingSecrets: missing = [] }: Pick<MessagingChannel, 'kind' | 'missingSecrets'>): string | undefined {
  if (missing.length === 0) return undefined;
  const fields = CHANNEL_SIGN_INS.find((signIn) => signIn.kind === kind)?.fields ?? [];
  const names = missing.map((key) => fields.find((field) => field.key === key)?.label.toLowerCase() ?? key);
  return `The ${names.join(' and the ')} ${names.length > 1 ? 'are' : 'is'} missing`;
}

/** The field for the secret address of a channel that is no longer saved, and why it is there. */
export function missingAddress({ kind, target, isAddressMissing }: Pick<MessagingChannel, 'kind' | 'target' | 'isAddressMissing'>): {
  readonly problem: string;
  readonly field: string;
  readonly example?: string | undefined;
} | undefined {
  if (!isAddressMissing) return undefined;
  const problem = 'Its address is no longer saved. Enter it again.';
  const { target: field = 'Address', example } = CHANNEL_KINDS[kind] ?? {};
  const isWebhook = ['slack', 'discord', 'mattermost'].includes(kind) && !target.includes('|');
  return isWebhook ? { problem, field: 'Address of the webhook', example: 'https://…' } : { problem, field, example };
}

/** Several account IDs typed in one line. A phone number may be written with spaces. */
export function typedAccountIds(kind: string, text: string): string[] {
  return text.split(kind === 'whatsapp' ? ',' : /[,\s]+/).map((id) => id.trim()).filter((id) => id.length > 0);
}

/** Changes only what is named, `null` for none. What was changed elsewhere in the meantime stays. */
export async function changeChannel(
  call: ProgramRpcCall,
  channelId: string,
  change: {
    readonly target?: string;
    readonly enabled?: boolean;
    readonly projectId?: string | null;
    readonly allowedSenderIds?: readonly string[] | null;
    readonly quarantineNonOwner?: boolean;
  },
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
  /** The address it was to go to, without its secrets. 4.4.0 has kept none for most channels. */
  readonly originalTarget?: string | undefined;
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
    readonly items: ReadonlyArray<UndeliveredMessage & { readonly originalTarget: string }>;
    readonly total?: number;
  };
  const messages = items.map(({ originalTarget, ...message }): UndeliveredMessage => {
    const address = channelAddress(originalTarget);
    return address === '…' ? message : { ...message, originalTarget: address };
  });
  return waitingMessages(messages, total, channelId);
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
  const messages = reviews.map(({ content, sender, ...message }): HeldMessage => ({
    ...message, sender: sender.replace(/^(?:tg|discord):/, 'account '), text: content,
  }));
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

/** It is not sent any more, and no longer among those that wait. */
export async function dropUndelivered(call: ProgramRpcCall, id: string): Promise<void> {
  await call('channels.dlq.discard', { id });
}

export async function decideHeldMessage(call: ProgramRpcCall, id: string, decision: 'approved' | 'denied'): Promise<void> {
  await call('channels.delegated.resolve', { id, decision });
}
