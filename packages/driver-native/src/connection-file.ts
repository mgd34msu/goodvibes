/**
 * `providers.json`: the proxies and model servers a person added, by hand or in the settings.
 * What GoodVibes doesn't know in the file stays as it was written.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ConnectionFormat } from '@goodvibes/contracts/connections';
import { assertSafeServiceBaseUrl, CloudAddressError, isCloudMetadataHost, realPath, writeFileAside } from '@goodvibes/sandbox';
import { BUILTIN_PROVIDER_MAP, type BuiltinProviderSpec } from './provider-catalog.ts';
import { asRecord } from './wire-shared.ts';

/** The name under which the key of a connection is stored. */
export function connectionKeyName(id: string): `provider.connection.${string}` {
  // An id written by hand may have characters or a length that no stored name can have.
  return `provider.connection.${/^[a-z0-9._-]{1,64}$/.test(id) ? id : createHash('sha256').update(id).digest('hex')}`;
}

/** An address as it was typed, whose server has not said yet how it has to be written. Kept in the file, so that a restart doesn't lose it. */
export interface UncheckedAddress {
  readonly address: string;
  /** The format that was chosen; missing when it is to be recognised. */
  readonly format?: ConnectionFormat | undefined;
  /** The connection had this address before: while its server can't tell more, it stays as it is. */
  readonly isKept?: boolean | undefined;
}

/** One entry of the file. */
export interface ConnectionEntry {
  /** The id of the provider, or a mark of its own (`#…`) when the entry can't be used. */
  readonly id: string;
  readonly name: string;
  readonly address: string;
  readonly format: ConnectionFormat;
  readonly keyName?: string | undefined;
  readonly models: readonly string[];
  /** Missing when the entry can't be used; `problem` says why. */
  readonly spec?: BuiltinProviderSpec | undefined;
  readonly problem?: string | undefined;
  /** Its server is still to be asked. */
  readonly unchecked?: UncheckedAddress | undefined;
}

export interface ConnectionFile {
  readonly entries: readonly ConnectionEntry[];
  /** Why the file can't be read. */
  readonly problem?: string | undefined;
}

const NO_FILE: ConnectionFile = { entries: [] };

/** What is wrong with an address that is written out in full. */
export function addressProblem(address: string): string | undefined {
  if (!address.trim()) return 'It has no address.';
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return `"${address.trim()}" is not an address. An address looks like https://models.example.com/v1.`;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'An address begins with http:// or https://.';
  if (url.username || url.password) return 'An address has no user name or password in it. The key has a field of its own.';
  if (url.search || url.hash) return 'An address has no ? or # in it.';
  if (isCloudMetadataHost(url.hostname)) return new CloudAddressError(url.hostname).message;
  return undefined;
}

function idProblem(id: string, seen: ReadonlySet<string>): string | undefined {
  if (!id) return 'It has no id.';
  if (/[\\/\s:]/.test(id)) return `Its id "${id}" has a space, a slash or a colon in it.`;
  if (id === 'multi' || BUILTIN_PROVIDER_MAP.has(id)) return `Its id "${id}" belongs to a provider that GoodVibes already has.`;
  return seen.has(id) ? `Another entry has the id "${id}" too.` : undefined;
}

