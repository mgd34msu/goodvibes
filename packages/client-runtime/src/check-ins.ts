/** Check-ins, a journal of the person's days: how the apps load and save them. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { ProgramRpcCall } from './program-models.ts';

export const CHECK_INS_MODULE = 'mod-checkins';

export interface CheckIn {
  readonly id: string;
  readonly mood?: string | undefined;
  readonly note: string;
  readonly createdAt: number;
}

/** What is typed for a new one. */
export interface CheckInDraft {
  readonly mood: string;
  readonly note: string;
}

/** Some of the check-ins, the newest first, and how many there are in all. */
export async function loadCheckIns(
  call: ProgramRpcCall,
  { limit, offset }: { readonly limit: number; readonly offset: number },
): Promise<{ readonly items: readonly CheckIn[]; readonly total: number }> {
  const { checkins, total } = await call('checkins.list', { limit, offset }) as { readonly checkins: readonly CheckIn[]; readonly total: number };
  return { items: checkins, total };
}

export async function saveCheckIn(call: ProgramRpcCall, { mood, note }: CheckInDraft): Promise<CheckIn> {
  return await call('checkins.record', { ...(mood.trim() ? { mood: mood.trim() } : {}), note: note.trim() }) as CheckIn;
}

/** False when it was gone already. */
export async function deleteCheckIn(call: ProgramRpcCall, { id }: Pick<CheckIn, 'id'>): Promise<boolean> {
  return (await call('checkins.delete', { id }) as { readonly deleted: boolean }).deleted;
}

const TIME = new Intl.DateTimeFormat(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' });

export const checkInTime = ({ createdAt }: Pick<CheckIn, 'createdAt'>): string => TIME.format(createdAt);
