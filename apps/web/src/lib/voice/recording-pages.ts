/** Which page of this browser records: one that was closed or has crashed can't tell the service that its recording has ended. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { KeptRecording } from '@goodvibes/contracts/recordings';

const NAME = 'gv_recording:';

/** Until the page has done all it does with it. The browser lets go of it before that when the page is gone. */
export function holdRecording(id: string, untilDone: Promise<void>): void {
  const name = `${NAME}${id}`;
  void navigator.locks?.request(name, () => {
    localStorage.setItem(name, '1');
    return untilDone;
  }).catch(() => {});
}

const awaited = new Set<string>();

/** Tells the service of each recording of this browser as soon as its page is gone, so that it writes it down at once. */
export function endAbandonedRecordings(client: GoodVibesClient): void {
  if (!navigator.locks) return;
  for (const name of Object.keys(localStorage)) {
    if (!name.startsWith(NAME) || awaited.has(name)) continue;
    awaited.add(name);
    void navigator.locks.request(name, async () => {
      // Another page may have been faster
      if (localStorage.getItem(name) === null) return;
      const id = name.slice(NAME.length);
      const { recordings } = await client.call<{ readonly recordings: readonly KeptRecording[] }>('voice.recordings.list', {});
      if (recordings.some((one) => one.id === id && one.state === 'recording')) await client.call('voice.recordings.stop', { recordingId: id });
      localStorage.removeItem(name);
    }).catch(() => {}).finally(() => awaited.delete(name));
  }
}
