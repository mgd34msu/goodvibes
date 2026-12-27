import { HOME_ASSISTANT_ADDRESSES, HOME_ASSISTANT_TOKENS } from './key-servers.ts';

type Read = (name: string) => Promise<string | undefined>;

interface EnteredForHomeAssistant {
  /** The address that the form saved. It counts before one that was entered by name. */
  readonly address: string | undefined;
  readonly readSaved: Read;
  /** Where what is saved can't be told from what is set in the environment. */
  readonly readEither: Read | undefined;
  readonly readEnv: Read;
}

/** The address of Home Assistant and the token that is sent there. What is saved counts before the environment. */
export async function homeAssistantSignIn(
  { address, readSaved, readEither, readEnv }: EnteredForHomeAssistant,
): Promise<{ readonly address: string | undefined; readonly token: string | undefined }> {
  const firstOf = async (names: readonly string[]): Promise<string | undefined> => {
    for (const read of [readSaved, readEither, readEnv]) {
      for (const name of read ? names : []) {
        const value = await read?.(name);
        if (value) return value;
      }
    }
    return undefined;
  };
  return { token: await firstOf(HOME_ASSISTANT_TOKENS), address: address || await firstOf(HOME_ASSISTANT_ADDRESSES) };
}
