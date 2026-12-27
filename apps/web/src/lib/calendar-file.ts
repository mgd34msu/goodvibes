/** The events of the calendar as a file. That goes on when the calendar is closed, which shows it again. */
import { useSyncExternalStore } from 'react';
import { CALENDAR_FILE, CalendarFiles, notInFileText, type CalendarFileNow, type GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from './rpc-helpers.ts';
import { saveFile } from './save-file.ts';
import { isStepUpCancelledError } from './step-up-rpc.ts';
import type { Notify } from './use-client-calls.ts';

const listeners = new Set<() => void>();
export const calendarFiles = new CalendarFiles<GoodVibesClient>(() => {
  for (const listener of listeners) listener();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCalendarFile(client: GoodVibesClient | null): CalendarFileNow<GoodVibesClient> | undefined {
  const read = (): CalendarFileNow<GoodVibesClient> | undefined => calendarFiles.of(client);
  return useSyncExternalStore(subscribe, read, read);
}

export const saveCalendarFile = (client: GoodVibesClient, onNotify: Notify): Promise<void> => calendarFiles.save(client, {
  onStopped: () => onNotify(CALENDAR_FILE.notSaved, 'info'),
  onFailed: (err) => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  },
  take: async (ics, notRead) => {
    let isSaved = true;
    const tell: Notify = (said, tone) => {
      isSaved &&= tone !== 'error';
      onNotify(said, tone);
    };
    const isWhole = notRead.length === 0;
    await saveFile(CALENDAR_FILE.name, new Blob([ics], { type: 'text/calendar' }), tell, isWhole ? 'Exported all events of the calendar' : undefined);
    if (isSaved && !isWhole) onNotify(notInFileText(notRead), 'error');
    return isSaved;
  },
});
