/** Where a key is, never the key itself. */
export interface KeyPlace {
  readonly name: string;
  /** In the environment GoodVibes was started with, not stored. */
  readonly isVariable: boolean;
}

/** What `secrets.set` and `secrets.setAll` answer beside the rest. */
export interface StoredKeys {
  /** Those of them that are taken from the environment GoodVibes was started with all the same. */
  readonly inEnvironment?: readonly string[] | undefined;
}

/** What `secrets.list` answers. */
export interface ListedKeys {
  readonly secrets: ReadonlyArray<{ readonly key: string; readonly scope: string }>;
  /** All names that are taken from the environment GoodVibes was started with, also those nothing is stored under. */
  readonly inEnvironment?: readonly string[] | undefined;
}

/** What `secrets.delete` answers. */
export interface DeletedKey {
  /** It was stored, and is not any more. */
  readonly deleted: boolean;
  /** The environment GoodVibes was started with has one of this name. */
  readonly inEnvironment?: boolean | undefined;
}

/** What the user has to know beyond "deleted"; nothing when the key was stored and is gone. */
export function deletedKeyNote(name: string, { deleted, inEnvironment }: DeletedKey): string | undefined {
  if (inEnvironment) {
    return deleted
      ? `The environment GoodVibes was started with has ${name} too, and that one is used now.`
      : `${name} comes from the environment GoodVibes was started with. Remove it there and restart GoodVibes.`;
  }
  return deleted ? undefined : `Nothing is stored under ${name}.`;
}

/** Speech takes the stored ones first; only the models do not. */
const ALSO_FOR_SPEECH: ReadonlySet<string> = new Set(['OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']);

/** Why a key that is stored under this name is not used now: for the field it is typed in, and after it was stored. */
export function keyInEnvironmentNote(name: string): string {
  const has = `The environment GoodVibes was started with has ${name}, and`;
  return ALSO_FOR_SPEECH.has(name)
    ? `${has} the models use that one. They use the one stored here once GoodVibes is started without it.`
    : `${has} that one is used. The one stored here counts once GoodVibes is started without it.`;
}

/** The same for what was stored in one step. */
export const storedKeysNote = (stored: StoredKeys | null | undefined): string | undefined =>
  stored?.inEnvironment?.map(keyInEnvironmentNote).join(' ') || undefined;

/** The same for each stored one of a list. */
export const listedKeysNotes = ({ secrets, inEnvironment = [] }: ListedKeys): readonly string[] =>
  secrets.flatMap(({ key }) => (inEnvironment.includes(key) ? [keyInEnvironmentNote(key)] : []));
