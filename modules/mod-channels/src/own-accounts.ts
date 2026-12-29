import { randomInt } from 'node:crypto';
import { normalizeWhatsAppPhone } from './whatsapp-ntfy.ts';

/**
 * Which chat accounts may write to GoodVibes.
 *
 * Several accounts can write in a Slack or Discord channel, and in a WhatsApp channel set to accept any
 * number ("*"). There the user's own account has to be known first: by its ID, or by a one-time code the
 * user sends in the channel. What arrives on any other channel counts as the user, except that Telegram
 * has its own rule (the configured private chat, and listed IDs in groups).
 */

// Without 0/O, 1/I/L and similar pairs, because the code may be typed on a phone.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_RE = /(?<![A-Z0-9])GV-([A-Z0-9]{4})-([A-Z0-9]{4})(?![A-Z0-9])/i;

export function newAccountCode(): string {
  const part = (): string => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  return `GV-${part()}-${part()}`;
}

/** The one-time code a message holds. Only the first one counts, so one message is one try. */
export function accountCodeIn(content: string): string | undefined {
  const found = CODE_RE.exec(content);
  return found ? `GV-${found[1]}-${found[2]}`.toUpperCase() : undefined;
}

export function needsKnownAccount(kind: string, target: string): boolean {
  if (kind === 'slack' || kind === 'discord') return true;
  return kind === 'whatsapp' && target.split(':')[1]?.trim() === '*';
}

/** The account ID as it is saved, from the sender a listener or webhook reports or the ID the user entered. */
export function accountId(kind: string, sender: string): string {
  if (kind === 'whatsapp') return normalizeWhatsAppPhone(sender);
  return sender.trim().replace(/^(?:discord|tg):/, '');
}

export function isKnownAccount(
  profile: { readonly kind: string; readonly allowedSenderIds?: readonly string[] | undefined },
  sender: string,
): boolean {
  const id = accountId(profile.kind, sender);
  return id !== '' && (profile.allowedSenderIds ?? []).some((known) => accountId(profile.kind, known) === id);
}

/** The message came from an account that is not added to the channel. */
export class AccountNotAddedError extends Error {
  constructor(channelLabel: string) {
    super(
      `The account that wrote this is not added to channel "${channelLabel}". Enter its account ID, or create a code and send it in the channel from that account.`,
    );
    this.name = 'AccountNotAddedError';
  }
}

/** The message was the channel's one-time code: its account is added now, and there is nothing to pass on. */
export class AccountCodeUsedError extends Error {
  constructor() {
    super('The code was accepted and the account was added. The message was not passed on.');
    this.name = 'AccountCodeUsedError';
  }
}

/** The message was received before. */
export class DuplicateMessageError extends Error {
  constructor(externalMessageId: string) {
    super(`Duplicate inbound channel message "${externalMessageId}" ignored`);
    this.name = 'DuplicateMessageError';
  }
}

/** A message a listener or webhook leaves out without failing. */
export function isDroppedInbound(err: unknown): boolean {
  return err instanceof AccountNotAddedError || err instanceof AccountCodeUsedError || err instanceof DuplicateMessageError;
}
