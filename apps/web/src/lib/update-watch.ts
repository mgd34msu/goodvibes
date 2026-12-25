/**
 * Following an update of GoodVibes the user has begun on this page to its end. The page is loaded again when the
 * service restarts, and the settings can be closed in the meantime.
 */
import { followUpdate, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { UpdateOverview } from '@goodvibes/contracts';
import { useEffect } from 'react';
import { safeGetSessionStorage, safeRemoveSessionStorage, safeSetSessionStorage } from './safe-browser.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

export type Notify = (msg: string, tone?: 'info' | 'success' | 'error') => void;

const BEGUN_KEY = 'gv_update_begun';
/** The address of the host whose update was begun here and whose end was not told yet. */
let begunAt: string | null = safeGetSessionStorage(BEGUN_KEY);
/** Clients of hosts the page shows no more. */
const left = new WeakSet<GoodVibesClient>();

function addressOf(host: GoodVibesClient): string {
  return host.getActiveRoute()?.url ?? '';
}

/** For calls nobody pressed a button for: they never ask to confirm a sign-in. */
export function quietly(host: GoodVibesClient): ProgramRpcCall {
  const raw = unwrapStepUpRawClient(host);
  return (method, params, options) => raw.call(method, params, options);
}

/** Shows each state of an update and tells its end once, also when `onOverview` has nobody to show it to any more. */
export async function followBegunUpdate(
  host: GoodVibesClient,
  begun: UpdateOverview,
  onOverview: (overview: UpdateOverview) => void,
  notify: Notify | undefined,
): Promise<void> {
  begunAt = addressOf(host);
  safeSetSessionStorage(BEGUN_KEY, begunAt);
  await followToEnd(host, begun, onOverview, notify);
}

async function followToEnd(
  host: GoodVibesClient,
  begun: UpdateOverview,
  onOverview: (overview: UpdateOverview) => void,
  notify: Notify | undefined,
): Promise<void> {
  const ended = await followUpdate(quietly(host), begun, onOverview, () => left.has(unwrapStepUpRawClient(host)) || begunAt === null);
  if (!ended || begunAt !== addressOf(host)) return;
  begunAt = null;
  safeRemoveSessionStorage(BEGUN_KEY);
  if (ended.job) notify?.(ended.job.message, ended.job.status === 'failed' ? 'error' : 'success');
}

/** Goes on following an update that was begun before the page was loaded again. */
export function useBegunUpdate(host: GoodVibesClient | null, notify: Notify): void {
  useEffect(() => {
    if (!host) return undefined;
    const raw = unwrapStepUpRawClient(host);
    left.delete(raw);
    if (begunAt !== null) {
      const unknown: UpdateOverview = { installed: '', isNewer: false, job: { status: 'running', message: '' } };
      void followToEnd(host, unknown, () => {}, notify).catch(() => {});
    }
    return () => { left.add(raw); };
  }, [host]);
}
