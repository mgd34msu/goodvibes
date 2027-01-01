/**
 * What a profile has of pages. A history can hold any number of them, so of each one only numbers are kept, and its address
 * and title are read from the database again when it is shown.
 */
import type { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { readHistoryUrl } from '@goodvibes/redaction';
import { readBookmarks, type Bookmark } from './bookmarks.ts';
import { readBrowserDatabase } from './database.ts';
import type { BrowserFamily, BrowserProfile } from './profiles.ts';
import { reasonOf } from './read-error-text.ts';
import { fromCocoa, fromMicros, fromWebkit } from './browser-timestamps.ts';

export interface BrowserEntry {
  readonly url: string;
  readonly domain: string;
  readonly title: string;
  readonly visitCount: number;
  /** For a bookmark, when it was added; 0 when nobody knows. */
  readonly lastVisitAt: number;
  /** How the browser got there the last time. */
  readonly transition?: string | undefined;
  readonly source: 'history' | 'bookmark';
  readonly browser: string;
}

/** Something that couldn't be read, and why, for after a colon. */
export interface NotRead {
  readonly path: string;
  readonly reason: string;
}

export interface PageFilter {
  readonly sinceMs?: number | undefined;
  /** With the ones below it. */
  readonly domain?: string | undefined;
  readonly includeBookmarks?: boolean | undefined;
  /** Also what Firefox leaves out of its own lists: parts of pages, and addresses that only led on to another one. */
  readonly includeHidden?: boolean | undefined;
}

export interface DomainPages {
  readonly domain: string;
  /** How many of its pages were found. */
  readonly pages: number;
  /** The most visited ones. */
  readonly top: readonly BrowserEntry[];
}

const TRANSITIONS: readonly string[] = [
  'link', 'typed', 'auto_bookmark', 'auto_subframe', 'manual_subframe', 'generated', 'auto_toplevel', 'form_submit', 'reload', 'keyword',
  'keyword_generated',
];

/** The lowest byte says what it was, the others what else there is to know. */
export const transitionName = (transition: number): string => TRANSITIONS[transition & 0xff] ?? 'other';

interface Row {
  readonly id: number;
  readonly url: string | null;
  readonly at: number | null;
  readonly visits: number | null;
}

interface Detail {
  readonly url: string;
  readonly title: string | null;
  readonly transition?: number | null | undefined;
}

interface Source {
  readonly kind: BrowserEntry['source'];
  readonly rows: Iterable<Row>;
  /** The time of a row in milliseconds. */
  readonly time: (at: number) => number;
  readonly detail: (id: number) => Detail | null;
}

const has = (db: Database, table: string, column = '%'): boolean =>
  db.query<{ name: string }, [string, string]>('SELECT name FROM pragma_table_info(?) WHERE name LIKE ? LIMIT 1').get(table, column) !== null;

function sourceIn(db: Database, kind: Source['kind'], time: Source['time'], sql: { readonly rows: string; readonly detail: string }, like: string): Source {
  // Most of a large history belongs to other domains, which SQLite sorts out faster.
  return {
    kind,
    rows: db.query<Row, [string]>(sql.rows).iterate(like),
    time,
    detail: (id) => db.query<Detail, [number]>(sql.detail).get(id),
  };
}

function sourcesIn(db: Database, family: BrowserFamily, like: string, { includeBookmarks = true, includeHidden = false }: PageFilter): Source[] {
  if (family === 'chromium') {
    const transition = has(db, 'visits') ? ', (SELECT transition FROM visits WHERE url = u.rowid ORDER BY visit_time DESC LIMIT 1) AS transition' : '';
    return [sourceIn(db, 'history', fromWebkit, {
      rows: "SELECT rowid AS id, url, last_visit_time AS at, visit_count AS visits FROM urls WHERE url LIKE ? ESCAPE '\\'",
      detail: `SELECT url, title${transition} FROM urls u WHERE rowid = ?`,
    }, like)];
  }
  if (family === 'firefox') {
    const shown = !includeHidden && has(db, 'moz_places', 'hidden') ? 'AND hidden = 0' : '';
    return [
      sourceIn(db, 'history', fromMicros, {
        rows: `SELECT rowid AS id, url, last_visit_date AS at, visit_count AS visits FROM moz_places WHERE url LIKE ? ESCAPE '\\' AND last_visit_date IS NOT NULL ${shown}`,
        detail: 'SELECT url, title FROM moz_places WHERE rowid = ?',
      }, like),
      ...(includeBookmarks && has(db, 'moz_bookmarks') ? [sourceIn(db, 'bookmark', fromMicros, {
        rows: "SELECT b.rowid AS id, p.url AS url, b.dateAdded AS at, 1 AS visits FROM moz_bookmarks b JOIN moz_places p ON p.id = b.fk WHERE p.url LIKE ? ESCAPE '\\' AND b.type = 1",
        detail: 'SELECT p.url AS url, COALESCE(b.title, p.title) AS title FROM moz_bookmarks b JOIN moz_places p ON p.id = b.fk WHERE b.rowid = ?',
      }, like)] : []),
    ];
  }
  return [sourceIn(db, 'history', fromCocoa, {
    rows: "SELECT i.id AS id, i.url AS url, MAX(v.visit_time) AS at, i.visit_count AS visits FROM history_items i LEFT JOIN history_visits v ON v.history_item = i.id WHERE i.url LIKE ? ESCAPE '\\' GROUP BY i.id",
    detail: "SELECT url, (SELECT title FROM history_visits WHERE history_item = i.id AND title <> '' ORDER BY visit_time DESC LIMIT 1) AS title FROM history_items i WHERE id = ?",
  }, like)];
}

function sourceOf(bookmarks: readonly Bookmark[]): Source {
  // Counted down, because of two with the same time the one with the higher number comes first.
  const rows = bookmarks.map(({ url, at }, i): Row => ({ id: -i, url, at, visits: 1 }));
  return { kind: 'bookmark', rows, time: (at) => at, detail: (id) => bookmarks[-id] ?? null };
}

/** An address as a browser keeps it. The domain is known without reading all of it, which takes ten times as long. */
const KEPT_FORM = /^https?:\/\/([a-z0-9.-]+)(?::\d+)?\//;

function pageAt(url: string): { readonly url: string; readonly domain: string } | null {
  const domain = KEPT_FORM.exec(url)?.[1];
  return domain === undefined ? readHistoryUrl(url) : { url, domain };
}

/** The name of a domain as browsers write it. Whoever asks may give the address of a page instead. */
function domainName(domain: string): string {
  const asked = domain.trim();
  return URL.parse(/^https?:\/\//i.test(asked) ? asked : `http://${asked}`)?.hostname ?? asked.toLowerCase();
}

export class FoundPages {
  private readonly from: number[] = [];
  private readonly ids: number[] = [];
  private readonly times: number[] = [];
  private readonly visits: number[] = [];
  private readonly domains: number[] = [];
  private readonly names: string[] = [];
  /** The bookmark of a page that is in the history too. */
  private readonly bookmarkOf = new Map<number, number>();
  /** Bookmarks of a page of which there is a later one. */
  private readonly earlier = new Set<number>();
  private readonly order: Uint32Array;

  constructor(private readonly sources: readonly Source[], private readonly browser: string, { sinceMs = 0, domain }: PageFilter) {
    const name = domain === undefined ? undefined : domainName(domain);
    const numbers = new Map<string, number>();
    const bookmarks = new Map<string, number>();
    // The bookmarks first, so that a page of the history finds its own.
    const inTurn = [...sources.keys()].sort((a, b) => Number(sources[b]!.kind === 'bookmark') - Number(sources[a]!.kind === 'bookmark'));
    for (const from of inTurn) {
      const { kind, rows, time } = sources[from]!;
      for (const { id, url, at, visits } of rows) {
        const when = time(at ?? 0);
        if (when < sinceMs) continue;
        const page = typeof url === 'string' ? pageAt(url) : null;
        if (!page || (name !== undefined && page.domain !== name && !page.domain.endsWith(`.${name}`))) continue;
        let number = numbers.get(page.domain);
        if (number === undefined) {
          number = this.names.push(page.domain) - 1;
          numbers.set(page.domain, number);
        }
        const index = this.ids.push(id) - 1;
        this.from.push(from);
        this.times.push(when);
        this.visits.push(Math.max(1, Number(visits) || 1));
        this.domains.push(number);
        if (bookmarks.size === 0 && kind === 'history') continue;
        const bookmark = bookmarks.get(page.url);
        if (kind === 'history') {
          if (bookmark !== undefined) this.bookmarkOf.set(index, bookmark);
        } else if (bookmark !== undefined && this.times[bookmark]! > when) {
          this.earlier.add(index);
        } else {
          bookmarks.set(page.url, index);
          if (bookmark !== undefined) this.earlier.add(bookmark);
        }
      }
    }
    const { times, ids, from } = this;
    this.order = Uint32Array.from(ids.keys()).sort((a, b) => times[b]! - times[a]! || from[a]! - from[b]! || ids[b]! - ids[a]!);
  }

  get total(): number {
    return this.ids.length;
  }

  private entry(index: number): BrowserEntry {
    const { kind, detail } = this.sources[this.from[index]!]!;
    const { url = '', title, transition } = detail(this.ids[index]!) ?? {};
    const domain = this.names[this.domains[index]!]!;
    return {
      url: pageAt(url)?.url ?? url,
      domain,
      title: (typeof title === 'string' ? title.trim() : '') || domain,
      visitCount: this.visits[index]!,
      lastVisitAt: this.times[index]!,
      ...(transition === undefined || transition === null ? {} : { transition: transitionName(transition) }),
      source: kind,
      browser: this.browser,
    };
  }

  /** The newest first. */
  part(offset: number, limit: number): BrowserEntry[] {
    return Array.from(this.order.subarray(offset, offset + limit), (index) => this.entry(index));
  }

  /** A page that is both in the history and a bookmark counts once. `newest`: only so many pages. */
  byDomain(most: number, newest = Infinity): DomainPages[] {
    const isKnown = new Set([...this.bookmarkOf.values(), ...this.earlier]);
    const pages = new Map<number, number[]>();
    let taken = 0;
    for (const index of this.order) {
      if (isKnown.has(index)) continue;
      if (taken >= newest) break;
      taken += 1;
      const domain = this.domains[index]!;
      const known = pages.get(domain);
      if (known) known.push(index);
      else pages.set(domain, [index]);
    }
    return Array.from(pages, ([domain, indexes]) => ({
      domain: this.names[domain]!,
      pages: indexes.length,
      top: indexes.sort((a, b) => this.visits[b]! - this.visits[a]!).slice(0, most).map((index) => {
        const page = this.entry(index);
        const bookmark = this.bookmarkOf.get(index);
        if (bookmark === undefined) return page;
        const { title, lastVisitAt } = this.entry(bookmark);
        return { ...page, title: page.title.length >= title.length ? page.title : title, lastVisitAt: Math.max(page.lastVisitAt, lastVisitAt) };
      }),
    }));
  }
}

/** What `use` makes of the pages of a profile, and what of it couldn't be read. `ownFolder`: see `readBrowserDatabase`. */
export function withPages<T>(
  profile: BrowserProfile, filter: PageFilter, ownFolder: string | undefined, use: (pages: FoundPages) => T,
): { readonly result: T; readonly notRead: readonly NotRead[] } {
  const { historyDbPath: history, bookmarksPath: bookmarks, family, browser } = profile;
  const like = filter.domain === undefined ? '%' : `%${domainName(filter.domain).replace(/[\\%_]/g, '\\$&')}%`;
  const notRead: NotRead[] = [];
  const inFile: Source[] = [];
  if (bookmarks !== undefined && (filter.includeBookmarks ?? true)) {
    try {
      inFile.push(sourceOf(readBookmarks(bookmarks, family)));
    } catch (err) {
      notRead.push({ path: bookmarks, reason: reasonOf(err) });
    }
  }
  if (history !== undefined) {
    try {
      const result = readBrowserDatabase(history, ownFolder ?? tmpdir(), (db) =>
        use(new FoundPages([...sourcesIn(db, family, like, filter), ...inFile], browser, filter)));
      return { result, notRead };
    } catch (err) {
      notRead.unshift({ path: history, reason: reasonOf(err) });
    }
  }
  return { result: use(new FoundPages(inFile, browser, filter)), notRead };
}
