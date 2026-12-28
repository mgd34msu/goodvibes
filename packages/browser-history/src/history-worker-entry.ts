/** The thread that reads the histories: a large one takes seconds, and the conversations go on meanwhile. */
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isLeftBehind } from '@goodvibes/sandbox';
import { withPages, type BrowserEntry, type DomainPages, type NotRead, type PageFilter } from './pages.ts';
import type { BrowserProfile } from './profiles.ts';

export interface HistoryPart {
  /** The newest first. */
  readonly items: readonly BrowserEntry[];
  /** How many there are in all. */
  readonly total: number;
  readonly notRead: readonly NotRead[];
}

export interface PackedDomains {
  /** The domains as JSON, some in each. */
  readonly packed: readonly Uint8Array<ArrayBuffer>[];
  readonly notRead: readonly NotRead[];
}

interface Question {
  readonly filter: PageFilter;
  readonly ownFolder: string | undefined;
}

export interface PartQuestion extends Question {
  readonly asks: 'part';
  readonly profile: BrowserProfile;
  readonly offset: number;
  readonly limit: number;
}

export interface DomainsQuestion extends Question {
  readonly asks: 'domains';
  readonly profiles: readonly BrowserProfile[];
  /** Only so many pages of each profile. */
  readonly newest: number | undefined;
  /** How many pages of a domain are named. */
  readonly most: number;
}

export type HistoryAnswer = { readonly answer: HistoryPart | PackedDomains } | { readonly problem: string };

/** The other thread unpacks so many domains at a time, which takes it a few milliseconds. */
const DOMAINS_IN_ONE = 250;

function domainsIn({ profiles, filter, newest, most, ownFolder }: DomainsQuestion): PackedDomains {
  const found = new Map<string, DomainPages>();
  const notRead: NotRead[] = [];
  for (const profile of profiles) {
    const read = withPages(profile, filter, ownFolder, (pages) => pages.byDomain(most, newest));
    notRead.push(...read.notRead);
    for (const one of read.result) {
      const known = found.get(one.domain);
      found.set(one.domain, known ? {
        domain: one.domain,
        pages: known.pages + one.pages,
        top: [...known.top, ...one.top].sort((a, b) => b.visitCount - a.visitCount || b.lastVisitAt - a.lastVisitAt).slice(0, most),
      } : one);
    }
  }
  const domains = [...found.values()];
  const packed: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < domains.length; i += DOMAINS_IN_ONE) packed.push(new TextEncoder().encode(JSON.stringify(domains.slice(i, i + DOMAINS_IN_ONE))));
  return { packed, notRead };
}

function partOf({ profile, filter, ownFolder, offset, limit }: PartQuestion): HistoryPart {
  const { result, notRead } = withPages(profile, filter, ownFolder, (pages) => ({ items: pages.part(offset, limit), total: pages.total }));
  return { ...result, notRead };
}

const looked = new Set<string>();

/** Deletes the copies of a service that was ended while it read one. */
function clear(ownFolder: string): void {
  if (looked.has(ownFolder)) return;
  looked.add(ownFolder);
  let names: readonly string[] = [];
  try {
    names = readdirSync(ownFolder);
  } catch {
    // Nothing was ever copied.
  }
  for (const path of names.map((name) => join(ownFolder, name))) if (isLeftBehind(path)) rmSync(path, { recursive: true, force: true });
}

declare const self: {
  onmessage: ((event: MessageEvent<PartQuestion | DomainsQuestion>) => void) | null;
  postMessage(answer: HistoryAnswer, moved?: readonly ArrayBuffer[]): void;
};

self.onmessage = ({ data }) => {
  try {
    if (data.ownFolder !== undefined) clear(data.ownFolder);
    if (data.asks === 'part') {
      self.postMessage({ answer: partOf(data) });
      return;
    }
    const answer = domainsIn(data);
    self.postMessage({ answer }, answer.packed.map(({ buffer }) => buffer));
  } catch (err) {
    self.postMessage({ problem: err instanceof Error ? err.message : String(err) });
  }
};
