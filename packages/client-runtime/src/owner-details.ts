import type { ProgramRpcCall } from './program-models.ts';

/** The part of GoodVibes that keeps the person's own details and the notes about them. */
export const OWNER_MODULE = 'mod-owner-profile';

/** The person's own details, as `owner.get` and `owner.update` answer them. */
export interface OwnerDetails {
  readonly displayName?: string;
  readonly email?: string;
  /** As the person wrote it. */
  readonly timezone?: string;
  /** The time zone that counts, when none can be read from what the person wrote. */
  readonly clockZone?: string;
}

/** What is changed of them; an empty text takes a detail out. */
export type OwnerDetailsChange = Pick<OwnerDetails, 'displayName' | 'email' | 'timezone'>;

/** Who gets to know the details. */
export const OWNER_DETAILS_TOLD = 'The agent is told only your time zone. Your name and address are left out of chats you export and of the file you can save for support.';

export async function loadOwnerDetails(call: ProgramRpcCall): Promise<OwnerDetails> {
  const { profile } = await call('owner.get', {}) as { readonly profile: OwnerDetails | null };
  return profile ?? {};
}

export async function saveOwnerDetails(call: ProgramRpcCall, changed: OwnerDetailsChange): Promise<OwnerDetails> {
  return await call('owner.update', { ...changed }) as OwnerDetails;
}

/** What stands below the time zone when schedules can't go by what is written there. */
export const otherClockText = ({ clockZone }: OwnerDetails): string | undefined => (clockZone === undefined
  ? undefined
  : `The agent reads this as you wrote it. Schedules, dates and spending limits go by ${clockZone}, the time zone of the computer GoodVibes runs on, until you write one like Europe/Berlin.`);
