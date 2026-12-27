/**
 * Following an update of GoodVibes the user has begun on this page to its end. The page is loaded again when the
 * service restarts, and the settings can be closed in the meantime.
 */
import { followUpdate, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { UpdateOverview } from '@goodvibes/contracts';
import { useEffect } from 'react';
import { appOnDisk, restartDesktopApp } from './desktop-app.ts';
import { checkForPwaUpdate } from './pwa.ts';
import { errMsg } from './rpc-helpers.ts';
import {
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveLocalStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';
import { quietly, unwrapStepUpRawClient } from './step-up-rpc.ts';

export type Notify = (msg: string, tone?: 'info' | 'success' | 'error') => void;

const BEGUN_KEY = 'gv_update_begun';
/** What the desktop app tells when it has started again after an update. */
const ENDED_KEY = 'gv_update_ended';
/** The address of the host whose update was begun here and whose end was not told yet. */
let begunAt: string | null = safeGetSessionStorage(BEGUN_KEY);
/** Clients of hosts the page shows no more. */
const left = new WeakSet<GoodVibesClient>();

interface Host {
  readonly getActiveRoute?: GoodVibesClient['getActiveRoute'] | undefined;
}

function addressOf(host: Host): string {
  return host.getActiveRoute?.()?.url ?? '';
}

/** Whether an update of this host was begun here and has not ended yet, as far as the page knows. */
export function isUpdating(host: Host | null | undefined): boolean {
  return begunAt !== null && (!host || ['', begunAt].includes(addressOf(host)));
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
  await tellEnd(ended, notify);
}

/** Tells how an update has ended that the user has begun here. When the desktop app was updated by it, the new one starts and tells it. */
export async function tellEnd({ job, desktopApp }: UpdateOverview, notify: Notify | undefined): Promise<void> {
  if (!job) return;
  if (job.status === 'done' && desktopApp !== undefined) {
    const app = await appOnDisk().catch(() => null);
    if (app?.isAnother && app.place === desktopApp) {
      // The button that starts it again, for when that can't be done now.
      void checkForPwaUpdate().catch(() => {});
      try {
        safeSetLocalStorage(ENDED_KEY, job.message);
        return await restartDesktopApp((why) => notify?.(why, 'info'));
      } catch (err) {
        safeRemoveLocalStorage(ENDED_KEY);
        notify?.(errMsg(err), 'error');
      }
    }
  }
  notify?.(job.message, job.status === 'failed' ? 'error' : 'success');
}

/** Goes on following an update that was begun before the page was loaded again. */
export function useBegunUpdate(host: GoodVibesClient | null, notify: Notify): void {
  useEffect(() => {
    const ended = safeGetLocalStorage(ENDED_KEY);
    if (ended === null) return;
    safeRemoveLocalStorage(ENDED_KEY);
    notify(ended, 'success');
  }, []);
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
