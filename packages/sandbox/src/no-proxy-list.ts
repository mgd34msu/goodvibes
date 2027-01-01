/**
 * The list of the environment with the servers that are reached without a proxy (`no_proxy`), read as curl does it since 7.86, and with
 * it Git: names, the ends of names, addresses, and ranges of addresses such as `10.0.0.0/8` and `fd00::/8`.
 */
import { isIPv4 } from 'node:net';
import { parseIpv6Hextets } from './ssrf.ts';

interface Address {
  readonly value: bigint;
  /** In bits. */
  readonly size: 32 | 128;
}

const addressOf = (host: string): Address | undefined => {
  if (isIPv4(host)) return { value: host.split('.').reduce((value, part) => (value << 8n) | BigInt(part), 0n), size: 32 };
  const parts = host.includes(':') ? parseIpv6Hextets(host.replace(/%.*$/, '')) : null;
  return parts ? { value: parts.reduce((value, part) => (value << 16n) | BigInt(part), 0n), size: 128 } : undefined;
};

const written = ({ value, size }: Address): string => {
  const width = size === 32 ? 8 : 16;
  const parts = Array.from({ length: size / width }, (_, at) => Number((value >> BigInt(size - width * (at + 1))) & ((1n << BigInt(width)) - 1n)));
  return size === 32 ? parts.join('.') : parts.map((part) => part.toString(16)).join(':');
};

interface Entry {
  readonly text: string;
  readonly name: string;
  readonly address?: Address | undefined;
  /** How many bits of the address count. */
  readonly length?: number | undefined;
  readonly port?: number | undefined;
}

function readEntry(text: string): Entry {
  const entry = text.toLowerCase().replace(/^\*?\./, '').replace(/\.$/, '');
  const [, start, bits] = /^\[?([^[\]/]+)\]?\/(\d{1,3})$/.exec(entry) ?? [];
  if (start !== undefined) return { text, name: entry, address: addressOf(start), length: Number(bits) };
  if (addressOf(entry)) return { text, name: entry, address: addressOf(entry) };
  const [, name = entry, port] = /^(.*?)(?::(\d+))?$/.exec(entry) ?? [];
  const host = name.replace(/^\[|\]$/g, '');
  return { text, name: host, address: addressOf(host), port: port === undefined ? undefined : Number(port) };
}

const readList = (list: string): readonly Entry[] => list.split(/[\s,]+/).filter((text) => text !== '').map(readEntry);

const isIn = ({ value, size }: Address, { address, length = size }: Entry): boolean =>
  address?.size === size && length <= size && (address.value ^ value) >> BigInt(size - length) === 0n;

/** A port in the list counts when it is asked for one. */
function names(entry: Entry, host: string, port?: number): boolean {
  if (entry.name === '*') return true;
  if (port !== undefined && entry.port !== undefined && entry.port !== port) return false;
  const address = addressOf(host);
  if (address) return isIn(address, entry);
  return entry.length === undefined && entry.name !== '' && (host === entry.name || host.endsWith(`.${entry.name}`));
}

const hostIn = (host: string): string => host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

/** Whether this server is reached without a proxy. */
export const isNamedIn = (list: string, host: string, port?: number): boolean => readList(list).some((entry) => names(entry, hostIn(host), port));

/** The same range without one address in it, as the ranges beside that address. */
function around({ length = 0 }: Entry, { value, size }: Address): readonly Entry[] {
  return Array.from({ length: size - length }, (_, at) => {
    const left = BigInt(size - length - at - 1);
    return readEntry(`${written({ value: ((value >> left) ^ 1n) << left, size })}/${length + at + 1}`);
  });
}

/** The list without what names one of these servers. Of a range, all other addresses stay. */
export function listWithout(list: string, servers: readonly string[]): string {
  let left = readList(list);
  for (const host of servers.map(hostIn)) {
    const address = addressOf(host);
    left = left.flatMap((entry) => {
      if (!names(entry, host)) return [entry];
      return address && entry.length !== undefined ? around(entry, address) : [];
    });
  }
  return left.map(({ text }) => text).join(',');
}
