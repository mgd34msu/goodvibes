/** What the settings of the person and of the computer say about servers: how to get to them, how to sign in, and by which other names they go. */
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildSanitizedEnv, sshAgentFor } from './env.ts';
import type { AsPerson } from './git-as-person.ts';
import { everyGitSetting, lineFor } from './git-identity.ts';

/** What the person says to their own Git in the environment about servers, how to get to them, and where their settings are. */
const FOR_GIT = /^(?:GIT_(?:SSL_|PROXY_SSL_|SSH|HTTP_)\w*|GIT_PROXY_COMMAND|SSL_CERT_(?:FILE|DIR)|GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM))$/;

const textOf = (bytes: string): string => Buffer.from(bytes, 'latin1').toString();

/** The person, for what reaches a server for them from this folder. Only for one that they trust. */
export function personIn(folder: string): AsPerson {
  const settings = everyGitSetting(folder);
  const about = Object.fromEntries(Object.entries(process.env).filter(([name]) => FOR_GIT.test(name)));
  const env = { ...buildSanitizedEnv(process.env, about, [], Object.keys(about)), ...sshAgentFor('host') };
  const all = buildSanitizedEnv(process.env, undefined, Object.keys(process.env));
  const askPass = settings.findLast(({ key }) => key === 'core.askpass')?.value;
  return {
    settings: settings.map(({ key, value }) => lineFor(key, value)).join(''),
    env,
    secrets: Object.fromEntries(Object.entries(all).filter(([name]) => !(name in env))),
    ...(askPass ? { askPass: textOf(askPass) } : {}),
  };
}

/** The last value of a setting that has no more than one. */
export const personalSetting = (folder: string, name: string): string | undefined => {
  const value = everyGitSetting(folder).findLast(({ key }) => key === name)?.value;
  return value === undefined || value === null ? undefined : textOf(value);
};

/** An address begins with `prefix`, and `base` stands there instead. */
export interface OtherName {
  readonly base: string;
  readonly prefix: string;
  readonly isForPush: boolean;
}

export const otherNames = (folder: string): readonly OtherName[] => everyGitSetting(folder).flatMap(({ key, value }) => {
  const [, base, what] = /^url\.([^]+)\.(insteadof|pushinsteadof)$/.exec(key) ?? [];
  return base === undefined || !value ? [] : [{ base: textOf(base), prefix: textOf(value), isForPush: what === 'pushinsteadof' }];
});

/** Where Git goes for this address: the longest beginning counts. */
export function whereTo(address: string, names: readonly OtherName[], forPush = false): string {
  const longest = (isForPush: boolean): OtherName | undefined => names
    .filter((name) => name.isForPush === isForPush && address.startsWith(name.prefix))
    .reduce<OtherName | undefined>((best, name) => (best && best.prefix.length >= name.prefix.length ? best : name), undefined);
  const name = (forPush ? longest(true) : undefined) ?? longest(false);
  return name ? `${name.base}${address.slice(name.prefix.length)}` : address;
}

const asUrl = (address: string): URL | undefined => {
  try {
    return new URL(address);
  } catch {
    return undefined;
  }
};

/** How well the address in a setting `http.<address>.…` fits, by its server, its path and its user. Undefined when it doesn't. */
function fits(pattern: string, url: URL): readonly [number, number, number] | undefined {
  const named = asUrl(pattern);
  if (!named || named.protocol !== url.protocol || named.port !== url.port) return undefined;
  const [want, have] = [named.hostname.split('.'), url.hostname.split('.')];
  if (want.length !== have.length || !want.every((part, i) => part === '*' || part === have[i])) return undefined;
  const path = named.pathname.replace(/\/+$/, '');
  if (!`${url.pathname}/`.startsWith(`${path}/`)) return undefined;
  if (named.username !== '' && named.username !== url.username) return undefined;
  return [want.filter((part) => part !== '*').join('.').length, path.length, named.username === '' ? 0 : 1];
}

const isOff = (value: string | null): boolean => value !== null && /^(?:|0+|false|no|off)$/i.test(value);
const inHome = (path: string): string => path.replace(/^~(?=\/)/, process.env['HOME']?.trim() || homedir());

/** How the person's Git gets to an address. */
export interface WayTo {
  /** Empty when it is to be none, whatever the environment says. */
  readonly proxy?: string | undefined;
  readonly tls: { readonly ca?: string | undefined; readonly rejectUnauthorized: boolean };
  /** Only for what the person signs in to. */
  readonly signedIn: { readonly headers: readonly (readonly [name: string, value: string])[]; readonly cert?: string | undefined; readonly key?: string | undefined };
}

