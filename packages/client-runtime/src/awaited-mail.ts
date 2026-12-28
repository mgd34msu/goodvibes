/** The mails a person waits for. When one arrives, the list says so and the devices with notifications switched on are told. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { GoodVibesClient } from './client.ts';

export interface AwaitedMail {
  readonly id: string;
  readonly label: string;
  readonly fromPattern?: string | undefined;
  readonly subjectPattern?: string | undefined;
  readonly expiresAt: number;
  readonly matchedEmailId?: string | undefined;
  readonly matchedAt?: number | undefined;
}

export interface AwaitedMailDraft {
  readonly label: string;
  readonly sender: string;
  readonly subject: string;
  readonly hours: string;
}

export const NEW_AWAITED_MAIL: AwaitedMailDraft = { label: '', sender: '', subject: '', hours: '72' };

const timeToWaitMs = ({ hours }: AwaitedMailDraft): number => Math.ceil(Number(hours.trim().replace(',', '.')) * 3_600_000);

/** What is still missing or wrong. */
export function awaitedMailProblem(draft: AwaitedMailDraft): string | undefined {
  if (!draft.label.trim()) return 'Enter a name for it';
  if (!draft.sender.trim() && !draft.subject.trim()) return 'Enter its sender, or words in its subject';
  const ms = timeToWaitMs(draft);
  if (!(ms > 0)) return 'Enter for how many hours to wait';
  return Number.isNaN(new Date(Date.now() + ms).getTime()) ? 'Enter fewer hours, as there is no date that far away' : undefined;
}

export async function loadAwaitedMails(client: Pick<GoodVibesClient, 'call'>): Promise<readonly AwaitedMail[]> {
  return (await client.call<{ readonly expectations: readonly AwaitedMail[] }>('email.expectations.list', { includeMatched: true })).expectations;
}

export async function waitForMail(client: Pick<GoodVibesClient, 'call'>, draft: AwaitedMailDraft): Promise<void> {
  const sender = draft.sender.trim();
  const subject = draft.subject.trim();
  await client.call('email.expectations.add', {
    label: draft.label.trim(),
    ...(sender ? { fromPattern: sender } : {}),
    ...(subject ? { subjectPattern: subject } : {}),
    ttlMs: timeToWaitMs(draft),
  });
}

/** Takes it off the list, whether it has arrived or not. */
export async function forgetAwaitedMail(client: Pick<GoodVibesClient, 'call'>, id: string): Promise<void> {
  await client.call('email.expectations.remove', { id });
}

/** By what it is known: its sender and the words in its subject. */
export const awaitedMailText = ({ fromPattern, subjectPattern }: AwaitedMail): string => [
  ...(fromPattern ? [`from ${fromPattern}`] : []),
  ...(subjectPattern ? [`subject with "${subjectPattern}"`] : []),
].join(', ');

/** Whether it has arrived, is still waited for, or did not come in time. */
export function howAwaitedMailStands({ matchedEmailId, matchedAt, expiresAt }: AwaitedMail, now = Date.now()): { readonly hasArrived: boolean; readonly text: string } {
  const at = (time: number): string => new Date(time).toLocaleString(DATE_LANGUAGE, { dateStyle: 'short', timeStyle: 'short' });
  if (matchedEmailId !== undefined) return { hasArrived: true, text: matchedAt === undefined ? 'arrived' : `arrived ${at(matchedAt)}` };
  return { hasArrived: false, text: expiresAt > now ? `waiting until ${at(expiresAt)}` : `did not arrive by ${at(expiresAt)}` };
}
