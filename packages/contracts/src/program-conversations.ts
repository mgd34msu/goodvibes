import type { DriverId } from './programs.ts';

/**
 * The conversations other programs keep themselves, as the user picks from them to import some.
 * Without zod, like `programs.ts`.
 */

/** The programs GoodVibes can ask for their conversations, beside the ACP agents. */
export const KEEPS_CONVERSATIONS: readonly DriverId[] = ['claude-code', 'codex', 'opencode', 'muse'];

/** A program that can be asked for its conversations, with the account they belong to. */
export interface ConversationSource {
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
  readonly profileId?: string | undefined;
  readonly name: string;
  /** The name of the account, when the program has more than one. Accounts that share their conversations are one source. */
  readonly account?: string | undefined;
}

/** What the user reads for a source. */
export function conversationSourceName({ name, account }: Pick<ConversationSource, 'name' | 'account'>): string {
  return account === undefined || account === name ? name : `${name} · ${account}`;
}

/** A conversation as its program lists it. */
export interface ProgramConversation {
  /** The program's own id. */
  readonly id: string;
  /** Empty when the program has none for it. */
  readonly title: string;
  /** The folder it works in. */
  readonly cwd: string;
  /** Other folders it works in as well. */
  readonly additionalFolders?: readonly string[] | undefined;
  readonly lastUsedAt?: number | undefined;
}

/** So many additional folders a conversation can have. */
export const MAX_ADDITIONAL_FOLDERS = 32;

export interface ListedConversation extends ProgramConversation {
  /** The GoodVibes conversation it already is. */
  readonly sessionId?: string | undefined;
  /** Its folder is gone, so nothing can go on in it. */
  readonly isFolderGone?: boolean | undefined;
}

/** What `conversations.list` answers: a page of one program's conversations, newest first. */
export interface ConversationPage {
  readonly conversations: readonly ListedConversation[];
  /** Asks for the next page; missing on the last one. */
  readonly cursor?: string | undefined;
  /** The program can go on in a conversation, but does not tell what was said in it. */
  readonly isWithoutHistory?: boolean | undefined;
  /** The program can delete its conversations. */
  readonly canDelete?: boolean | undefined;
  /** Why there is no list. */
  readonly problem?: {
    readonly reason: 'not-installed' | 'not-signed-in' | 'cannot-list' | 'no-answer';
    readonly message: string;
  } | undefined;
}

/** What `conversations.import` answers. */
export interface ConversationImport {
  readonly imported: ReadonlyArray<{ readonly id: string; readonly sessionId: string }>;
  readonly failed: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}

const IMPORT_NOTE = 'imported-';

/** The id of the note that says at the beginning of an imported conversation what of it is not here. */
export const importNoteId = (sessionId: string): string => `${IMPORT_NOTE}${sessionId}`;
export const isImportNote = (note: { readonly id: string }): boolean => note.id.startsWith(IMPORT_NOTE);

/** What a list calls a conversation its program has no title for. */
export const UNTITLED_CONVERSATION = 'Untitled conversation';

/** The first line of a text that says something, at the length of a title. */
export function titleFrom(text: string, maxChars = 100): string {
  const line = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1).trimEnd()}…`;
}
