/** The dates whose reminder is due. They stand on every page until they are acknowledged. */
import { useEffect, useState } from 'react';
import {
  acknowledgeReminder, loadReminders, noteRemindersShown, reminderText, type GoodVibesClient, type OccasionReminder,
} from '@goodvibes/client-runtime';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';
import { useReadingByItself, useReadings } from '../lib/use-readings.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { isRpcNotFound } from '../lib/rpc-helpers.ts';
import { quietly } from '../lib/step-up-rpc.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';

const NONE: readonly OccasionReminder[] = [];

export function DateReminders({ client, store, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly store: ClientStore;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const isEverythingHere = mayDoEverything(useRights());
  const changes = useClientStore(store, (s) => s.occasionChanges);
  const [reminders, setReminders] = useState(NONE);
  const [sending, setSending] = useState<OccasionReminder>();
  const { load } = useReadings(client);
  const { run } = useClientCalls(client, onNotify, () => {
    setReminders(NONE);
    setSending(undefined);
  });
  useReadingByItself(client, isConnected && isEverythingHere, changes, (why) => void load('reminders', async (from, isNewest) => {
    const due = await loadReminders(from).catch((err: unknown) => {
      if (isRpcNotFound(err)) return NONE;
      throw err;
    });
    if (!isNewest()) return false;
    setReminders(due);
    return true;
  }, why));

  useEffect(() => {
    if (!client || reminders.length === 0) return undefined;
    // A page that is open with nobody there doesn't count: then the devices are still told
    const isSeen = new AbortController();
    const tell = (): void => {
      isSeen.abort();
      // Should it not get there, a device is told once more
      noteRemindersShown({ call: quietly(client) }, reminders).catch(() => {});
    };
    for (const sign of ['pointermove', 'pointerdown', 'keydown']) window.addEventListener(sign, tell, { signal: isSeen.signal, capture: true, passive: true });
    return () => isSeen.abort();
  }, [client, reminders]);

  const acknowledge = async (reminder: OccasionReminder): Promise<void> => {
    setSending(reminder);
    await run((c) => acknowledgeReminder(c, reminder), () => setReminders((all) => all.filter((one) => one !== reminder)));
    setSending(undefined);
  };

  if (reminders.length === 0) return null;
  return (
    <div className="gv-card gv-reminders" role="status" aria-label="Dates that are coming up">
      {reminders.map((reminder) => (
        <div key={`${reminder.id} ${reminder.cadenceStage}`} className="gv-row-between">
          <span>{reminderText(reminder)}</span>
          <button
            type="button" className="gv-btn" aria-label={`Got it: ${reminder.title}`} disabled={sending === reminder}
            onClick={() => void acknowledge(reminder)}
          >
            Got It
          </button>
        </div>
      ))}
    </div>
  );
}
