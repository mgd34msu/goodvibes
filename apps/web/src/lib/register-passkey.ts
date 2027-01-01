/** Makes a passkey in this browser and has the service keep its public half. */
import { isRefused, relayBase64UrlDecode, relayBase64UrlEncode, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { Passkey } from '@goodvibes/client-runtime/passkeys-and-access-keys';

interface Registration {
  readonly challenge: string;
  readonly rpId: string;
  readonly label: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

const bytesOf = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

export async function registerPasskey(input: {
  readonly call: ProgramRpcCall;
  readonly label: string;
  readonly create?: ((options: CredentialCreationOptions) => Promise<Credential | null>) | undefined;
  readonly origin?: string | undefined;
  readonly hostname?: string | undefined;
}): Promise<Passkey> {
  const { call, label } = input;
  const create = input.create
    ?? (typeof navigator !== 'undefined' && navigator.credentials?.create
      ? (options: CredentialCreationOptions) => navigator.credentials.create(options)
      : undefined);
  if (!create) throw new Error('This browser has no passkeys.');
  const origin = input.origin ?? window.location.origin;

  const about = { principalId: 'owner', label };
  const begun = await call('stepup.registration.begin', about).catch((err: unknown) => {
    // A service that has no address of its own yet takes the one it is opened at.
    if (!isRefused(err, 'NO_ADDRESS')) throw err;
    return call('stepup.registration.begin', { ...about, rpId: input.hostname ?? window.location.hostname });
  }) as Registration;

  const made = await create({
    publicKey: {
      challenge: bytesOf(relayBase64UrlDecode(begun.challenge)),
      rp: { id: begun.rpId, name: 'GoodVibes' },
      // A password store keeps one passkey for each user of a page, so with the same one the next would take its place
      user: { id: bytesOf(crypto.getRandomValues(new Uint8Array(16))), name: begun.label, displayName: begun.label },
      pubKeyCredParams: [-7, -8, -257].map((alg) => ({ type: 'public-key' as const, alg })),
      authenticatorSelection: { userVerification: 'required' },
      attestation: 'none',
      timeout: Math.max(15_000, Math.min(300_000, begun.expiresAt - begun.issuedAt)),
    },
  }).catch((err: unknown) => {
    // The question of the browser was closed, or nobody answered it
    if (err instanceof DOMException && err.name === 'NotAllowedError') return null;
    throw err instanceof DOMException && err.name === 'InvalidStateError' ? new Error('This device already has one.') : err;
  });
  if (made?.type !== 'public-key') throw new Error('No passkey was made.');

  const answer = (made as PublicKeyCredential).response as AuthenticatorAttestationResponse;
  const proof = answer.attestationObject
    ? { attestationObjectBase64Url: relayBase64UrlEncode(new Uint8Array(answer.attestationObject)) }
    : { authenticatorDataBase64Url: relayBase64UrlEncode(new Uint8Array(answer.getAuthenticatorData())) };
  return await call('stepup.registration.complete', {
    challenge: begun.challenge,
    clientDataJSONBase64Url: relayBase64UrlEncode(new Uint8Array(answer.clientDataJSON)),
    ...proof,
    ...(/^https?:\/\//i.test(origin) ? { expectedOrigin: origin } : {}),
    requireUserVerification: true,
  }) as Passkey;
}
