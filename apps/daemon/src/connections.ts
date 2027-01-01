/**
 * Connections: the proxies and model servers a person added. The entries are those of `providers.json`,
 * their keys are in the encrypted store.
 */
import {
  CONNECTION_FORMATS,
  connectionCheckLine,
  connectionNameProblem,
  DriverIdSchema,
  isThisComputer,
  type SharedList,
  type Connection,
  type ConnectionCheck,
  type ConnectionInput,
  type ConnectionKey,
  type ConnectionList,
  type ConnectionTest,
} from '@goodvibes/contracts';
import {
  askConnection,
  checkConnection,
  connectionKeyName,
  listedProblem,
  localEndpoints,
  nameStoredKey,
  putConnection,
  readConnectionFile,
  removeConnection,
  uncheckedAddress,
  writeConnection,
  type CheckedConnection,
  type ConnectionChange,
  type ConnectionEntry,
  type NativeAgentDriver,
  type UncheckedAddress,
} from '@goodvibes/driver-native';
import type { EventSink } from '@goodvibes/kernel';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import { RESERVED_BUILTIN_PROVIDER_IDS } from '@goodvibes/tools-core';
import { z } from 'zod';
import type { LastingPlace } from './persistent-credentials.ts';

export type ConnectionQuestion = Omit<ConnectionInput, 'name' | 'models'>;

/** Where connections are kept. */
export interface ConnectionPlace {
  /** `providers.json`. */
  readonly path: string;
  /** The store with their keys. */
  readonly secrets: EncryptedSecretsStore;
  /** Whether something other than a connection already has this name for its models. */
  readonly isTaken: (id: string) => boolean;
}

export interface ConnectionsOptions extends ConnectionPlace {
  readonly native: NativeAgentDriver;
  /** Where they are saved as well. */
  readonly lasting?: LastingPlace | undefined;
  /** A connection came, changed or went, or its server was asked. */
  readonly onChanged: () => void;
  /** Ends the questions to the servers when the service stops. They are asked again when it starts. */
  readonly stopped: AbortSignal;
}

const FormatSchema = z.enum(CONNECTION_FORMATS);
const SharedConnectionSchema = z.object({
  name: z.string(),
  address: z.string(),
  format: FormatSchema,
  models: z.array(z.string()),
  hasKey: z.boolean(),
  keyName: z.string().optional(),
  unchecked: z.object({ address: z.string(), format: FormatSchema.optional(), isKept: z.boolean().optional() }).optional(),
});
type SharedConnection = z.infer<typeof SharedConnectionSchema>;

const GONE = 'This connection is no longer there.';

/** Whether GoodVibes itself, the environment or one of the `saved` model servers has models or programs of this name. */
export const isOwnName = (id: string, saved?: readonly string[]): boolean => RESERVED_BUILTIN_PROVIDER_IDS.has(id)
  || DriverIdSchema.safeParse(id).success
  || localEndpoints(process.env, saved).some((endpoint) => endpoint.id === id);

/** Addresses, also in one text with commas between them, or entries that hold one. */
const SavedEndpointsSchema = z.union([
  z.string().transform((text) => text.split(',')),
  z.array(z.union([z.string(), z.object({ baseUrl: z.string() }).transform(({ baseUrl }) => baseUrl)]).catch('')),
]);

/** The model servers of one's own that are set in `providers.localEndpoints`. */
export function savedEndpoints(sink: Pick<EventSink, 'getSetting'>): readonly string[] {
  const saved = SavedEndpointsSchema.safeParse(sink.getSetting<unknown>('providers.localEndpoints', []));
  return saved.success ? saved.data : [];
}

function entryIn(path: string, id: string): ConnectionEntry {
  const entry = readConnectionFile(path).entries.find((one) => one.id === id);
  if (!entry) throw new Error(GONE);
  return entry;
}

/** Puts a connection into the file and its key into the store, and returns its id. */
async function writeTo(
  { path, secrets, isTaken }: ConnectionPlace,
  before: ConnectionEntry | undefined,
  change: ConnectionChange,
  typedKey?: string | null,
): Promise<string> {
  const key = typedKey?.trim();
  const { id, undo } = await writeConnection(path, { ...change, withoutKey: typedKey === null }, isTaken);
  const keyName = connectionKeyName(id);
  const keyBefore = secrets.get(keyName);
  try {
    // What is left of a connection that was taken out of the file by hand goes when its id is given again.
    await secrets.save({ [keyName]: key || (typedKey === null || !before ? null : undefined) });
    await nameStoredKey(path, id, (name) => secrets.has(name));
  } catch (error) {
    // What went wrong first is what the person has to know.
    if (secrets.get(keyName) !== keyBefore) await secrets.save({ [keyName]: keyBefore ?? null }).catch(() => {});
    await undo().catch(() => {});
    throw error;
  }
  return id;
}

