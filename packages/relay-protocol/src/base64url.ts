/** Not there in older browsers. It is much faster, and the service answers nobody else while it writes out a large answer. */
type WithToBase64 = Uint8Array & {
  readonly toBase64?: ((options: { readonly alphabet: 'base64url'; readonly omitPadding: true }) => string) | undefined;
};

export function base64UrlEncode(bytes: Uint8Array): string {
  const { toBase64 } = bytes as WithToBase64;
  if (toBase64) return toBase64.call(bytes, { alphabet: 'base64url', omitPadding: true });
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str: string): Uint8Array {
  const clean = str.trim();
  if (clean.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(clean)) {
    throw new Error('Invalid base64url encoding');
  }
  const padded = clean.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
