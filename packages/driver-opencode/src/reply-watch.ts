/** A reply has no time limit. While it runs, OpenCode is asked now and then whether it still works on it. */
import { unrefTimer } from '@goodvibes/contracts';

const ASK_EVERY_MS = 30_000;
/** Under load even a server that is well can take long. */
const ANSWER_LIMIT_MS = 60_000;
/** That many questions in a row without any answer mean that OpenCode hangs. */
const UNANSWERED_LIMIT = 5;
/** How long OpenCode can be out of reach before nothing more is expected of it. */
export const SILENCE_LIMIT_MS = UNANSWERED_LIMIT * ASK_EVERY_MS;
/** OpenCode can be between two steps, or its last word can still be on the way. */
const IDLE_ANSWERS = 2;

export interface WatchedReply {
  /** Rejects when OpenCode does not answer; undefined when it answers something else. */
  readonly isAtWork: (signal: AbortSignal) => Promise<boolean | undefined>;
  /** Whether OpenCode is known to have begun. Before that, being idle says nothing. */
  readonly hasBegun: () => boolean;
  /** OpenCode is done with the reply, and word of that never came. Said again as long as the watch goes on. */
  readonly onDone: () => void;
  readonly onSilent: (error: Error) => void;
}

/** Returns what ends the watch. */
export function watchReply(reply: WatchedReply): () => void {
  const over = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unanswered = 0;
  let idle = 0;
  let hasBegun = false;
  const ask = async (): Promise<void> => {
    let isAtWork: boolean | undefined;
    try {
      isAtWork = await reply.isAtWork(AbortSignal.any([over.signal, AbortSignal.timeout(ANSWER_LIMIT_MS)]));
      unanswered = 0;
    } catch {
      unanswered += 1;
    }
    if (over.signal.aborted) return;
    hasBegun ||= isAtWork === true || reply.hasBegun();
    idle = isAtWork === false && hasBegun ? idle + 1 : 0;
    if (unanswered >= UNANSWERED_LIMIT) {
      reply.onSilent(new Error('OpenCode no longer answers, so its reply was stopped.'));
      return;
    }
    if (idle >= IDLE_ANSWERS) {
      idle = 0;
      reply.onDone();
    }
    if (!over.signal.aborted) askLater();
  };
  const askLater = (): void => {
    timer = setTimeout(() => { void ask(); }, ASK_EVERY_MS);
    unrefTimer(timer);
  };
  askLater();
  return () => {
    clearTimeout(timer);
    over.abort();
  };
}
