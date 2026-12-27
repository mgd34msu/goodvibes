/** The connection never stood. */
const NEVER_STOOD: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'FailedToOpenSocket', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'EADDRNOTAVAIL',
]);
/** The other side showed a certificate that doesn't count, which is before the request goes out. */
const CERTIFICATE_CODE = /^(?:CERT_|CRL_|DEPTH_ZERO_|ERR_TLS_|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_|SELF_SIGNED_|UNABLE_TO_)/;
const NAME_UNKNOWN: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA', 'EAI_NONAME', 'EAI_NODATA']);

/** Whether a request that ended with this code ended before anything of it can have arrived. */
export const isNeverSentCode = (code: string): boolean => NEVER_STOOD.has(code) || CERTIFICATE_CODE.test(code);

/** What is wrong with a certificate, as the end of a sentence about it. */
function certificateFault(code: string): string | undefined {
  if (code === 'CERT_HAS_EXPIRED') return 'has expired';
  if (code === 'CERT_NOT_YET_VALID') return 'is not valid yet';
  if (code === 'CERT_REVOKED') return 'was withdrawn';
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || code === 'HOSTNAME_MISMATCH') return 'is for another address';
  if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT') return 'is signed only by itself';
  if (code === 'SELF_SIGNED_CERT_IN_CHAIN' || /^UNABLE_TO_(?:GET_ISSUER|VERIFY)/.test(code)) return 'is signed by nobody this computer trusts';
  return CERTIFICATE_CODE.test(code) ? `is not valid (${code})` : undefined;
}

export interface AskedAddress {
  readonly origin: string;
  readonly hostname: string;
  readonly protocol: string;
}

/** Why no answer came from an address, or not all of it. `isLookup`: its name was being looked up. */
export function whyNoAnswer(code: string, { origin, hostname, protocol }: AskedAddress, isLookup: boolean): string {
  if (NAME_UNKNOWN.has(code)) return `The address ${hostname} was not found.`;
  if (isLookup) return `The name ${hostname} could not be looked up (${code}). This computer may be offline.`;
  if (code === 'ECONNRESET') return `${origin} broke the connection off before the whole answer came.`;
  if (code === 'ECONNREFUSED' || code === 'ConnectionRefused') {
    // A server without HTTPS on this port ends the same way.
    return protocol === 'https:' ? `${origin} refused the connection, or does not speak HTTPS.` : `${origin} refused the connection.`;
  }
  if (code === 'ETIMEDOUT') return `${origin} did not answer.`;
  if (NEVER_STOOD.has(code) || code === 'ENETDOWN') return `${origin} can't be reached from this computer.`;
  const fault = certificateFault(code);
  if (fault) return `The certificate of ${origin} ${fault}, so nothing was sent there.`;
  if (code === 'Malformed_HTTP_Response' || code.startsWith('HPE_')) return `What answers at ${origin} is not a web server.`;
  return `The request to ${origin} failed (${code}).`;
}

/** Why a request of `fetch` failed, in a sentence. An error without a code of the connection speaks for itself. */
export function whyFetchFailed(err: unknown, url: string): string {
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  // Bun calls it a refusal also when a name has no address.
  if (typeof code === 'string') return whyNoAnswer(code === 'ConnectionRefused' ? 'ENETUNREACH' : code, new URL(url), false);
  const said = err instanceof Error ? err.message : String(err);
  return /[.!?]$/.test(said) ? said : `${said}.`;
}

/** What came as an answer is something else than was asked for, or broke off. */
export const sentUnreadable = (who: string, why?: string): string => `${who} sent an answer that can't be read${why ? `: ${why}` : ''}.`;

const SENTENCE = new RegExp([
  String.raw`\bThe address \S{1,300} was not found\.`,
  String.raw`\bThe name \S{1,300} could not be looked up \(`,
  String.raw`:\/\/\S{1,300} (?:broke the connection off before|refused the connection[.,]|did not answer\.|can't be reached from this computer\.)`,
  String.raw`\bThe certificate of https:\/\/\S{1,300} (?:has|is|was) `,
  String.raw`\bWhat answers at \S{1,300} is not a web server\.`,
  String.raw`\bThe request to \S{1,300} failed \(`,
].join('|'));

/** Whether a text has one of these sentences in it, for where only the text of an error arrives and not its code. */
export const saysNoAnswer = (text: string): boolean => SENTENCE.test(text);
