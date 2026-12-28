import type { ConnectionInput, SecretChanges } from '@goodvibes/contracts';

/**
 * Where a service whose own data goes when it ends (`--ssh`) also saves the keys, sign-ins and connections that the
 * person enters. Each of these fails with what the person is to be told.
 */
export interface LastingPlace {
  /** `null` stands for a key that goes. Leaves out what only belongs to the data of this service. */
  readonly saveKeys: (changes: SecretChanges) => Promise<void>;
  /** `id` is the one that the connection has here. */
  readonly saveConnection: (id: string, input: ConnectionInput) => Promise<void>;
  readonly removeConnection: (id: string) => Promise<void>;
}

/** The sign-in with ChatGPT gets new tokens now and then by itself, and the ones before no longer count. */
export const RENEWED_BY_ITSELF = /^OPENAI_CODEX_/;
