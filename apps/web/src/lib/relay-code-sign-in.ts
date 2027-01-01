/** Looks whether this browser has a sign-in for the computer a relay code is from. Loaded ahead, for when only a relay can be reached. */
import type { ParsedRelayPairingPayload } from '@goodvibes/client-runtime';
import { readRelayCode } from '@goodvibes/client-runtime/relay-code-sign-in';
import { getSavedPushDeviceId } from './push-client.ts';
import { relayScope } from './push-scope.ts';
import { readPairings } from './relay-pairings.ts';

export interface RelaySignIn {
  readonly relay: ParsedRelayPairingPayload;
  readonly token: string;
  /** What this browser is paired as. */
  readonly deviceId: string;
}

/** For a code that was made for a paired device. With any other, a pairing code was shown. */
export async function signInOfRelayCode(text: string): Promise<{ readonly said: string; readonly signIn?: RelaySignIn } | undefined> {
  const reading = readRelayCode(text, await readPairings());
  if (!reading?.isForPaired) return undefined;
  const { relay, own } = reading;
  if (!own) {
    return { said: 'This code is for a device that is paired already, and this browser is not. On the other computer, make a relay code for a new device. It then shows a pairing code too.' };
  }
  const deviceId = getSavedPushDeviceId('wsUrl' in own ? own.wsUrl : relayScope(own.relay));
  return { said: 'This browser is paired with that computer already, so it needs no pairing code.', signIn: { relay, token: own.token, deviceId } };
}
