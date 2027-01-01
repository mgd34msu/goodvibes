/** What is said when the service of GoodVibes can't be reached. Each browser has other words for it, and so has Bun. */
export const NOT_REACHED = "GoodVibes can't be reached at the moment";

/** What a request ends with that was still open when the person signed out. No news for them. */
export const SIGNED_OUT = 'Client logged out';

/** Why there is no connection to the service, in words for a person. What the program says to itself about it is the cause. */
export class NotConnectedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'NotConnectedError';
  }
}

/** Nobody answers. */
export class NotReachedError extends NotConnectedError {
  constructor(
    cause?: unknown,
    /** What is known of the reason, for a line that has begun already. */
    readonly why?: string,
  ) {
    super(why === undefined ? NOT_REACHED : `${NOT_REACHED}: ${why}`, cause);
    this.name = 'NotReachedError';
  }
}

/** The service answers, and doesn't let this device in with what it signs in with. */
export class SignInRefusedError extends NotConnectedError {
  constructor(cause?: unknown) {
    super("GoodVibes doesn't accept this sign-in", cause);
    this.name = 'SignInRefusedError';
  }
}

export const SOMETHING_ELSE = 'Something else than GoodVibes answers at this address';
export const RELAY_BROKE = 'the connection over its relay broke';

export const asNotConnected = (err: unknown): NotConnectedError => (err instanceof NotConnectedError ? err : new NotReachedError(err));

/** Of what the ways to the service failed with, the one that tells most. */
export function mostTelling(failures: readonly unknown[]): NotConnectedError {
  const rank = (err: NotConnectedError): number => {
    if (err instanceof StillStartingError) return 0;
    if (err instanceof SignInRefusedError) return 1;
    if (err instanceof NotReachedError) return err.why === undefined ? 4 : 2;
    return 3;
  };
  return failures.map(asNotConnected).sort((a, b) => rank(a) - rank(b))[0] ?? new NotReachedError();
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

const STOPPED_WAITING = 'Stopped waiting. ';

/** The person no longer waits for a call that was not stopped, or not yet. */
export class StoppedWaitingError extends Error {
  constructor(whatOfTheWork: string) {
    super(`${STOPPED_WAITING}${whatOfTheWork}`);
    this.name = 'StoppedWaitingError';
  }
}

export const STOPPED_LOADING = 'Loading was stopped.';

/** The same for a call that only reads: there is nothing that may still be done. */
export class StoppedLoadingError extends StoppedWaitingError {
  constructor() {
    super('');
    this.message = STOPPED_LOADING;
  }
}

const textOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Whether an error, or its text where a screen has kept only that, tells no more than that nobody waits for the call. */
export function isOnlyNotWaited(err: unknown): boolean {
  const text = textOf(err);
  return text === STOPPED_LOADING || text.startsWith(STOPPED_WAITING);
}

/** What is said after a call that ended with an error, or with this text of one: `what` was not done, and why. One nobody waits for any more may still be done. */
export const whyNotDone = (what: string, err: unknown): string => (isOnlyNotWaited(err) ? textOf(err) : `${what}: ${textOf(err)}`);

/** The service has begun to start and says what it is doing. */
export class StillStartingError extends NotConnectedError {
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
  isNotReached(err) ? `${NOT_REACHED}. ${LOADS_BY_ITSELF}` : textOf(err)
);

/** Whether a screen says with this text that it fills itself once the connection is back. */
export const loadsByItself = (text: string): boolean => text.includes(LOADS_BY_ITSELF);
