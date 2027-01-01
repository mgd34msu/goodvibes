/**
 * The mails that are still only on their server. A list of mails goes on with them where the stored ones end, and a
 * search looks for its words there too. Each list and each search has a walk of its own through every mailbox.
 */
import type { Database } from 'bun:sqlite';
import { searchedWords } from '@goodvibes/kernel';
import { runSingleFlight, type SingleFlightEntry } from './accounts.ts';
import type { EmailFolder } from './headers-and-attachments.ts';
import { GAP, readWalk, saveWalk, type Reached, type Walk, type WalkWish } from './mailbox-backfill.ts';

/** What a list of mails lacks: older ones, or a mailbox that could not be asked for them. */
export interface OnServer {
  /** Mails from before this time, in milliseconds, can be missing in the list. */
  readonly before: number;
  /** The mailbox that could not be asked, and why. Without them the next mails can be fetched. */
  readonly mailbox?: string | undefined;
  readonly error?: string | undefined;
}

export interface MailboxOnServer {
  /** The name its walks are kept under. */
  readonly key: string;
  /** As people read it. */
  readonly name: string;
  /** Only the inbox is fetched from it; Gmail gives every folder. */
  readonly isInboxOnly: boolean;
}

export interface ListedMails {
  readonly folder?: EmailFolder | undefined;
  readonly query?: string | undefined;
}

export interface OlderMailsPort {
  readonly db: Database;
  readonly mailboxes: () => readonly MailboxOnServer[];
  /** When the newest mail came in of those a mailbox brought first. */
  readonly firstFetched: (key: string) => number | undefined;
  /** Fetches the next mails and stores them. Undefined when the mailbox is not connected any more. */
  readonly step: (key: string, wish: WalkWish, signal: AbortSignal) => Promise<(Reached & { readonly kept: number }) | undefined>;
}

/** The walk through all folders of a mailbox. */
const ALL = 'all';
/** So many searches are remembered with how far they got. */
const MAX_SEARCHES = 100;

/** One list or search in one mailbox. */
interface View {
  readonly id: string;
  readonly mailbox: MailboxOnServer;
  readonly wish: WalkWish;
  /** The name its place is stored under; a search is only remembered. */
  readonly stored?: string | undefined;
}

export class OlderMails {
  private readonly searches = new Map<string, Walk>();
  private readonly problems = new Map<string, string>();
  private readonly steps = new Map<string, SingleFlightEntry<number>>();

  constructor(private readonly port: OlderMailsPort) {}

  /** What a list lacks now. Asks no server. */
  missingIn(list: ListedMails): readonly OnServer[] {
    const missing: OnServer[] = [];
    let before: number | undefined;
    for (const { id, mailbox, wish } of this.viewsOf(list)) {
      const at = wish.place?.at ?? Date.now();
      const error = this.problems.get(id);
      if (error !== undefined) missing.push({ before: at, mailbox: mailbox.name, error });
      else before = Math.max(before ?? 0, at);
    }
    return before === undefined ? missing : [{ before }, ...missing];
  }

  /**
   * Fetches the next mails of a list, from the mailbox that has the newest of them, or from several that are at the same
   * place. A mailbox that could not be asked is left out until `retry` is set. Returns how many mails came.
   */
  async fetchNext(list: ListedMails, options: { readonly retry?: boolean | undefined; readonly signal?: AbortSignal | undefined } = {}): Promise<number> {
    const views = this.viewsOf(list).filter(({ id }) => {
      if (options.retry) this.problems.delete(id);
      return !this.problems.has(id);
    });
    const placeOf = ({ wish }: View): number => wish.place?.at ?? Infinity;
    const newest = Math.max(...views.map(placeOf));
    const came = await Promise.all(views.filter((view) => placeOf(view) === newest).map((view) => (
      runSingleFlight(this.steps, view.id, (signal) => this.step(view, signal), options.signal)
    )));
    return came.reduce((sum, n) => sum + n, 0);
  }

  /** A mailbox answers again. Returns whether a list was waiting for that. */
  answersAgain(key: string): boolean {
    const waiting = [...this.problems.keys()].filter((id) => id.startsWith(`${key}\n`));
    for (const id of waiting) this.problems.delete(id);
    return waiting.length > 0;
  }

  private viewsOf({ folder, query }: ListedMails): readonly View[] {
    const words = searchedWords(query ?? '').map((word) => word.toLowerCase());
    return this.port.mailboxes().flatMap((mailbox): readonly View[] => {
      if (mailbox.isInboxOnly && folder !== undefined && folder !== 'inbox') return [];
      const list = mailbox.isInboxOnly ? 'inbox' : folder ?? ALL;
      const id = [mailbox.key, list, ...words].join('\n');
      // A search begins where the list ends: what is above is stored, and was looked through already.
      const walk = (words.length > 0 ? this.searches.get(id) : undefined) ?? this.walkOf(mailbox.key, list);
      if (walk.isDone) return [];
      return [{
        id, mailbox, wish: { ...walk, folder: mailbox.isInboxOnly ? undefined : folder, words },
        ...(words.length === 0 ? { stored: list } : {}),
      }];
    });
  }

  /** How far down a list goes in a mailbox. */
  private walkOf(key: string, list: string): Walk {
    const walks = [list, ALL].flatMap((name) => readWalk(this.port.db, key, name) ?? []);
    const deepest = walks.find((walk) => walk.isDone) ?? walks.sort((a, b) => (a.place?.at ?? Infinity) - (b.place?.at ?? Infinity))[0];
    if (deepest) return deepest;
    // So far down the mails came with the syncs of the mailbox, or are coming
    const gap = readWalk(this.port.db, key, GAP);
    const at = (gap?.isDone === false ? gap.until : gap?.place?.at) ?? this.port.firstFetched(key);
    return { ...(at !== undefined ? { place: { at } } : {}), isDone: false };
  }

  private async step({ id, mailbox, wish, stored }: View, signal: AbortSignal): Promise<number> {
    try {
      const reached = await this.port.step(mailbox.key, wish, signal);
      if (!reached) return 0;
      const { place, isDone, kept } = reached;
      if (!isDone && kept === 0 && Bun.deepEquals(place, wish.place)) throw new Error('the mail server sends the same mails again');
      if (stored !== undefined) {
        saveWalk(this.port.db, mailbox.key, stored, { place, isDone });
      } else {
        this.searches.delete(id);
        this.searches.set(id, { place, isDone });
        if (this.searches.size > MAX_SEARCHES) this.searches.delete(this.searches.keys().next().value!);
      }
      return kept;
    } catch (err) {
      signal.throwIfAborted();
      this.problems.set(id, err instanceof Error ? err.message : String(err));
      return 0;
    }
  }
}
