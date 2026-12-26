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
