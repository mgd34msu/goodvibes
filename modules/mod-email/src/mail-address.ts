import { domainToASCII } from 'node:url';

export const isAscii = (text: string): boolean => /^[\x00-\x7f]*$/.test(text);

/**
 * A mail address as it travels: `info@müller.example` goes out as `info@xn--mller-kva.example`. What stands before the
 * `@` has no such form. Undefined when there can be no host of that name.
 */
export function addressOnTheWay(address: string): string | undefined {
  const hostAt = address.lastIndexOf('@') + 1;
  const host = address.slice(hostAt);
  if (isAscii(host)) return address;
  const ascii = domainToASCII(host);
  return ascii ? address.slice(0, hostAt) + ascii : undefined;
}

/** The same for every way in which an address is written, for telling whether two are the same. */
export const sameForAddress = (address: string): string => (addressOnTheWay(address) ?? address).toLowerCase();
