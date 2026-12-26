import { StoppedWaitingError } from '@goodvibes/client-runtime';

/** Bun's advice for its programmers, at the end of what the service passes on. */
const BUN_ADVICE = / For more information, pass `verbose: true`.*$/;

export function errMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(BUN_ADVICE, '');
}

/** The heading above what became of a call. One nobody waits for any more has not failed. */
export const failedLabel = (label: string, err: unknown): string => (err instanceof StoppedWaitingError ? label : `${label} (error)`);

/** An answer as text, all of it: IDs that the next step needs may stand at its end. */
export function previewJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export { isUnknownMethod as isRpcNotFound } from '@goodvibes/client-runtime';
