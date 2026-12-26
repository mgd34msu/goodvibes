import { NO_MICROPHONE, NO_RECORDER } from '@goodvibes/contracts/recorder-failure';
import { errMsg } from '../rpc-helpers.ts';

/** What a browser is asked for. Some speech services only listen to one channel, and some microphones have two. */
export const ONE_CHANNEL: MediaStreamConstraints = { audio: { channelCount: 1 } };

/** There the speech recognition ends at each pause, and what is said until the next one has begun is lost. */
export const onAndroid = (): boolean => typeof navigator !== 'undefined' && /Android/.test(navigator.userAgent);

/**
 * Why a browser doesn't give the microphone. Each has other words for it, under the same names.
 * @param refused why the service or the desktop app had no sound of it before. They see more than a browser that finds none.
 */
export function microphoneProblem(err: unknown, refused?: string): string {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError') return 'The browser doesn\'t let GoodVibes use the microphone';
  if (name === 'NotFoundError') return refused === undefined || refused === NO_RECORDER ? NO_MICROPHONE : refused;
  if (name === 'NotReadableError') return 'The microphone can\'t be used. Perhaps another program has it.';
  return `The microphone can't be used: ${errMsg(err)}`;
}
