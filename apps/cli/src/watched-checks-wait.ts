/** Waits until the checks of a watched branch are over, as `goodvibes ci … --wait` does. */
import { askingPauseText, type AskingPause } from '@goodvibes/client-runtime/ci-check-text';
import { unrefTimer } from '@goodvibes/contracts';
import type { WatchedChecks } from './module-list-text.ts';

type Watch = WatchedChecks & { readonly projectId?: string | undefined; readonly updatedAt: number; readonly retiredAt?: number | undefined };
type Ask = <T>(method: string, params: Record<string, unknown>) => Promise<T>;

const BETWEEN_READS_MS = 1_000;

/** How it has ended, as an exit code. Undefined while it goes on. */
function codeOf({ lastStatus, retiredAt, endedBy }: Watch): number | undefined {
  if (retiredAt !== undefined) return endedBy === undefined ? 0 : endedBy === 'stopped' ? 130 : 1;
  switch (lastStatus) {
    case 'failing': case 'unfinished': return 1;
    case 'canceled': return 130;
    default: return undefined;
  }
}

/**
 * Looks at the checks once and then leaves that to the service, which looks about every minute and hears webhooks at
 * once. Everything has passed when a later look still says so: another workflow can begin, or another program report its
 * check, after the first ones are through. `code` is missing when the time is over. `tell` gets what keeps it from ending.
 */
export async function waitForWatchedChecks(ask: Ask, id: string, { timeoutMs, tell }: {
  readonly timeoutMs?: number | undefined;
  readonly tell: (line: string) => void;
}): Promise<{ readonly watch: Watch; readonly code?: number | undefined }> {
  const givenUpAt = timeoutMs ? performance.now() + timeoutMs : Infinity;
  const told = new Set<string>();
  const tellOnce = (line: string): void => {
    if (!told.has(line)) tell(line);
    told.add(line);
  };
  let { target: watch } = await ask<{ readonly target: Watch }>('ci.watch.check', { id });
  let passedAt: number | undefined;
  while (true) {
    const code = codeOf(watch);
    if (code !== undefined) return { watch, code };
    if (watch.lastStatus !== 'passing') passedAt = undefined;
    else if (passedAt === undefined) passedAt = watch.updatedAt;
    else if (watch.updatedAt > passedAt) return { watch, code: 0 };
    if (watch.lastStatus === 'waiting') tellOnce(`The checks of ${watch.owner}/${watch.repo} ${watch.ref} wait for your approval.`);
    const remainingMs = givenUpAt - performance.now();
    if (remainingMs <= 0) return { watch };
    await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, Math.min(BETWEEN_READS_MS, remainingMs))); });
    const { targets, pauses = [] } = await ask<{ readonly targets: readonly Watch[]; readonly pauses?: readonly AskingPause[] }>('ci.watch.list', { includeRetired: true });
    for (const pause of pauses) tellOnce(askingPauseText(pause));
    const now = targets.find((one) => one.id === id);
    if (!now) {
      tell('These checks are no longer watched.');
      return { watch, code: 130 };
    }
    watch = now;
    if (watch.lastError) tellOnce(`The last look failed: ${watch.lastError}`);
  }
}
