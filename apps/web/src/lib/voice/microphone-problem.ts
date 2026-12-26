import { errMsg } from '../rpc-helpers.ts';

/** Why a browser doesn't give the microphone. Each has other words for it, under the same names. */
export function microphoneProblem(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError') return 'The browser doesn\'t let GoodVibes use the microphone';
  if (name === 'NotFoundError') return 'No microphone was found';
  if (name === 'NotReadableError') return 'The microphone can\'t be used. Perhaps another program has it.';
  return `The microphone can't be used: ${errMsg(err)}`;
}
