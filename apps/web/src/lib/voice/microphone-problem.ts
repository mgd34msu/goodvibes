import { NO_MICROPHONE, NO_RECORDER } from '@goodvibes/contracts/recorder-failure';
import { isDesktopShell } from '../desktop-bridge.ts';
import { errMsg } from '../rpc-helpers.ts';

/** What a browser is asked for. Some speech services only listen to one channel, and some microphones have two. */
export const ONE_CHANNEL: MediaStreamConstraints = { audio: { channelCount: 1 } };

/**
 * Why a browser doesn't give the microphone. Each has other words for it, under the same names.
 * @param refused why the service or the desktop app had no sound of it before. They see more than a browser that finds none.
 */
export function microphoneProblem(err: unknown, refused?: string): string {
  const name = typeof err === 'object' && err !== null && 'name' in err ? err.name : '';
  if (name === 'NotAllowedError') return `${isDesktopShell() ? 'This computer' : 'The browser'} doesn't let GoodVibes use the microphone`;
  // The web view of the desktop app on Linux says that none is as it was wished when there is none. GoodVibes takes any
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return refused === undefined || refused === NO_RECORDER ? NO_MICROPHONE : refused;
  if (name === 'NotReadableError') return 'The microphone can\'t be used. Perhaps another program has it.';
  return `The microphone can't be used: ${errMsg(err)}`;
}
