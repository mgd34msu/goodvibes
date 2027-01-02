/** Why there is nothing to show at an address, in a sentence. */
import { STATUS_CODES } from 'node:http';
import { whyNoAnswer } from '@goodvibes/contracts/connection-failure-text';
import type { EndOfDocument } from './document-requests.ts';

/** What Chromium calls an answer without any text that says that something went wrong, such as a 404. */
const EMPTY_REFUSAL = 'net::ERR_HTTP_RESPONSE_CODE_FAILURE';

/** The names that the system has for what Chromium calls so. */
const CODES: Readonly<Record<string, string>> = {
  ERR_NAME_NOT_RESOLVED: 'ENOTFOUND',
  ERR_CONNECTION_REFUSED: 'ECONNREFUSED',
  ERR_CONNECTION_TIMED_OUT: 'ETIMEDOUT',
  ERR_TIMED_OUT: 'ETIMEDOUT',
  ERR_ADDRESS_UNREACHABLE: 'EHOSTUNREACH',
  ERR_INTERNET_DISCONNECTED: 'ENETDOWN',
  ERR_CONNECTION_RESET: 'ECONNRESET',
  ERR_CONNECTION_CLOSED: 'ECONNRESET',
  ERR_EMPTY_RESPONSE: 'ECONNRESET',
  ERR_CERT_AUTHORITY_INVALID: 'SELF_SIGNED_CERT_IN_CHAIN',
  ERR_CERT_COMMON_NAME_INVALID: 'HOSTNAME_MISMATCH',
  ERR_CERT_REVOKED: 'CERT_REVOKED',
  ERR_CERT_DATE_INVALID: 'CERT_DATE_INVALID',
};

export const answeredEmpty = (status: number | undefined): string =>
  `The site answered with nothing to show${status === undefined ? '' : ` (${`${status} ${STATUS_CODES[status] ?? ''}`.trim()})`}`;

/** The site was reached and has answered with nothing. Asking it again gives the same. */
export class NothingToShowError extends Error {
  constructor(status: number | undefined) {
    super(`${answeredEmpty(status)}, so no page was opened.`);
    this.name = 'NothingToShowError';
  }
}

export const isEmptyAnswer = ({ status, error }: EndOfDocument): boolean =>
  error === EMPTY_REFUSAL || (error === 'net::ERR_ABORTED' && (status === 204 || status === 205));

/** `heard` is what the way out of the browser was told when it tried to connect, which Chromium itself doesn't know. */
export function whyUnreached(address: string, end: EndOfDocument | undefined, heard: string | undefined): string | undefined {
  if (end && isEmptyAnswer(end)) return `${answeredEmpty(end.status)}.`;
  if (heard !== undefined && end?.status === undefined) return heard;
  const name = end?.error?.replace(/^net::/, '');
  if (!name || !URL.canParse(address)) return undefined;
  const asked = new URL(address);
  if (name === 'ERR_TOO_MANY_REDIRECTS') return `${asked.origin} sends the browser from one address to the next without an end.`;
  if (name.startsWith('ERR_SSL_')) return `${asked.origin} can't be reached with HTTPS.`;
  return whyNoAnswer(CODES[name] ?? name, asked, false);
}