/** Stores a connection as it was typed. Its server has yet to be asked. `kept`: what it was, when its address stays. */
export async function storeConnection(place: ConnectionPlace, input: ConnectionInput): Promise<{ readonly id: string; readonly kept: ConnectionEntry | undefined }> {
  const name = input.name.trim();
  const wrong = connectionNameProblem(name);
  if (wrong) throw new Error(wrong);
  const before = input.id === undefined ? undefined : entryIn(place.path, input.id);
  const typed = input.address.trim();
  const kept = before?.spec && before.address === typed && (input.format === undefined || input.format === before.format) ? before : undefined;
  const { address, format } = kept ?? uncheckedAddress(input);
  const unchecked = kept?.unchecked ?? { address: typed, ...(input.format ? { format: input.format } : {}), ...(kept ? { isKept: true } : {}) };
  return { id: await writeTo(place, before, { id: input.id, name, address, format, models: input.models, unchecked }, input.key), kept };
}

/** Removes a connection and its key, and says whether it could be used. */
export async function dropConnection({ path, secrets }: Omit<ConnectionPlace, 'isTaken'>, id: string): Promise<boolean> {
  const { spec } = entryIn(path, id);
  // While the store is locked nothing goes, so that no key stays behind.
  if (spec) await secrets.save({ [connectionKeyName(id)]: null });
  if (!await removeConnection(path, id)) throw new Error(GONE);
  return spec !== undefined;
}

