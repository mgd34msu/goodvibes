/**
 * All events of the calendar as a file. The connected calendars are read whole for it, which goes on when the calendar is
 * closed: it shows that again. With what both apps say about it.
 */
import type { CalendarNotRead } from './calendar.ts';
import type { Caller } from './chunked-file-transfer.ts';
import { whyNotDone } from './connection-errors.ts';

export const CALENDAR_FILE = {
  name: 'goodvibes-calendar.ics',
  isRead: 'Reading all events of your calendars…',
  stop: 'Stop saving the calendar file',
  notSaved: 'The calendar file was not saved.',
} as const;

const ALL_TIME = { fromIso: '0001-01-01T00:00:00Z', toIso: '9999-12-31T23:59:59Z' } as const;

/** What a saved file lacks. */
export function notInFileText(notRead: readonly CalendarNotRead[]): string {
  const calendars = notRead.map(({ calendar, problem }) => whyNotDone(`${calendar} could not be read`, problem).replace(/[^.!?]$/, '$&.'));
  return ['The saved calendar file is not complete.', ...calendars].join(' ');
}

export interface CalendarFileNow<Client extends Caller = Caller> {
  readonly client: Client;
  /** It takes longer than a moment. */
  readonly isReading: boolean;
  /** Not there any more once it is saved. */
  readonly stop?: (() => void) | undefined;
  /** The calendars that the saved file may not have all events of. */
  readonly notRead: readonly CalendarNotRead[];
}

export class CalendarFiles<Client extends Caller = Caller> {
  private files: ReadonlyArray<CalendarFileNow<Client>> = [];

  /** `onChange` shows what has changed. */
  constructor(private readonly onChange: () => void) {}

  /** The same object until something changes. */
  of(client: Client | null): CalendarFileNow<Client> | undefined {
    return this.files.find((file) => file.client === client);
  }

  private set(client: Client, file?: CalendarFileNow<Client>): void {
    this.files = [...this.files.filter((other) => other.client !== client), ...(file ? [file] : [])];
    this.onChange();
  }

  /** Once at a time. `take` keeps the file, and says whether it could. */
  async save(client: Client, { take, onStopped, onFailed }: {
    readonly take: (ics: string, notRead: readonly CalendarNotRead[]) => Promise<boolean>;
    readonly onStopped: () => void;
    readonly onFailed: (err: unknown) => void;
  }): Promise<void> {
    if (this.of(client)?.stop) return;
    const stopper = new AbortController();
    const file: CalendarFileNow<Client> = { client, isReading: false, stop: () => stopper.abort(), notRead: [] };
    let missing: readonly CalendarNotRead[] = [];
    this.set(client, file);
    try {
      const { ics, notRead = [] } = await client.call<{ readonly ics: string; readonly notRead?: readonly CalendarNotRead[] }>('calendar.exportIcs', ALL_TIME, {
        signal: stopper.signal, isShown: true, isRepeatable: true, onRunning: () => this.set(client, { ...file, isReading: true }),
      });
      if (await take(ics, notRead)) missing = notRead;
    } catch (err) {
      if (stopper.signal.aborted) onStopped();
      else onFailed(err);
    } finally {
      this.set(client, missing.length > 0 ? { client, isReading: false, notRead: missing } : undefined);
    }
  }

  /** The calendar is closed, where it stood what the saved file lacks. */
  seen(client: Client | null): void {
    const file = this.of(client);
    if (file && !file.stop) this.set(file.client);
  }
}
