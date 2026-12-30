/** What stands on the list from texts by others, such as a mail, so that it counts as text from outside wherever it is read again. */
import type { AssistantItem } from '@goodvibes/contracts';
import type { AssistantStore } from './store.ts';

/** Which way a text came, and who wrote it. */
export interface OutsideSource {
  readonly surface: string;
  readonly origin: string;
}

export interface OutsideText extends OutsideSource {
  readonly text: string;
}

const OUTSIDE = 'outside';

const nameOf = ({ surface, origin }: OutsideSource): string => `${surface}\0${origin}`;

/** Those of the first that aren't among the others. */
export function notAmong(sources: readonly OutsideSource[], others: readonly OutsideSource[]): OutsideSource[] {
  const names = new Set(others.map(nameOf));
  return sources.filter((source) => !names.has(nameOf(source)));
}

export class OutsideNotes {
  constructor(private readonly store: AssistantStore) {}

  private sourcesOf(itemId: string): readonly OutsideSource[] {
    return this.store.get<{ readonly from: readonly OutsideSource[] }>(OUTSIDE, itemId)?.from ?? [];
  }

  /** An entry was written after reading these. What it had before can still stand in it. */
  add(itemId: string, sources: readonly OutsideSource[]): void {
    const before = this.sourcesOf(itemId);
    const more = [...new Map(notAmong(sources, before).map((source) => [nameOf(source), source])).values()];
    if (more.length > 0) this.store.put(OUTSIDE, itemId, { from: [...before, ...more] });
  }

  /** What these entries have from outside, one text for each source. */
  in(items: readonly AssistantItem[]): OutsideText[] {
    const all = new Map<string, OutsideText>();
    for (const { id, title, note } of items) {
      for (const source of this.sourcesOf(id)) {
        const name = nameOf(source);
        const before = all.get(name);
        all.set(name, { ...source, text: [before?.text, title, note].filter(Boolean).join('\n') });
      }
    }
    return [...all.values()];
  }
}
