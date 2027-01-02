import type { AssistantPicture } from '@goodvibes/contracts';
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
  /** A few words about themselves. */
  readonly bio?: string;
  /** The addresses of their pages elsewhere. An older GoodVibes has none. */
  readonly links?: readonly string[];
  /** The id of their picture, another one for each. */
  readonly picture?: string;
}

/** What is changed of them; an empty text takes a detail out. */
export type OwnerDetailsChange = Pick<OwnerDetails, 'displayName' | 'email' | 'timezone' | 'bio' | 'links'>;

/** Who gets to know the details. */
export const OWNER_DETAILS_TOLD = 'The agent is told your time zone, but not your name or email. Both are left out of chats you export and of the file you can save for support.';

export async function loadOwnerDetails(call: ProgramRpcCall): Promise<OwnerDetails> {
  const { profile } = await call('owner.get', {}) as { readonly profile: OwnerDetails | null };
  return profile ?? {};
}

export async function saveOwnerDetails(call: ProgramRpcCall, changed: OwnerDetailsChange): Promise<OwnerDetails> {
  return await call('owner.update', { ...changed }) as OwnerDetails;
}

export async function loadOwnerPicture(call: ProgramRpcCall): Promise<AssistantPicture | null> {
  return await call('owner.picture', {}) as AssistantPicture | null;
}

/** `null` takes it away. */
export async function setOwnerPicture(call: ProgramRpcCall, picture: AssistantPicture | null): Promise<OwnerDetails> {
  return await call('owner.setPicture', { picture }) as OwnerDetails;
}

/** What stands below the time zone when schedules can't go by what is written there. */
export const otherClockText = ({ clockZone }: OwnerDetails): string | undefined => (clockZone === undefined
  ? undefined
  : `The agent reads this as you wrote it. Schedules, dates and spending limits go by ${clockZone}, the time zone of the computer GoodVibes runs on, until you write one like Europe/Berlin.`);
