import type { SecretChanges } from './saved-keys.ts';

/** Where the sign-ins of accounts are saved. */
export interface SignInStore {
  set(key: string, value: string): void;
  delete(key: string): boolean;
  /** Nothing else waits for the disk. When `work` runs, `save` only has to put the changes in place. */
  saveBeside?<T>(changes: SecretChanges, work: (save: () => void) => T): Promise<T>;
}

/** Saves a sign-in together with the account it belongs to, in one piece of code that nothing comes in between of. */
export class SignInSaving {
  /** What the disk has already. */
  private ready: { readonly key: string; readonly signIn: string | null; readonly save: () => void } | undefined;

  constructor(private readonly store: SignInStore | undefined) {}

  /** Has the disk write what `work` then saves with `save`, while everything else goes on. */
  async beside<T>(key: string, signIn: string | null, work: () => T): Promise<T> {
    if (!this.store?.saveBeside) return work();
    return this.store.saveBeside({ [key]: signIn }, (save) => {
      this.ready = { key, signIn, save };
      try {
        return work();
      } finally {
        this.ready = undefined;
      }
    });
  }

  /** `null` deletes it. */
  save(key: string, signIn: string | null): void {
    if (this.ready?.key === key && this.ready.signIn === signIn) this.ready.save();
    else if (signIn === null) this.store?.delete(key);
    else this.store?.set(key, signIn);
  }
}
