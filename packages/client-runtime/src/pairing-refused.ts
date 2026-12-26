/** The other computer was reached and doesn't take this pairing. The same code isn't tried by another way then. */
export class PairingRefusedError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'PairingRefusedError';
  }
}

/** `said` is the reason that came with the answer. */
export function refusedCode(status: number, said?: string): PairingRefusedError {
  switch (status) {
    // The text is too short or too long for a code
    case 400:
    case 401:
      return new PairingRefusedError('This code is wrong, too old or was used already. "goodvibes pair" on the other computer shows a new one.', status);
    case 404:
      return new PairingRefusedError('GoodVibes on the other computer takes no pairing codes yet. "goodvibes pair" there switches that on and shows one.', status);
    case 429:
      return new PairingRefusedError('The other computer was sent too many wrong codes. It takes one again in a minute.', status);
    default:
      return new PairingRefusedError(said ?? `The other computer refused the code (HTTP ${status}).`, status);
  }
}

/** The code itself was not looked at. */
export const refusedRelayText = (status: number): PairingRefusedError =>
  new PairingRefusedError('The text for the relay was used already or is no longer valid. "goodvibes pair" on the other computer shows a new one, with a new code.', status);