function formatOf(protocol: unknown): ConnectionFormat {
  if (protocol === 'anthropic') return 'anthropic';
  return protocol === 'gemini' || protocol === 'google' ? 'gemini' : 'openai';
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The field of an entry its address is in. */
function addressField(entry: Readonly<Record<string, unknown>>): 'defaultBaseUrl' | 'baseUrl' {
  return typeof entry['defaultBaseUrl'] === 'string' ? 'defaultBaseUrl' : 'baseUrl';
}

/** A model as the address calls it. The file has it with or without the id in front. */
function withoutId(model: string, id: string): string {
  return id && model.toLowerCase().startsWith(`${id}/`) ? model.slice(id.length + 1) : model;
}

function uncheckedIn(entry: Readonly<Record<string, unknown>>): UncheckedAddress | undefined {
  const unchecked = asRecord(entry['unchecked']);
  const address = text(unchecked?.['address']);
  if (!unchecked || !address) return undefined;
  return {
    address,
    ...(unchecked['format'] === undefined ? {} : { format: formatOf(unchecked['format']) }),
    ...(unchecked['isKept'] === true ? { isKept: true } : {}),
  };
}

function markOf(item: unknown): string {
  return `#${createHash('sha256').update(JSON.stringify(item) ?? '').digest('hex').slice(0, 12)}`;
}

function listOf(root: unknown): readonly unknown[] | undefined {
  if (Array.isArray(root)) return root;
  const record = asRecord(root);
  if (!record) return undefined;
  if (record['providers'] === undefined) return [];
  return Array.isArray(record['providers']) ? record['providers'] : undefined;
}

function readEntries(list: readonly unknown[]): readonly ConnectionEntry[] {
  const seen = new Set<string>();
  return list.map((item, index): ConnectionEntry => {
    const entry = asRecord(item);
    if (!entry) {
      return { id: markOf(item), name: `Entry ${index + 1}`, address: '', format: 'openai', models: [], problem: 'It is not an object.' };
    }
    const id = text(entry['id']).toLowerCase();
    const address = text(entry[addressField(entry)]);
    const format = formatOf(entry['protocol']);
    const name = text(entry['displayName']) || id || `Entry ${index + 1}`;
    const named = text(entry['apiKeyEnv']);
    const keyName = named === '' || named === connectionKeyName(id) ? undefined : named;
    const written = Array.isArray(entry['defaultModels'])
      ? entry['defaultModels'].filter((model): model is string => typeof model === 'string' && model.trim() !== '').map((model) => model.trim())
      : [];
    const models = [...new Set(written.map((model) => withoutId(model, id)))];
    const shown = { name, address, format, keyName, models };
    const problem = idProblem(id, seen) ?? addressProblem(address);
    if (problem) return { ...shown, id: markOf(item), problem };
    seen.add(id);
    const unchecked = uncheckedIn(entry);
    return {
      ...shown,
      id,
      unchecked,
      spec: {
        id,
        displayName: name,
        protocol: format,
        defaultBaseUrl: assertSafeServiceBaseUrl(address, `the address of the connection "${name}"`),
        ...(keyName ? { apiKeyEnv: keyName } : {}),
        defaultModels: models.map((model) => `${id}/${model}`),
        localOnly: entry['localOnly'] === true,
        isConnection: true,
        ...(unchecked ? { isUnanswered: true } : {}),
        keySecret: connectionKeyName(id),
      },
    };
  });
}

interface ReadFile {
  readonly root: unknown;
  readonly list: readonly unknown[];
  readonly text: string;
}

/** Throws with a sentence for the person when the file is there and is not a list of providers. */
function readFile(path: string): ReadFile | undefined {
  if (!existsSync(path)) return undefined;
  let written: string;
  let root: unknown;
  try {
    written = readFileSync(path, 'utf8');
    root = written.trim() ? JSON.parse(written) as unknown : { providers: [] };
  } catch (error) {
    throw new Error(`${path} can't be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const list = listOf(root);
  if (!list) throw new Error(`${path} can't be read: it holds neither a list nor an object with "providers".`);
  return { root, list, text: written };
}

const cached = new Map<string, { readonly stamp: string; readonly file: ConnectionFile }>();

/** The connections of the file. A request asks for them several times, so the file is read only when it changed. */
export function readConnectionFile(path: string | undefined): ConnectionFile {
  if (!path) return NO_FILE;
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return NO_FILE;
  const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const known = cached.get(path);
  if (known?.stamp === stamp) return known.file;
  let file: ConnectionFile;
  try {
    file = { entries: readEntries(readFile(path)?.list ?? []) };
  } catch (error) {
    file = { entries: [], problem: error instanceof Error ? error.message : String(error) };
  }
  cached.set(path, { stamp, file });
  return file;
}

/** The connections that can be used, as providers. */
export function loadCustomProviders(path: string | undefined): BuiltinProviderSpec[] {
  return readConnectionFile(path).entries.flatMap(({ spec }) => (spec ? [spec] : []));
}

/** An id for a new connection, out of its name. It stays when the name changes: conversations name their model with it. */
function newId(name: string, isTaken: (id: string) => boolean): string {
  const base = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'connection';
  let id = base;
  for (let count = 2; id === 'multi' || BUILTIN_PROVIDER_MAP.has(id) || isTaken(id); count += 1) id = `${base}-${count}`;
  return id;
}

export interface ConnectionChange {
  /** Missing for a new one. */
  readonly id?: string | undefined;
  readonly name: string;
  readonly address: string;
  readonly format: ConnectionFormat;
  /** Missing: as they are. */
  readonly models?: readonly string[] | undefined;
  /** It has no key any more, so the name of one goes too. */
  readonly withoutKey?: boolean | undefined;
  /** Missing once its server was asked. */
  readonly unchecked?: UncheckedAddress | undefined;
}

export interface WrittenConnection {
  readonly id: string;
  /** Puts it back as it was, for when its key can't be stored. */
  readonly undo: () => Promise<void>;
}

/** Puts a connection into the file. `isTaken` knows the names that are in use elsewhere. */
export async function writeConnection(path: string, change: ConnectionChange, isTaken: (id: string) => boolean): Promise<WrittenConnection> {
  const { id, before } = await changeFile(path, (read) => connectionAdded(read?.list ?? [], change, isTaken));
  return {
    id,
    undo: () => changeFile(path, (read) => {
      const list = read?.list ?? [];
      const at = readEntries(list).findIndex((entry) => entry.id === id);
      if (at < 0) return { result: undefined };
      return { list: before === undefined ? list.filter((_, index) => index !== at) : list.map((item, index) => (index === at ? before : item)), result: undefined };
    }),
  };
}

function connectionAdded(
  list: readonly unknown[],
  change: ConnectionChange,
  isTaken: (id: string) => boolean,
): ChangedList<{ readonly id: string; readonly before: unknown }> {
  const entries = readEntries(list);
  const index = change.id === undefined ? -1 : entries.findIndex(({ id }) => id === change.id);
  if (change.id !== undefined && index < 0) throw new Error('This connection is no longer there.');
  const before = entries[index];
  const raw = asRecord(list[index]) ?? {};
  const others = new Set(entries.flatMap((entry, at) => (at !== index && entry.spec ? [entry.id] : [])));
  const written = text(raw['id']).toLowerCase();
  const id = before?.spec?.id
    ?? (written && idProblem(written, others) === undefined && !isTaken(written)
      ? written
      : newId(change.name, (name) => others.has(name) || isTaken(name)));
  const isSameList = change.models === undefined || (before !== undefined && JSON.stringify(before.models) === JSON.stringify(change.models));
  const { defaultModels: writtenModels, apiKeyEnv: keyName, unchecked: _before, ...rest } = raw;
  const models = isSameList
    ? (writtenModels === undefined ? {} : { defaultModels: writtenModels })
    : (change.models ?? []).length > 0 ? { defaultModels: (change.models ?? []).map((model) => `${id}/${model}`) } : {};
  const next: Record<string, unknown> = {
    ...rest,
    id: text(raw['id']).toLowerCase() === id ? raw['id'] : id,
    displayName: change.name,
    protocol: raw['protocol'] !== undefined && formatOf(raw['protocol']) === change.format ? raw['protocol'] : change.format,
    [addressField(raw)]: change.address,
    ...(keyName !== undefined && !change.withoutKey ? { apiKeyEnv: keyName } : {}),
    ...models,
    ...(change.unchecked ? { unchecked: change.unchecked } : {}),
  };
  return {
    list: index < 0 ? [...list, next] : list.map((item, at) => (at === index ? next : item)),
    result: { id, before: list[index] },
  };
}

/** Names the stored key of a connection in the file, when there is one. Up to 4.4 it is only found by that name. */
export function nameStoredKey(path: string, id: string, isStored: (keyName: string) => boolean): Promise<void> {
  return changeFile(path, (read) => {
    const entries = read ? readEntries(read.list) : [];
    const index = entries.findIndex((entry) => entry.id === id);
    const raw = asRecord(read?.list[index]);
    const keyName = connectionKeyName(id);
    if (!read || !raw || text(raw['apiKeyEnv']) === keyName || !isStored(keyName)) return { result: undefined };
    return { list: read.list.map((item, at) => (at === index ? { ...raw, apiKeyEnv: keyName } : item)), result: undefined };
  });
}

/** Puts a connection into the file as another machine has it, under the id it has there. */
export function putConnection(
  path: string,
  id: string,
  { name, address, format, models, keyName, unchecked }: Pick<ConnectionEntry, 'name' | 'address' | 'format' | 'models' | 'keyName' | 'unchecked'>,
): Promise<void> {
  return changeFile(path, (read) => {
    const list = read?.list ?? [];
    const index = readEntries(list).findIndex((entry) => entry.id === id);
    const { defaultModels: _models, unchecked: _unchecked, apiKeyEnv: _keyName, ...raw } = asRecord(list[index]) ?? {};
    const next: Record<string, unknown> = {
      ...raw,
      id,
      displayName: name,
      protocol: format,
      [addressField(raw)]: address,
      ...(keyName ? { apiKeyEnv: keyName } : {}),
      ...(models.length > 0 ? { defaultModels: models.map((model) => `${id}/${model}`) } : {}),
      ...(unchecked ? { unchecked } : {}),
    };
    return { list: index < 0 ? [...list, next] : list.map((item, at) => (at === index ? next : item)), result: undefined };
  });
}

/** Takes a connection out of the file. Returns what was there. */
export function removeConnection(path: string, id: string): Promise<ConnectionEntry | undefined> {
  return changeFile(path, (read) => {
    const entries = read ? readEntries(read.list) : [];
    const index = entries.findIndex((entry) => entry.id === id);
    if (!read || index < 0) return { result: undefined };
    return { list: read.list.filter((_, at) => at !== index), result: entries[index] };
  });
}

interface ChangedList<T> {
  /** Missing when the file stays as it is. */
  readonly list?: readonly unknown[] | undefined;
  readonly result: T;
}

/** Changes the list in the file. When somebody else changed the file before the new one was in its place, it is done anew. */
async function changeFile<T>(path: string, change: (read: ReadFile | undefined) => ChangedList<T>): Promise<T> {
  while (true) {
    const read = readFile(path);
    const { list, result } = change(read);
    if (!list) return result;
    const root = Array.isArray(read?.root) ? list : { ...asRecord(read?.root), providers: list };
    const indent = /^([\t ]+)\S/m.exec(read?.text ?? '')?.[1] ?? '  ';
    // A file that is linked to from elsewhere stays linked.
    const target = read ? realPath(path) : path;
    mkdirSync(dirname(target), { recursive: true });
    let isPut = false;
    await writeFileAside(target, `${JSON.stringify(root, null, indent)}\n`, {
      mode: read ? statSync(target).mode & 0o777 : 0o600,
      place: (put) => {
        isPut = (existsSync(path) ? readFileSync(path, 'utf8') : undefined) === read?.text;
        if (isPut) put();
      },
    });
    if (isPut) return result;
  }
}
