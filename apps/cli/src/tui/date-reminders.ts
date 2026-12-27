/** The dates whose reminder is due: they stand above the message until they are acknowledged in the screen for dates. */
import {
  isUnknownMethod, loadReminders, noteRemindersShown, reminderText, type GoodVibesClient, type OccasionReminder,
} from '@goodvibes/client-runtime';
import type { TroubleLine } from './compositor.ts';

/** What the screen for dates is called in the menu. */
export const DATES_ENTRY = 'Dates, Plans & Gifts';

const MAX_SHOWN = 2;

export class DateReminders {
  lines: readonly TroubleLine[] = [];
  private unseen: readonly OccasionReminder[] = [];
  private turn = 0;

  /** To be called at the start, whenever dates have changed, and when the service is back. */
  read(client: GoodVibesClient, renderNow: () => void): void {
    this.turn += 1;
    const { turn } = this;
    if (client.getState().rights !== undefined) return;
    void loadReminders(client).then((due) => {
      if (turn !== this.turn) return;
      this.show(due);
      renderNow();
    }).catch((err: unknown) => {
      if (turn === this.turn && isUnknownMethod(err)) this.show([]);
    });
  }

  /** The person did something while the lines were on the screen. A terminal nobody is at doesn't count, so the devices are still told. */
  seen(client: GoodVibesClient): void {
    if (this.unseen.length === 0) return;
    // Should it not get there, a device is told once more
    noteRemindersShown(client, this.unseen).catch(() => {});
    this.unseen = [];
  }

  /** For when the window goes to another machine. */
  clear(): void {
    this.turn += 1;
    this.show([]);
  }

  private show(due: readonly OccasionReminder[]): void {
    const more = due.length - MAX_SHOWN;
    this.unseen = due.slice(0, MAX_SHOWN);
    this.lines = due.length === 0 ? [] : [
      ...this.unseen.map((reminder) => ({ text: reminder.title, end: reminderText({ ...reminder, title: '' }) })),
      `${more > 0 ? `And ${more} more. ` : ''}Choose "Got it" in the menu under ${DATES_ENTRY}.`,
    ];
  }
}