/** The cookies in a file that a browser or `git-cookie-authdaemon` has written which are for this address. */
function cookiesFor(file: string, url: URL): string | undefined {
  let lines: readonly string[];
  try {
    lines = readFileSync(file, 'utf8').split('\n');
  } catch {
    // Git goes on without them, such as with settings that came from another computer without the file.
    return undefined;
  }
  const now = Date.now() / 1000;
  const found = new Map<string, { readonly host: string; readonly folder: string; readonly isSent: boolean; readonly text: string }>();
  for (const line of lines) {
    const [domain = '', isForAll = '', path = '', isSecure, until, name, value = ''] = line.replace(/^#HttpOnly_/, '').split('\t');
    if (name === undefined || line.startsWith('# ')) continue;
    const host = domain.replace(/^\./, '').toLowerCase();
    const isHere = url.hostname === host || (isForAll.toUpperCase() === 'TRUE' && url.hostname.endsWith(`.${host}`));
    // One for `/git` isn't one for `/gitea`.
    const folder = `${path.replace(/\/$/, '')}/`;
    // One that was added for the same place later, as with a new password, takes the place of the one before it.
    if (isHere && `${url.pathname}/`.startsWith(folder)) {
      const isOver = Number(until) > 0 && Number(until) < now;
      const isSent = !isOver && (isSecure !== 'TRUE' || url.protocol === 'https:');
      found.set([host, isForAll.toUpperCase(), folder, name].join('\t'), { host, folder, isSent, text: `${name}=${value.trimEnd()}` });
    }
  }
  // Of two with one name a server takes the first, so the one that is meant most closely leads, and then the newer one, as Git sends them.
  const sent = [...found.values()].reverse().filter(({ isSent }) => isSent)
    .sort((a, b) => b.folder.length - a.folder.length || b.host.length - a.host.length);
  return sent.length > 0 ? sent.map(({ text }) => text).join('; ') : undefined;
}

/** The certificates in a folder. Git goes on without what isn't there or can't be read. */
function certificatesIn(folder: string): readonly string[] {
  const orNothing = <T>(read: () => readonly T[]): readonly T[] => {
    try { return read(); } catch { return []; }
  };
  return orNothing(() => readdirSync(folder))
    .filter((name) => /\.(?:pem|crt|cer|\d+)$/.test(name))
    .flatMap((name) => orNothing(() => [readFileSync(join(folder, name), 'utf8')]));
}

/** The settings of the section `http` for this address, and what the environment says about them, which counts more. */
export function wayTo(folder: string, address: URL): WayTo {
  const best = new Map<string, readonly [number, number, number]>();
  const values = new Map<string, (string | null)[]>();
  for (const { key, value } of everyGitSetting(folder)) {
    const [, pattern, name = ''] = /^http\.(?:([^]+)\.)?([^.]+)$/.exec(key) ?? [];
    if (name === '') continue;
    const fit = pattern === undefined ? [0, 0, 0] as const : fits(textOf(pattern), address);
    if (!fit) continue;
    const before = best.get(name) ?? [0, 0, 0];
    const order = fit.map((one, i) => one - before[i]!).find((difference) => difference !== 0) ?? 0;
    if (order < 0) continue;
    best.set(name, fit);
    // An empty one takes back those before it.
    values.set(name, name === 'extraheader' && value !== '' ? [...values.get(name) ?? [], value] : [value]);
  }
  const last = (name: string, variable?: string): string | undefined => {
    const said = variable === undefined ? undefined : process.env[variable];
    if (said) return said;
    const value = values.get(name)?.at(-1);
    return value ? textOf(value) : undefined;
  };
  const read = (path: string | undefined): string | undefined => (path ? readFileSync(inHome(path), 'utf8') : undefined);
  const caPath = last('sslcapath', 'GIT_SSL_CAPATH');
  const ca = [
    read(last('sslcainfo', 'GIT_SSL_CAINFO')) ?? '',
    ...(caPath ? certificatesIn(inHome(caPath)) : []),
  ].join('\n').trim();
  const cert = last('sslcert', 'GIT_SSL_CERT');
  const cookieFile = last('cookiefile');
  const cookies = cookieFile ? cookiesFor(inHome(cookieFile), address) : undefined;
  const proxy = values.get('proxy')?.at(-1);
  return {
    ...(proxy === undefined || proxy === null ? {} : { proxy: textOf(proxy) }),
    tls: { ...(ca ? { ca } : {}), rejectUnauthorized: process.env['GIT_SSL_NO_VERIFY'] === undefined && !isOff(values.get('sslverify')?.at(-1) ?? null) },
    signedIn: {
      headers: [
        ...(values.get('extraheader') ?? []).flatMap((line) => {
          const [, name, value = ''] = /^([^:\s]+):\s*([^]*)$/.exec(textOf(line ?? '').trim()) ?? [];
          return name === undefined ? [] : [[name, value] as const];
        }),
        ...(cookies ? [['cookie', cookies] as const] : []),
      ],
      ...(cert ? { cert: read(cert), key: read(last('sslkey', 'GIT_SSL_KEY') ?? cert) } : {}),
    },
  };
}
