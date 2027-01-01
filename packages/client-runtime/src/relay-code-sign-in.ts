/**
 * Which of the sign-ins an app keeps goes with a relay code, so that a device that is paired comes in with the code alone.
 * It imports the connection over a relay, so what a start of the web app needs must not import this file.
 */
import { hashRelayCode, markOfSignIn } from '@goodvibes/relay-protocol';
import type { ParsedRelayPairingPayload } from './relay-client.ts';
import { decodeRelayPairing } from './relay-tunnel.ts';

interface KeptSignIn {
  readonly token: string;
  readonly relay?: ParsedRelayPairingPayload | undefined;
}

export interface RelayCodeReading<T> {
  readonly relay: ParsedRelayPairingPayload;
  /** The sign-in for the computer the code is from. Only that computer can know its mark, or has the key it connected with before. */
  readonly own: T | undefined;
  /** It was made for a device that is paired, so no pairing code came with it. */
  readonly isForPaired: boolean;
}

/** Undefined when the text is no whole relay code. */
export function readRelayCode<T extends KeptSignIn>(text: string, kept: readonly T[]): RelayCodeReading<T> | undefined {
  let relay: ParsedRelayPairingPayload;
  try {
    relay = decodeRelayPairing(text);
  } catch {
    return undefined;
  }
  const { signInMark, rendezvousId } = relay;
  return {
    relay,
    own: kept.find(({ token }) => signInMark !== undefined && markOfSignIn(hashRelayCode(token)) === signInMark)
      ?? kept.find((one) => one.relay?.rendezvousId === rendezvousId),
    isForPaired: signInMark !== undefined,
  };
}
