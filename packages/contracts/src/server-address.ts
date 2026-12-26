/**
 * Which server an address is at: a key that was given for one is sent to no other.
 * Without zod, so the web app's first load stays small.
 */

const read = (address: string): URL | undefined => (URL.canParse(address) ? new URL(address) : undefined);

/** `origin` is only told of a web address: of all others, such as ircs://, it is "null". */
const serverOf = ({ protocol, host }: URL): string => `${protocol}//${host}`;

/**
 * Whether an address is at the server of another one. From http to https at the usual ports is still the same
 * server, back is not. An address that is typed without either counts for both.
 */
export function isAtServerOf(address: string, other: string | undefined): boolean {
  const from = read(other?.trim() ?? '');
  if (!from) return false;
  const typed = address.trim();
  const written = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? [typed] : [`http://${typed}`, `https://${typed}`];
  return written.some((one) => {
    const to = read(one);
    return to !== undefined && (serverOf(to) === serverOf(from)
      || (to.protocol === 'https:' && from.protocol === 'http:' && to.host === from.host && !to.port));
  });
}

/** What becomes of a key when the address it was given for is changed. */
export function keyIsForLine(address: string): string {
  return `The key was given for ${read(address.trim())?.origin ?? address} and is not sent to another server.`;
}
