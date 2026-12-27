import { DECISIONS_KEPT_DAYS } from '@goodvibes/contracts/decision-model';
import { forgetDecisions, type SqliteDecisionLog } from '@goodvibes/judgment';
import { unrefTimer } from '@goodvibes/sandbox';
import { logProblem } from './log-problem.ts';

const DAY_MS = 24 * 60 * 60_000;
/** A start has enough to read by itself. */
const FIRST_AFTER_MS = 60_000;
const EVERY_MS = 60 * 60_000;

interface OldDecisions {
  readonly log: SqliteDecisionLog;
  /** Where the log is stored. */
  readonly path: string;
  readonly dataDir: string;
  readonly stop: AbortSignal;
}

/** Deletes what was decided more than 30 days ago, in the background: shortly after the start, and then every hour. */
export function forgetOldDecisions({ log, path, dataDir, stop }: OldDecisions): void {
  let done = '';
  let isAtWork = false;

  const forget = async (): Promise<void> => {
    if (isAtWork) return;
    isAtWork = true;
    try {
      const before = new Date(Date.now() - DECISIONS_KEPT_DAYS * DAY_MS).toISOString();
      // The first one also gives back the space that an earlier one had no time for.
      if (done && log.queryIds({ since: done, until: before, limit: 1 }).length === 0) return;
      if (await forgetDecisions({ path, before, from: done }, stop)) done = before;
    } catch (err) {
      logProblem('Old decisions of the decision model could not be deleted', err, dataDir);
    } finally {
      isAtWork = false;
    }
  };

  const timers = [setTimeout(forget, FIRST_AFTER_MS), setInterval(forget, EVERY_MS)];
  for (const timer of timers) unrefTimer(timer);
  stop.addEventListener('abort', () => { for (const timer of timers) clearTimeout(timer); }, { once: true });
}
