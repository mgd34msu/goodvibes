import { useRef } from 'react';
import { afterPress } from './click-place.ts';
import { usePlaceState } from './page-place.ts';

/** A name that is being typed, or that isn't saved yet. */
export interface NewName {
  readonly text: string;
  /** Leaving the field with this name saves nothing. */
  readonly unchanged: string;
}

export type Renamed = 'saved' | 'failed' | 'not confirmed';

export interface NewNames {
  /** By the chat they are for. */
  readonly names: Readonly<Record<string, NewName>>;
  readonly begin: (sessionId: string, title: string) => void;
  readonly type: (sessionId: string, text: string) => void;
  readonly save: (sessionId: string) => Promise<void>;
  /** The field was left: a name that was changed is saved, and an empty one changes nothing. */
  readonly leave: (sessionId: string) => void;
  readonly drop: (sessionId: string) => void;
}

/** The new names of chats. Each stays in its field until it is saved. */
export function useNewNames(rename: (sessionId: string, title: string) => Promise<Renamed>): NewNames {
  const [names, setNames] = usePlaceState<Readonly<Record<string, NewName>>>('typed.chats.names', {});
  /** Enter and the loss of the focus can come before the page is drawn again. */
  const latest = useRef(names);
  const saving = useRef(new Map<string, string>());

  const set = (sessionId: string, name: NewName | undefined): void => {
    const { [sessionId]: _before, ...others } = latest.current;
    latest.current = name ? { ...others, [sessionId]: name } : others;
    setNames(latest.current);
  };
  const save = async (sessionId: string): Promise<void> => {
    const title = latest.current[sessionId]?.text.trim();
    if (!title || saving.current.get(sessionId) === title) return;
    saving.current.set(sessionId, title);
    const result = await rename(sessionId, title);
    if (saving.current.get(sessionId) === title) saving.current.delete(sessionId);
    const name = latest.current[sessionId];
    if (!name || result === 'failed') return;
    if (result === 'saved' && name.text.trim() === title) set(sessionId, undefined);
    // Typed on since, or the passkey was refused: leaving the field must not ask for it again.
    else set(sessionId, { ...name, unchanged: title });
  };

  return {
    names,
    save,
    begin: (sessionId, title) => set(sessionId, { text: title, unchanged: title }),
    type: (sessionId, text) => {
      const name = latest.current[sessionId];
      if (name) set(sessionId, { ...name, text });
    },
    leave: (sessionId) => {
      const name = latest.current[sessionId];
      if (!name) return;
      const title = name.text.trim();
      if (title === '' || (title === name.unchanged.trim() && !saving.current.has(sessionId))) set(sessionId, undefined);
      // A chat with a new name goes to the top of the list, so the others move.
      else afterPress(() => void save(sessionId));
    },
    drop: (sessionId) => set(sessionId, undefined),
  };
}
