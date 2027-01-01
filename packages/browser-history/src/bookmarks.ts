/** The bookmarks that Chromium and Safari keep in a file. Firefox has them in the database with its history. */
import { closeSync, fstatSync, readFileSync } from 'node:fs';
import { KeptInMemory } from '@goodvibes/sandbox';
import { openBrowserFile } from './database.ts';
import { parsePlist, type PlistValue } from './plist.ts';
import type { BrowserFamily } from './profiles.ts';
import { fromCocoa, fromWebkit } from './browser-timestamps.ts';

export interface Bookmark {
  readonly url: string;
  readonly title: string;
  /** When it was added or last used; 0 when the browser didn't note that. */
  readonly at: number;
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

interface ChromiumNode {
  readonly url?: unknown;
  readonly name?: unknown;
  readonly date_added?: unknown;
  readonly date_last_used?: unknown;
  readonly children?: unknown;
}

function* inChromium(file: string): Generator<Bookmark> {
  const kept = JSON.parse(file) as { readonly roots?: Readonly<Record<string, unknown>> | null | undefined } | null;
  const left: unknown[] = Object.values(kept?.roots ?? {}).reverse();
  while (left.length > 0) {
    const node = left.pop();
    if (typeof node !== 'object' || node === null) continue;
    const { url, name, date_added: added, date_last_used: used, children }: ChromiumNode = node;
    if (typeof url === 'string') yield { url, title: textOf(name), at: fromWebkit(Number(used)) || fromWebkit(Number(added)) };
    if (Array.isArray(children)) for (let i = children.length - 1; i >= 0; i -= 1) left.push(children[i]);
  }
}

function* inSafari(file: Buffer): Generator<Bookmark> {
  const seen = new Set<PlistValue>();
  const left: (PlistValue | undefined)[] = [parsePlist(file)];
  while (left.length > 0) {
    const value = left.pop();
    if (typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) left.push(value[i]);
      continue;
    }
    const [url, about, added] = [value.get('URLString'), value.get('URIDictionary'), value.get('WebBookmarkDateAdded')];
    if (typeof url === 'string') {
      yield {
        url,
        title: about instanceof Map ? textOf(about.get('title')) : '',
        at: typeof added === 'number' ? fromCocoa(added) : Math.max(0, Date.parse(textOf(added)) || 0),
      };
    }
    left.push(value.get('Children'));
  }
}

export function readBookmarks(path: string, family: BrowserFamily): Bookmark[] {
  const fd = openBrowserFile(path);
  try {
    new KeptInMemory('it').add(fstatSync(fd).size);
    const file = readFileSync(fd);
    return [...(family === 'safari' ? inSafari(file) : inChromium(file.toString('utf8')))];
  } finally {
    closeSync(fd);
  }
}
