/** The notes about the person: how the apps load them, add and delete one, and undo the last change. */
import { shortTitle } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';

/** What a note can be about. */
export const NOTE_ABOUT = {
  preferences: 'What you like',
  work: 'Work',
  routines: 'Habits',
  relationships: 'People',
  addresses: 'Addresses',
  general: 'Something else',
} as const;

export type NoteAbout = keyof typeof NOTE_ABOUT;

export interface OwnerNote {
  readonly id: string;
  readonly section: NoteAbout;
  readonly text: string;
  /** The agent is told an open one with every message, and a closed one never. */
  readonly disclosure: 'open' | 'closed';
  readonly createdAt: number;
}

/** What is typed for a new one. With `auto` it depends on what it is about whether the agent is told. */
export interface OwnerNoteDraft {
  readonly section: NoteAbout;
  readonly text: string;
  readonly disclosure: OwnerNote['disclosure'] | 'auto';
}

/** Whether the agent is told a new note, as it is chosen. */
export const NOTE_TOLD: Readonly<Record<OwnerNoteDraft['disclosure'], string>> = {
  auto: 'If it is about what you like',
  open: 'Always',
  closed: 'Never',
};

/** What can be chosen for a note about this. */
export const noteToldChoices = (section: NoteAbout): ReadonlyArray<OwnerNoteDraft['disclosure']> =>
  (section === 'addresses' ? ['open', 'closed'] : ['auto', 'open', 'closed']);

/** What counts for a new note. An address is told only when that was chosen. */
export const noteTold = ({ section, disclosure }: OwnerNoteDraft): OwnerNoteDraft['disclosure'] =>
  (section === 'addresses' && disclosure === 'auto' ? 'closed' : disclosure);

/** Some of the notes, the newest first, and how many there are in all. */
export async function loadOwnerNotes(
  call: ProgramRpcCall,
  { limit, offset }: { readonly limit: number; readonly offset: number },
): Promise<{ readonly items: readonly OwnerNote[]; readonly total: number }> {
  // A service up to 4.5.0 gives no total, and always the newest 200
  const { notes, total = notes.length } = await call('owner.notes.list', { limit, offset }) as { readonly notes: readonly OwnerNote[]; readonly total?: number };
  return { items: notes, total };
}

/** Adds the note. `said` is for the person: also why the agent isn't told it, when it was to be. */
export async function addOwnerNote(
  call: ProgramRpcCall, { section, text, disclosure }: OwnerNoteDraft,
): Promise<{ readonly note: OwnerNote; readonly said: string }> {
  const { classification, ...note } = await call('owner.notes.add', { section, text: text.trim(), ...(disclosure === 'auto' ? {} : { disclosure }) }) as
    OwnerNote & { readonly classification?: { readonly isPostalAddress: boolean } };
  if (note.disclosure === 'open' || disclosure !== 'auto' || section !== 'preferences') return { note, said: 'Added the note' };
  const why = classification?.isPostalAddress === false
    ? ": the decision model couldn't say whether there is an address in it"
    : ', as there is an address in it';
  return { note, said: `Added the note. The agent isn't told it${why}. When it is to be told such a note, choose "${NOTE_TOLD.open}".` };
}

export async function deleteOwnerNote(call: ProgramRpcCall, noteId: string): Promise<void> {
  await call('owner.undo', { noteId });
}

/** So much of a note tells which one it is. */
const NAMED_CHARS = 80;

/** Undoes the last change of the notes. `note` is the one that is back or gone; there is none when nothing was changed yet. */
export async function undoOwnerNoteChange(
  call: ProgramRpcCall,
): Promise<{ readonly note?: OwnerNote | undefined; readonly isBack: boolean; readonly said: string }> {
  const { note } = await call('owner.undo', {}) as { readonly note?: OwnerNote & { readonly deletedAt?: number } };
  if (!note) return { isBack: false, said: 'There is nothing to undo' };
  const isBack = note.deletedAt === undefined;
  return { note, isBack, said: `${isBack ? 'Brought back' : 'Deleted'} the note "${shortTitle(note.text.trim().replace(/\s+/g, ' '), NAMED_CHARS)}"` };
}
