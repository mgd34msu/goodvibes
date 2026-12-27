import { assertValidDnsRecordName, cleanString, normalizeHostname, shownHostname } from './hostnames.ts';
import { CloudflareControlPlaneError, type CloudflareDnsRecord } from './types.ts';

export const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS', 'CAA', 'SRV'] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

/** The only ones Cloudflare can pass through its proxy. */
export const isProxiable = (type: DnsRecordType): boolean => type === 'A' || type === 'AAAA' || type === 'CNAME';

export interface CloudflareDnsRecordInput {
  readonly type: DnsRecordType;
  readonly name: string;
  readonly content: string;
  readonly proxied?: boolean | undefined;
  readonly ttl?: number | undefined;
  readonly comment?: string | undefined;
}

/** A record as Cloudflare gives it. */
export interface RawDnsRecord {
  readonly id?: string;
  readonly type?: string;
  readonly name?: string;
  readonly content?: string;
  readonly priority?: number;
  /** Of an SRV record the first four, of a CAA record the others. */
  readonly data?: {
    readonly priority?: number;
    readonly weight?: number;
    readonly port?: number;
    readonly target?: string;
    readonly flags?: number;
    readonly tag?: string;
    readonly value?: string;
  } | null;
  readonly proxied?: boolean;
  readonly ttl?: number;
  readonly comment?: string | null;
}

const refuse = (message: string): never => {
  throw new CloudflareControlPlaneError(message, 'CLOUDFLARE_INVALID_DNS_CONTENT', 400);
};

const numberIn = (text: string | undefined, max: number): number | undefined =>
  text !== undefined && /^\d{1,5}$/.test(text) && Number(text) <= max ? Number(text) : undefined;

/** The name of another computer, for which there are only the letters a to z on the way. One in those stays as it is. */
const targetOnTheWay = (target: string): string => (/^[\x00-\x7f]*$/.test(target) ? target : normalizeHostname(target));

/**
 * The fields of Cloudflare for what a record says. `text` is written as in a zone file: `10 mail.example.com` for MX,
 * `10 5 5060 sip.example.com` for SRV and `0 issue "letsencrypt.org"` for CAA.
 */
function dnsContentFields(type: DnsRecordType, text: string): Pick<RawDnsRecord, 'content' | 'priority' | 'data'> {
  const content = cleanString(text);
  if (!content) return refuse('DNS record content cannot be empty');
  if (type === 'MX') {
    const [, before, server] = /^(\d+)\s+(\S+)$/.exec(content) ?? [];
    const priority = numberIn(before, 65_535);
    if (priority === undefined || !server) return refuse('An MX record is a priority and a mail server, for example: 10 mail.example.com');
    return { content: targetOnTheWay(server), priority };
  }
  if (type === 'SRV') {
    const [, first, second, third, target] = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)$/.exec(content) ?? [];
    const [priority, weight, port] = [first, second, third].map((part) => numberIn(part, 65_535));
    if (priority === undefined || weight === undefined || port === undefined || !target) {
      return refuse('An SRV record is a priority, a weight, a port and a server, for example: 10 5 5060 sip.example.com');
    }
    return { data: { priority, weight, port, target: targetOnTheWay(target) } };
  }
  if (type === 'CAA') {
    const [, before, tag, value] = /^(\d+)\s+([a-z0-9]+)\s+(\S[^]*)$/i.exec(content) ?? [];
    const flags = numberIn(before, 255);
    if (flags === undefined || !tag || !value) {
      return refuse('A CAA record is flags, a tag and a value, for example: 0 issue "letsencrypt.org"');
    }
    return { data: { flags, tag: tag.toLowerCase(), value: withoutQuotes(value) } };
  }
  return { content: type === 'CNAME' || type === 'NS' ? targetOnTheWay(content) : content };
}

/** What a record says, written as `dnsContentFields` takes it. Cloudflare keeps the priority out of the text. */
function contentOf(raw: RawDnsRecord): string {
  const content = String(raw.content ?? '');
  const { priority, weight, port, target } = raw.data ?? {};
  if (raw.type === 'SRV' && weight !== undefined && port !== undefined && target !== undefined) {
    return `${priority ?? raw.priority ?? 0} ${weight} ${port} ${shownHostname(target)}`;
  }
  if (raw.type === 'CNAME' || raw.type === 'NS') return shownHostname(content);
  if (raw.type !== 'MX' && raw.type !== 'SRV') return content;
  const words = content.split(/\s+/);
  return [...(raw.priority === undefined ? [] : [raw.priority]), ...words.slice(0, -1), shownHostname(words.at(-1))].join(' ');
}

/** What Cloudflare is sent to make a record like this, or to change one into it. */
export function dnsRecordBody(input: CloudflareDnsRecordInput): RawDnsRecord {
  if (input.proxied && !isProxiable(input.type)) {
    throw new CloudflareControlPlaneError(
      `Cloudflare can proxy only A, AAAA and CNAME records, not ${input.type}`,
      'CLOUDFLARE_INVALID_DNS_PROXIED',
      400,
    );
  }
  const proxied = isProxiable(input.type) ? input.proxied : false;
  return {
    type: input.type,
    name: assertValidDnsRecordName(input.name),
    ...dnsContentFields(input.type, input.content),
    ...(proxied !== undefined ? { proxied } : {}),
    ...(input.ttl !== undefined ? { ttl: input.ttl } : {}),
    ...(input.comment !== undefined ? { comment: input.comment } : {}),
  };
}

export function dnsRecordOf(raw: RawDnsRecord): CloudflareDnsRecord {
  return {
    id: String(raw.id ?? ''),
    type: String(raw.type ?? ''),
    name: shownHostname(String(raw.name ?? '')),
    content: contentOf(raw),
    proxied: Boolean(raw.proxied),
    ...(typeof raw.ttl === 'number' ? { ttl: raw.ttl } : {}),
    ...(typeof raw.comment === 'string' ? { comment: raw.comment } : {}),
  };
}

/** Text in quotes may come in several parts, which belong together. */
const withoutQuotes = (text: string): string =>
  /^(?:"(?:\\[^]|[^"\\])*"\s*)+$/.test(text)
    ? [...text.matchAll(/"((?:\\[^]|[^"\\])*)"/g)].map(([, part]) => part!.replace(/\\([^])/g, '$1')).join('')
    : text;

const sameAddress = (address: string): string => {
  try {
    return new URL(`http://[${address}]/`).hostname;
  } catch {
    return address;
  }
};

/** Two records of a type and name with the same key say the same, however it is written. */
export function dnsContentKey(type: DnsRecordType, text: string): string {
  const content = cleanString(text);
  if (type === 'TXT') return withoutQuotes(content);
  if (type === 'AAAA') return sameAddress(content);
  const words = content.split(/\s+/);
  if (type === 'CAA') return `${words.slice(0, 2).join(' ').toLowerCase()} ${withoutQuotes(words.slice(2).join(' '))}`;
  return [...words.slice(0, -1), normalizeHostname(words.at(-1)!)].join(' ');
}