export class Connections {
  /** The connections whose servers are being asked since they were saved. `done` never fails. */
  private readonly running = new Map<string, { readonly run: AbortController; readonly done: Promise<void> }>();
  /** Why the list of a connection could not be read then. */
  private readonly problems = new Map<string, Pick<ConnectionCheck, 'problem' | 'needsKey'> & { readonly foundAt: number }>();
  private lastChange: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ConnectionsOptions) {}

  /** Asks the servers that had not answered when the service last stopped. */
  start(): void {
    for (const entry of readConnectionFile(this.options.path).entries) void this.ask(entry);
  }

  /**
   * Its server answered when its models were read for the model picker, or when it was sent a message. If it had not
   * answered before, it is asked again: its address and format may be another than was guessed. Ends when that is known.
   */
  answered(id: string): Promise<void> {
    const running = this.running.get(id);
    if (running) return running.done;
    const entry = readConnectionFile(this.options.path).entries.find((one) => one.id === id);
    return entry ? this.ask(entry) : Promise.resolve();
  }

  async list(): Promise<ConnectionList> {
    const { entries, problem } = readConnectionFile(this.options.path);
    return { connections: await Promise.all(entries.map((entry) => this.shown(entry))), problem };
  }

  /** Reads the list of models of an address. Without a key it takes the one the connection has. */
  async check(question: ConnectionQuestion, signal?: AbortSignal): Promise<ConnectionCheck> {
    return namesOnly(await this.read(question, signal));
  }

  /** Stores it at once. Its server is asked afterwards: `Connection.check` says how that goes. */
  save(input: ConnectionInput): Promise<Connection> {
    return this.inTurn(async () => {
      const { path, native, lasting } = this.options;
      const { id, kept } = await storeConnection(this.options, input);
      // With another key its server may have other models.
      const known = kept && input.key === undefined ? native.connectionModels(kept.id)?.models.filter((model) => !kept.models.includes(model)) : undefined;
      this.forget(id);
      const entry = entryIn(path, id);
      native.connectionChanged(id, [...known ?? [], ...entry.models].map((model) => ({ id: model })));
      void this.ask(entry);
      this.options.onChanged();
      await lasting?.saveConnection(id, input);
      return this.shown(entry);
    });
  }

  /** Each change goes by what the one before it has left. */
  private inTurn<T>(change: () => Promise<T>): Promise<T> {
    const done = this.lastChange.then(change);
    this.lastChange = done.catch(() => {});
    return done;
  }

  async test(id: string, signal?: AbortSignal): Promise<ConnectionTest> {
    const { native } = this.options;
    const entry = entryIn(this.options.path, id);
    if (entry.problem !== undefined) return { works: false, message: entry.problem };
    const net = { ...native.connectionNet(), signal };
    let key: string | undefined;
    try {
      key = await native.connectionKey(id);
    } catch (error) {
      return { works: false, message: error instanceof Error ? error.message : String(error) };
    }
    signal?.throwIfAborted();
    const asked = uncheckedIn(entry) ?? entry;
    const checked = await checkConnection({ address: asked.address, format: asked.format, key }, net);
    const { address, format } = placeAfter(entry, checked);
    const tested = await this.tested({ address, format, key }, checked, entry.models, net);
    signal?.throwIfAborted();
    const now = readConnectionFile(this.options.path).entries.find((one) => one.id === id);
    // What was found out about the connection as it was before says nothing about it now.
    if (!now || now.address !== entry.address || now.format !== entry.format || this.running.has(id)) return tested;
    const isFirstAnswer = now.unchecked !== undefined && !checked.isUnanswered;
    if (isFirstAnswer) await this.inTurn(() => this.settle(entry, checked));
    else if (checked.models.length > 0) native.connectionChanged(id, [...checked.models, ...now.models.map((model) => ({ id: model }))]);
    if ((tested.works && this.problems.delete(id)) || isFirstAnswer) this.options.onChanged();
    return tested;
  }

  remove(id: string): Promise<void> {
    return this.inTurn(async () => {
      const { native, lasting, onChanged } = this.options;
      const wasUsable = await dropConnection(this.options, id);
      this.forget(id);
      if (wasUsable) native.connectionChanged(id);
      onChanged();
      await lasting?.removeConnection(id);
    });
  }

  /** The connections as the other machines of the group have them too. A server on this computer is not on the others. */
  shared(onPut: () => void): SharedList {
    const { path, native, secrets, isTaken, onChanged } = this.options;
    const isOnlyHere = ({ spec }: ConnectionEntry): boolean => !spec || isThisComputer(new URL(spec.defaultBaseUrl).hostname);
    const entries = (): ReadonlyMap<string, SharedConnection> => new Map(readConnectionFile(path).entries.flatMap((entry) => {
      const { id, name, address, format, keyName, models, unchecked } = entry;
      if (isOnlyHere(entry)) return [];
      return [[id, {
        name, address, format, models: [...models], hasKey: secrets.has(connectionKeyName(id)),
        ...(keyName === undefined ? {} : { keyName }), ...(unchecked ? { unchecked } : {}),
      }]];
    }));
    const isThere = (id: string): boolean => readConnectionFile(path).entries.some((entry) => entry.id === id);
    return {
      name: 'connections',
      all: entries,
      get: (id) => entries().get(id),
      put: (id, value) => this.inTurn(async () => {
        const { hasKey, ...connection } = SharedConnectionSchema.parse(value);
        if (!isThere(id) && isTaken(id)) return 'declined';
        if (hasKey && !secrets.has(connectionKeyName(id))) return 'later';
        await putConnection(path, id, connection);
        await nameStoredKey(path, id, (name) => secrets.has(name));
        this.forget(id);
        const entry = entryIn(path, id);
        native.connectionChanged(id, entry.models.map((model) => ({ id: model })));
        void this.ask(entry);
        onChanged();
        return 'put';
      }),
      remove: async (id) => { if (isThere(id)) await this.remove(id); },
      isOnlyHere: (id) => readConnectionFile(path).entries.some((entry) => entry.id === id && isOnlyHere(entry)),
      ofKey: (name) => (name.startsWith('provider.connection.')
        ? readConnectionFile(path).entries.find(({ id }) => connectionKeyName(id) === name)?.id : undefined),
      onPut,
    };
  }

  /** Whether it works as it was just found, in a sentence. */
  private async tested(
    connection: Parameters<typeof askConnection>[0],
    checked: CheckedConnection,
    [typed]: readonly string[],
    net: Parameters<typeof askConnection>[2],
  ): Promise<ConnectionTest> {
    const [listed] = checked.models;
    if (listed) {
      const refused = await listedProblem(connection, listed.id, net);
      return refused ? { works: false, message: refused } : { works: true, message: `It works. ${connectionCheckLine(namesOnly(checked))}` };
    }
    if (typed === undefined) return { works: false, message: connectionCheckLine(namesOnly(checked)) };
    const failed = await askConnection(connection, typed, net);
    return failed ? { works: false, message: failed } : { works: true, message: `It works. ${typed} answered.` };
  }

  /** Drops what is known, or is being found out, about a connection that changed or went. */
  private forget(id: string): void {
    this.running.get(id)?.run.abort();
    this.running.delete(id);
    this.problems.delete(id);
  }

  /** Asks the server of an entry that was saved for its models, and how its address has to be written. */
  private ask(entry: ConnectionEntry): Promise<void> {
    const { id, spec } = entry;
    const unchecked = uncheckedIn(entry);
    if (!spec || !unchecked) return Promise.resolve();
    const run = new AbortController();
    const signal = AbortSignal.any([run.signal, this.options.stopped]);
    const done = this.read({ id, address: unchecked.address, format: unchecked.format }, signal)
      .then((checked) => this.inTurn(async () => { if (!signal.aborted) await this.settle(entry, checked); }))
      .catch((error: unknown) => {
        if (!signal.aborted) this.problems.set(id, { problem: error instanceof Error ? error.message : String(error), foundAt: Date.now() });
      })
      .finally(() => {
        // Whoever changed it meanwhile has asked anew.
        if (signal.aborted) return;
        this.running.delete(id);
        this.options.onChanged();
      });
    this.running.set(id, { run, done });
    return done;
  }

  /** Takes over what the server of an entry said. */
  private async settle(asked: ConnectionEntry, checked: CheckedConnection): Promise<void> {
    const { id } = asked;
    const now = readConnectionFile(this.options.path).entries.find((one) => one.id === id);
    // It was changed in the file by hand meanwhile.
    if (!now?.spec || now.address !== asked.address || now.format !== asked.format) return;
    const { native } = this.options;
    const { problem, needsKey } = checked;
    // Without an answer it stays as it was typed, to be asked again, and what is known about its models stays too.
    if (!checked.isUnanswered) {
      const { address, format } = placeAfter(asked, checked);
      const isSame = address === now.address && format === now.format;
      const known = isSame && !needsKey ? native.connectionModels(id)?.models ?? [] : [];
      await writeTo(this.options, now, { id, name: now.name, address, format });
      native.connectionChanged(id, [...checked.models, ...[...problem === undefined ? [] : known, ...now.models].map((model) => ({ id: model }))], problem);
    }
    if (problem !== undefined) this.problems.set(id, { problem, needsKey, foundAt: Date.now() });
  }

  private async read({ id, address, format, key }: ConnectionQuestion, signal?: AbortSignal): Promise<CheckedConnection> {
    const { native } = this.options;
    const usable = key?.trim()
      ? await native.typedKey(key.trim())
      : key === undefined && id !== undefined ? await native.connectionKey(entryIn(this.options.path, id).id) : undefined;
    const checked = await checkConnection({ address, format, key: usable }, { ...native.connectionNet(), signal });
    signal?.throwIfAborted();
    return checked;
  }

  private async shown(entry: ConnectionEntry): Promise<Connection> {
    const { native } = this.options;
    const { id, name, address, format, keyName, models, problem } = entry;
    const known = native.connectionModels(id);
    const found = this.problems.get(id);
    const { isThere, hold } = native.connectionKeyState(id);
    return {
      id,
      name,
      address,
      format,
      key: this.keyOf(entry, isThere),
      keyName,
      hold,
      models,
      modelCount: known?.models.length,
      check: this.running.has(id)
        ? 'running'
        // Its list was read since then.
        : found && (known?.readAt ?? 0) <= found.foundAt ? { problem: found.problem, needsKey: found.needsKey } : undefined,
      problem,
    };
  }

  private keyOf({ id, keyName, spec }: ConnectionEntry, isThere: boolean): ConnectionKey {
    if (spec && this.options.secrets.has(connectionKeyName(id))) return 'stored';
    if (keyName === undefined) return 'none';
    return !spec || isThere ? 'variable' : 'missing';
  }
}

/** False when the address was changed in the file by hand since: what was typed before it no longer counts. */
function isAsSaved({ address, format }: ConnectionEntry, unchecked: UncheckedAddress): boolean {
  if (unchecked.isKept) return address === unchecked.address;
  try {
    const saved = uncheckedAddress(unchecked);
    return address === saved.address && format === saved.format;
  } catch {
    return false;
  }
}

/** How the address of an entry was typed, as long as its server has not answered. */
function uncheckedIn(entry: ConnectionEntry): UncheckedAddress | undefined {
  return entry.unchecked && isAsSaved(entry, entry.unchecked) ? entry.unchecked : undefined;
}

/** Where the messages of an entry go once its server has said this. */
function placeAfter(entry: ConnectionEntry, checked: CheckedConnection): Pick<ConnectionEntry, 'address' | 'format'> {
  const unchecked = uncheckedIn(entry);
  const isTaken = unchecked && !checked.isUnanswered && (checked.problem === undefined || !unchecked.isKept);
  return isTaken ? checked : entry;
}

function namesOnly({ models, ...check }: CheckedConnection): ConnectionCheck {
  return { ...check, models: models.map(({ id }) => id) };
}
