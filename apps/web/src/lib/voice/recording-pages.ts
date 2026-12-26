/** Which page of this browser records: one that has crashed or was killed can't say itself that its recording has ended. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { KeptRecording } from '@goodvibes/contracts/recordings';

const NAME = 'gv_recording:';

/** The browser lets go of it when the page is gone. */
export function holdRecording(id: string, untilItEnds: Promise<void>): void {
  if (!navigator.locks) return;
  const name = `${NAME}${id}`;
  localStorage.setItem(name, '1');
  void navigator.locks.request(name, () => untilItEnds).then(() => localStorage.removeItem(name), () => {});
}

/** Tells the service of the recordings whose page is gone, so that it writes them down at once. */
export async function endAbandonedRecordings(client: GoodVibesClient, recordings: readonly KeptRecording[]): Promise<void> {
  const names = Object.keys(localStorage).filter((name) => name.startsWith(NAME));
  if (names.length === 0 || !navigator.locks) return;
  const { held = [] } = await navigator.locks.query();
  for (const name of names) {
    if (held.some((lock) => lock.name === name)) continue;
    localStorage.removeItem(name);
    const id = name.slice(NAME.length);
    if (recordings.some((one) => one.id === id && one.state === 'recording')) await client.call('voice.recordings.stop', { recordingId: id });
  }
}
