import { useEffect, useRef, useState, type RefObject } from 'react';
import { mentionOf, whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import { intoView, keepFocus } from '../lib/list-over-box.ts';
import { ListEnd } from './ListEnd.tsx';

const PAGE = 50;
/** As many files as the service gives in one answer. */
const MOST_AT_ONCE = 400;
/** Typing goes on for so long before the service is asked. */
const TYPING_MS = 80;

interface FilePage {
  readonly files: readonly string[];
  /** Missing from a service up to 4.4.0, as are the two after it. */
  readonly total?: number;
  readonly next?: number;
  /** The service still looks through the project. */
  readonly isListing?: boolean;
}

interface Found extends FilePage {
  readonly query: string;
}

/** Takes a key while the list is open, and says whether it did. */
export type ListKeys = (key: string) => boolean;

/** The files and folders of the project that fit what is typed behind an `@`. */
export function FileMentionList({ client, folder, begun, keys, onPick }: {
  readonly client: GoodVibesClient;
  readonly folder: string;
  /** What is typed, with its quote if it has one. */
  readonly begun: string;
  readonly keys: RefObject<ListKeys | null>;
  readonly onPick: (path: string) => void;
}) {
  const query = begun.replace(/^"/, '');
  const [found, setFound] = useState<Found>();
  const [trouble, setTrouble] = useState<string>();
  /** The path that is chosen, once the person has moved to it. */
  const [chosen, setChosen] = useState<string>();
  /** A key was pressed for a list that isn't here yet. */
  const isPickDue = useRef(false);
  const isMoreAsked = useRef(false);
  /** How many files are in the list. */
  const shown = useRef(0);
  const search = useRef(new AbortController());

  const ask = (params: Record<string, unknown>, { signal }: AbortController): Promise<FilePage> =>
    client.call<FilePage>('workspace.files', { cwd: folder, query, limit: PAGE, ...params }, { signal });

  useEffect(() => {
    const here = new AbortController();
    search.current = here;
    const show = (page: FilePage): void => {
      if (here.signal.aborted) return;
      isMoreAsked.current = false;
      shown.current = page.files.length;
      setTrouble(undefined);
      setFound({ ...page, query });
    };
    const timer = setTimeout(() => {
      setChosen(undefined);
      ask({}, here).then(async (page) => {
        show(page);
        if (!page.isListing || here.signal.aborted) return;
        await ask({ wait: true, limit: 1 }, here);
        // As far as the person has got in the meantime.
        let all = await ask({ limit: Math.min(MOST_AT_ONCE, Math.max(PAGE, shown.current)) }, here);
        while (all.next !== undefined && all.files.length < shown.current) {
          const part = await ask({ offset: all.next, limit: MOST_AT_ONCE }, here);
          all = { ...part, files: [...all.files, ...part.files] };
        }
        show(all);
      }).catch((err: unknown) => {
        // A device without the right to it just has no list.
        if (!here.signal.aborted && (err as { code?: string }).code !== 'FORBIDDEN') setTrouble(whyNotDone("The files can't be listed", err));
      });
    }, TYPING_MS);
    return () => {
      here.abort();
      clearTimeout(timer);
    };
  }, [client, folder, query]);

  const { files = [], total = files.length, next, isListing = false } = found ?? {};
  const isCurrent = found?.query === query;
  const index = Math.max(0, chosen === undefined ? 0 : files.indexOf(chosen));

  const more = (): void => {
    if (next === undefined || !isCurrent || isMoreAsked.current) return;
    isMoreAsked.current = true;
    const here = search.current;
    ask({ offset: next }, here).then((page) => {
      if (here.signal.aborted) return;
      setFound((now) => {
        if (now?.query !== query || now.next !== next) return now;
        const all = [...new Set([...now.files, ...page.files])];
        shown.current = all.length;
        return { ...page, query, files: all, isListing: now.isListing === true };
      });
    }).catch(() => {}).finally(() => { isMoreAsked.current = false; });
  };

  useEffect(() => {
    if (!isCurrent || !isPickDue.current) return;
    isPickDue.current = false;
    if (files[0] !== undefined) onPick(files[0]);
  });

  const isOpen = trouble !== undefined || files.length > 0 || isListing;
  useEffect(() => {
    keys.current = (key) => {
      if (!isOpen) return false;
      if (key === 'Escape') return true;
      if (files.length === 0) return false;
      if (key === 'ArrowDown') {
        if (index === files.length - 1 && next !== undefined) more();
        else setChosen(files[(index + 1) % files.length]);
        return true;
      }
      if (key === 'ArrowUp') {
        // It only goes round when all of the list is here.
        if (index > 0 || next === undefined) setChosen(files[(index - 1 + files.length) % files.length]);
        return true;
      }
      if (key !== 'Tab' && key !== 'Enter') return false;
      // Enter sends once the whole name stands there.
      if (key === 'Enter' && chosen === undefined && files.some((path) => mentionOf(path) === begun)) return false;
      if (isCurrent) onPick(files[index]!);
      else isPickDue.current = true;
      return true;
    };
    return () => { keys.current = null; };
  });

  if (!isOpen) return null;
  return (
    <div className="gv-slash-popup" role="listbox" aria-label="Files of the project" onMouseDown={keepFocus}>
      {files.map((path, i) => (
        <button
          key={path}
          ref={i === index ? intoView : undefined}
          type="button"
          role="option"
          aria-selected={i === index}
          className={`gv-slash-item gv-mention-item ${i === index ? 'active' : ''}`}
          onClick={() => onPick(path)}
        >
          <code>@{path}</code>
        </button>
      ))}
      <ListEnd shown={files.length} hasMore={isCurrent && next !== undefined} onMore={more} />
      <div className="gv-muted" role="status" style={{ fontSize: 12, padding: '7px 10px' }}>
        {trouble ?? (isListing ? 'Looking through the project…'
          : total > files.length ? `${files.length.toLocaleString()} of ${total.toLocaleString()}`
            : files.length === 1 ? '1 file' : `${files.length.toLocaleString()} files`)}
      </div>
    </div>
  );
}
