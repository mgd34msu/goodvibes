import { PROGRAM_NAMES, type DriverId, type DriverStatusRecord } from '@goodvibes/contracts';

/** What a program is called where it can be chosen. */
export const nameOfProgram = (id: DriverId): string => (id === 'acp' ? 'ACP agent' : PROGRAM_NAMES[id]);

/** Whether a program can be used as it is, in a word or two. */
export function programState(
  { id, installed, authenticated, signInUnknown }: { readonly id: string } & Partial<Pick<DriverStatusRecord, 'installed' | 'authenticated' | 'signInUnknown'>>,
): string {
  if (id !== 'native' && !installed) return 'not installed';
  if (authenticated) return 'ready';
  if (signInUnknown) return 'installed';
  return id === 'native' ? 'no key yet' : 'not signed in';
}
