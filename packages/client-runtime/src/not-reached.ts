/** What is said when the service of GoodVibes can't be reached. Each browser has other words for it, and so has Bun. */
export const NOT_REACHED = "GoodVibes can't be reached at the moment";

export class NotReachedError extends Error {
  constructor(cause?: unknown) {
    super(NOT_REACHED, { cause });
    this.name = 'NotReachedError';
  }
}

/** Waits for a request to the service, or for its answer. What was stopped with `signal` keeps the reason for that. */
export async function fromService<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  try {
    return await work;
  } catch (err) {
    throw signal?.aborted ? err : new NotReachedError(err);
  }
}

/** The connection broke, and nobody can tell any more what became of the call. */
export class LostAnswerError extends Error {
  constructor(cause: unknown) {
    super('The connection to GoodVibes broke before the answer came. It is not known whether this was done.', { cause });
    this.name = 'LostAnswerError';
  }
}

/** The person no longer waits for a call that was not stopped, or not yet. */
export class StoppedWaitingError extends Error {
  constructor(whatOfTheWork: string) {
    super(`Stopped waiting. ${whatOfTheWork}`);
    this.name = 'StoppedWaitingError';
  }
}

/** What is said after a call that ended with an error: `what` was not done, and why. One nobody waits for any more may still be done. */
export function whyNotDone(what: string, err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return err instanceof StoppedWaitingError ? reason : `${what}: ${reason}`;
}

/** The service has begun to start and says what it is doing. */
export class StillStartingError extends Error {
  override readonly name = 'StillStartingError';
}

/** The code of what GoodVibes answers while it stops. */
export const STOPPING_CODE = 'SERVICE_UNAVAILABLE';

/** Whether a call failed for want of a connection, and not because the service refused it. */
export const isNotReached = (err: unknown): boolean =>
  err instanceof NotReachedError || err instanceof LostAnswerError || (err instanceof Error && 'code' in err && err.code === STOPPING_CODE);

const LOADS_BY_ITSELF = 'It loads by itself as soon as it can.';

/** Why something isn't there that is read again by itself as soon as the connection is back. */
export const whyNotLoaded = (err: unknown): string => (
  isNotReached(err) ? `${NOT_REACHED}. ${LOADS_BY_ITSELF}` : err instanceof Error ? err.message : String(err)
);

/** Whether a screen says with this text that it fills itself once the connection is back. */
export const loadsByItself = (text: string): boolean => text.includes(LOADS_BY_ITSELF);
