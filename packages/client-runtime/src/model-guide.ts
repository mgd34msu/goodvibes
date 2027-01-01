/** What an app offers while nothing is set up that could answer. */
import type { DriverId, DriverStatusRecord } from '@goodvibes/contracts';
import { nameOfProgram } from './program-state.ts';

type Call = <T>(method: string, params: unknown) => Promise<T>;

export interface CanAnswer {
  readonly canAnswer: boolean;
  /** A provider is set up, but has no model now. */
  readonly why?: string;
}

/** What the service says of a chat, or of one with that program. Without either it is the one new chats begin with. */
export const askCanAnswer = (call: Call, chat: { readonly sessionId?: string | undefined; readonly driverId?: DriverId | undefined }): Promise<CanAnswer> =>
  call<CanAnswer>('models.canAnswer', { ...(chat.sessionId ? { sessionId: chat.sessionId } : {}), ...(chat.driverId ? { driverId: chat.driverId } : {}) });

export const needsGuide = (said: CanAnswer | undefined): boolean => said !== undefined && !said.canAnswer && said.why === undefined;

export const GUIDE_TITLE = 'Choose what should answer';

/** What stands below the title. `mayChange` is false for an app that may not change the settings. */
export const guideText = ({ isKept, mayChange }: { readonly isKept: boolean; readonly mayChange: boolean }): string => [
  isKept
    ? 'Your message is kept and will be sent as soon as you\'ve chosen.'
    : 'GoodVibes works with programs you have, with a subscription, with an API key or with a model on your own computer. You can change it at any time.',
  ...(mayChange ? [] : ['A sign-in, a key or a local model can only be set up in an app that may change the settings.']),
].join(' ');

/** The programs on the computer of GoodVibes that can answer. An ACP agent has to be set up first. */
export const programsToUse = (programs: readonly DriverStatusRecord[]): ReadonlyArray<{ readonly id: DriverId; readonly label: string }> =>
  programs.filter(({ id, installed }) => installed && id !== 'native' && id !== 'acp').map(({ id }) => ({ id, label: `Use ${nameOfProgram(id)}` }));

/** Looks for a model server on the computer of GoodVibes. True when GoodVibes' own agent has a model now. */
export async function findLocalModel(call: Call): Promise<boolean> {
  await call('models.refresh', { force: true, includeModelsDev: false });
  return (await askCanAnswer(call, { driverId: 'native' })).canAnswer;
}

export const NO_LOCAL_MODEL = 'No model server is running on the computer of GoodVibes. Start yours and choose this again, or add its address here as a connection.';
