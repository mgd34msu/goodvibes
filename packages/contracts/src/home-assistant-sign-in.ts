import { type EnteredKey, type EnteredKeys, HOME_ASSISTANT_ADDRESSES, HOME_ASSISTANT_TOKENS, whyNotSent } from './key-servers.ts';
import { SignInNeededError } from './saved-keys.ts';

type Read = (name: string) => Promise<string | undefined>;

interface EnteredForHomeAssistant extends Pick<EnteredKeys, 'env'> {
  /** The address that the form saved. It counts before one that was entered by name. */
  readonly address: string | undefined;
  /** The server that a saved token was saved for. */
  readonly savedFor: ((name: string) => Promise<string | undefined> | string | undefined) | undefined;
  readonly readSaved: Read;
  /** Where what is saved can't be told from what is set in the environment. */
  readonly readEither: Read | undefined;
  readonly readEnv: Read;
}

async function firstOf(names: readonly string[], read: Read | undefined, isSaved: boolean): Promise<(EnteredKey & { readonly name: string }) | undefined> {
  if (!read) return undefined;
  for (const name of names) {
    const value = await read(name);
    if (value) return { name, value, isSaved };
  }
  return undefined;
}

/**
 * The address of Home Assistant and the token that is sent there. A saved token only goes to the address it was saved
 * for, never to one from the environment.
 */
export async function homeAssistantSignIn(
  { address: formAddress, readSaved, readEither, readEnv, env, savedFor }: EnteredForHomeAssistant,
): Promise<{ readonly address: string | undefined; readonly token: string | undefined }> {
  const saved = await firstOf(HOME_ASSISTANT_TOKENS, readSaved, true);
  const either = saved ? undefined : readEither;
  const token = saved ?? await firstOf(HOME_ASSISTANT_TOKENS, either, true) ?? await firstOf(HOME_ASSISTANT_TOKENS, readEnv, false);
  const savedAddress = (formAddress ? { value: formAddress, isSaved: true } : undefined)
    ?? await firstOf(HOME_ASSISTANT_ADDRESSES, readSaved, true) ?? await firstOf(HOME_ASSISTANT_ADDRESSES, either, true);
  if (token?.isSaved && !savedAddress) {
    throw new SignInNeededError('A token for Home Assistant is saved, but no address with it. Enter both under Personal, Home Assistant.');
  }
  const address = savedAddress ?? await firstOf(HOME_ASSISTANT_ADDRESSES, readEnv, false);
  if (token && address) {
    const isFor = token.isSaved ? await savedFor?.(token.name) : undefined;
    const problem = whyNotSent(token.name, token, address, { env, savedFor: () => isFor });
    if (problem !== undefined) throw new SignInNeededError(problem);
  }
  return { address: address?.value, token: token?.value };
}
