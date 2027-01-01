import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { begunMention, completeMention, mentionOf } from '@goodvibes/contracts/mentions';

interface BegunMention {
  /** For the message box. */
  readonly box: RefObject<HTMLTextAreaElement | null>;
  /** What is typed behind the `@` at the cursor, with its quote if it has one. */
  readonly begun: string | undefined;
  /** Puts a file in the place of what is typed of its name, and the cursor behind it. */
  readonly insert: (path: string) => void;
}

/** The name of a file that is being typed in the message box. */
export function useBegunMention(text: string, setText: (text: string) => void): BegunMention {
  const box = useRef<HTMLTextAreaElement | null>(null);
  const [begun, setBegun] = useState<string>();
  const inserted = useRef<{ readonly text: string; readonly cursor: number }>(undefined);

  const look = (): void => {
    if (!box.current) return;
    const { value, selectionStart, selectionEnd } = box.current;
    setBegun(selectionStart === selectionEnd ? begunMention(value, selectionStart) : undefined);
  };
  const moveBehindName = (): void => {
    if (inserted.current?.text === text) box.current?.setSelectionRange(inserted.current.cursor, inserted.current.cursor);
    inserted.current = undefined;
    look();
  };
  // The box holds the new text by now, with the cursor at its end when the text wasn't typed.
  useLayoutEffect(moveBehindName, [text]);
  // React's `onSelect` misses a cursor that is moved by its handle on a phone.
  useEffect(() => {
    document.addEventListener('selectionchange', look);
    return () => document.removeEventListener('selectionchange', look);
  }, []);

  return {
    box,
    begun,
    insert: (path) => {
      if (!box.current) return;
      inserted.current = completeMention(text, box.current.selectionStart, mentionOf(path));
      if (inserted.current.text === text) moveBehindName();
      else setText(inserted.current.text);
    },
  };
}
