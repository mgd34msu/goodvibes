/** A list that a person has on all machines of a group once it is set up on one of them, such as the connected mailboxes. */
export interface SharedList {
  readonly name: string;
  /** What is in it goes to each machine sealed for that one, as the keys do, and the others only hear that it is there. */
  readonly isSealed?: true | undefined;
  /**
   * All that is in it, by its id. What is given for one goes to the other machines, so there is never a key in it, only
   * `hasKey` when one belongs to it, which goes there with the other keys. A list that is sealed may have keys in it.
   */
  all(): ReadonlyMap<string, unknown>;
  /** One of them, as `all` gives it; undefined when it isn't there. */
  get(id: string): unknown;
  /**
   * Stores what another machine has. `declined`: this machine has the same thing under another id. `later`: something it
   * needs, such as its key, isn't here yet.
   */
  put(id: string, value: unknown): SharedPut | Promise<SharedPut>;
  /** It was removed on another machine. */
  remove(id: string): void | Promise<void>;
  /**
   * For what there is only one of, such as the person's name: when it was changed on this machine. Where two machines that
   * each have it come together, the one changed last is on both. Without this each keeps its own until one is changed.
   */
  readonly changedAt?: ((id: string) => number) | undefined;
  /**
   * Whether this machine has it and keeps it for itself, since it leads to this computer. `all` and `get` leave it out. When
   * the others have had it before, they keep theirs.
   */
  readonly isOnlyHere?: ((id: string) => boolean) | undefined;
  /** The entry here that the key saved under this name belongs to. The key goes with it, or stays here with it. */
  readonly ofKey?: ((name: string) => string | undefined) | undefined;
  /** Hears which ones came from other machines, or were removed there. */
  readonly onPut?: ((ids: readonly string[]) => void) | undefined;
}

/** `ofKey` for a list whose keys are saved under the id of their entry, after `before`. */
export const entryOfKey = (before: string, isThere: (id: string) => boolean): NonNullable<SharedList['ofKey']> => (name) => {
  const id = name.startsWith(before) ? name.slice(before.length) : undefined;
  return id !== undefined && isThere(id) ? id : undefined;
};

export type SharedPut = 'put' | 'declined' | 'later';

export interface SharedListHandle {
  /** The person has changed something in it on this machine. */
  readonly changed: () => void;
  readonly stop: () => void;
}

export type ShareList = (list: SharedList) => SharedListHandle;
