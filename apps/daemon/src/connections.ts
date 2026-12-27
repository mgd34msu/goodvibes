/**
 * Connections: the proxies and model servers a person added. The entries are those of `providers.json`,
 * their keys are in the encrypted store, each for the server it was given for.
 */
import {
  connectionCheckLine,
  connectionNameProblem,
  isAtServerOf,
  type Connection,
  type ConnectionCheck,
  type ConnectionInput,
  type ConnectionKey,
  type ConnectionList,
  type ConnectionTest,
  type SecretChanges,
} from '@goodvibes/contracts';
import {
  askConnection,
  checkConnection,
  connectionKeyName,
  connectionKeyPart,
  connectionsAsNow,
  keyProblem,
  nameStoredKey,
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
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

export type ConnectionQuestion = Omit<ConnectionInput, 'name' | 'models'>;

export interface ConnectionsOptions {
  /** `providers.json`. */
  readonly path: string;
  readonly secrets: EncryptedSecretsStore;
  readonly native: NativeAgentDriver;
  /** Whether something other than a connection already has this name for its models. */
  readonly isTaken: (id: string) => boolean;
  /** A connection came, changed or went, or its server was asked. */
  readonly onChanged: () => void;
  /** Ends the questions to the servers when the service stops. They are asked again when it starts. */
  readonly stopped: AbortSignal;
}

const GONE = 'This connection is no longer there.';

export class Connections {
  /** Where the server of a connection sent on to when it was last asked: its key goes there too. */
  private readonly movedTo = new Map<string, string>();
  /** The connections whose servers are being asked since they were saved. */
  private readonly running = new Map<string, AbortController>();
  /** Why the list of a connection could not be read then. */
  private readonly problems = new Map<string, Pick<ConnectionCheck, 'problem' | 'needsKey'> & { readonly foundAt: number }>();

  constructor(private readonly options: ConnectionsOptions) {}

  /** Asks the servers that had not answered when the service last stopped. */
  start(): void {
    for (const entry of readConnectionFile(this.options.path).entries) this.ask(entry);
  }

  async list(): Promise<ConnectionList> {
    const { entries, problem } = readConnectionFile(this.options.path);
    return { connections: await Promise.all(entries.map((entry) => this.shown(entry))), problem };
  }

  /** Reads the list of models of an address. Without a key it takes the one the connection has for it. */
  async check(question: ConnectionQuestion, signal?: AbortSignal): Promise<ConnectionCheck> {
    return namesOnly(await this.read(question, signal));
  }

  /** Stores it at once. Its server is asked afterwards: `Connection.check` says how that goes. */
  async save(input: ConnectionInput): Promise<Connection> {
    const { path, native } = this.options;
    const name = input.name.trim();
    const wrong = connectionNameProblem(name);
    if (wrong) throw new Error(wrong);
    const before = input.id === undefined ? undefined : this.entry(input.id);
    const typed = input.address.trim();
    const kept = before?.spec && before.address === typed && (input.format === undefined || input.format === before.format) ? before : undefined;
    const { address, format } = kept ?? uncheckedAddress(input);
    const unchecked = kept?.unchecked ?? { address: typed, ...(input.format ? { format: input.format } : {}), ...(kept ? { isKept: true } : {}) };
    // With another key its server may have other models.
    const known = kept && input.key === undefined ? native.connectionModels(kept.id)?.models.filter((model) => !kept.models.includes(model)) : undefined;
    const id = this.write(before, { id: input.id, name, address, format, models: input.models, unchecked }, input.key);
    this.forget(id);
    const entry = readConnectionFile(path).entries.find((one) => one.id === id);
    if (!entry) throw new Error(GONE);
    native.connectionChanged(id, [...known ?? [], ...entry.models].map((model) => ({ id: model })));
    this.ask(entry);
    this.options.onChanged();
    return this.shown(entry);
  }

  async test(id: string, signal?: AbortSignal): Promise<ConnectionTest> {
    const { native } = this.options;
    const { address, format, models, problem } = this.entry(id);
    if (problem !== undefined) return { works: false, message: problem };
    const net = { ...native.connectionNet(), signal };
    let key: string | undefined;
    try {
      key = await native.connectionKey(id);
    } catch (error) {
      return { works: false, message: error instanceof Error ? error.message : String(error) };
    }
    signal?.throwIfAborted();
    const connection = { address, format, key };
    const checked = await checkConnection(connection, net);
    const tested = await this.tested(connection, checked, models, net);
    signal?.throwIfAborted();
    const now = readConnectionFile(this.options.path).entries.find((one) => one.id === id);
    // What was found out about the connection as it was before says nothing about it now.
    if (!now || now.address !== address || now.format !== format || this.running.has(id)) return tested;
    if (checked.models.length > 0) native.connectionChanged(id, [...checked.models, ...now.models.map((model) => ({ id: model }))]);
    if (tested.works && this.problems.delete(id)) this.options.onChanged();
    return tested;
  }

  remove(id: string): void {
    const { path, native, secrets, onChanged } = this.options;
    const { spec } = this.entry(id);
    // While the store is locked nothing goes, so that no key stays behind.
    if (spec) secrets.setAll(this.withoutKeys(id));
    if (!removeConnection(path, id)) throw new Error(GONE);
    this.forget(id);
    if (spec) native.connectionChanged(id);
    onChanged();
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
      const refused = await keyProblem(connection, listed.id, net);
      return refused ? { works: false, message: refused } : { works: true, message: `It works. ${connectionCheckLine(namesOnly(checked))}` };
    }
    if (typed === undefined) return { works: false, message: connectionCheckLine(namesOnly(checked)) };
    const failed = await askConnection(connection, typed, net);
    return failed ? { works: false, message: failed } : { works: true, message: `It works. ${typed} answered.` };
  }

  /** Drops what is known, or is being found out, about a connection that changed or went. */
  private forget(id: string): void {
    this.running.get(id)?.abort();
    this.running.delete(id);
    this.problems.delete(id);
    this.movedTo.delete(id);
  }

  /** Asks the server of an entry that was saved for its models, and how its address has to be written. */
  private ask(entry: ConnectionEntry): void {
    const { id, spec, unchecked } = entry;
    if (!spec || !unchecked || !isAsSaved(entry, unchecked)) return;
    const run = new AbortController();
    this.running.set(id, run);
    const signal = AbortSignal.any([run.signal, this.options.stopped]);
    void this.read({ id, address: unchecked.address, format: unchecked.format }, signal)
      .then((checked) => { if (!signal.aborted) this.settle(entry, checked); })
      .catch((error: unknown) => {
        if (!signal.aborted) this.problems.set(id, { problem: error instanceof Error ? error.message : String(error), foundAt: Date.now() });
      })
      .finally(() => {
        // Whoever changed it meanwhile has asked anew.
        if (signal.aborted) return;
        this.running.delete(id);
        this.options.onChanged();
      });
  }

  /** Takes over what the server of an entry said. */
  private settle(asked: ConnectionEntry, checked: CheckedConnection): void {
    const { id, unchecked } = asked;
    const now = readConnectionFile(this.options.path).entries.find((one) => one.id === id);
    // It was changed in the file by hand meanwhile.
    if (!now?.spec || now.address !== asked.address || now.format !== asked.format) return;
    const { native } = this.options;
    const { problem, needsKey } = checked;
    const { address, format } = problem !== undefined && unchecked?.isKept ? now : checked;
    const isSame = address === now.address && format === now.format;
    const known = isSame && !needsKey ? native.connectionModels(id)?.models ?? [] : [];
    this.write(now, { id, name: now.name, address, format });
    this.movedTo.delete(id);
    native.connectionChanged(id, [...checked.models, ...[...problem === undefined ? [] : known, ...now.models].map((model) => ({ id: model }))]);
    if (problem !== undefined) this.problems.set(id, { problem, needsKey, foundAt: Date.now() });
  }

  /** Puts a connection into the file and its key into the store, and returns its id. */
  private write(before: ConnectionEntry | undefined, change: ConnectionChange, typedKey?: string | null): string {
    const { path, secrets, isTaken } = this.options;
    const { address } = change;
    const key = typedKey?.trim();
    const isElsewhere = before?.spec !== undefined && !this.isAtItsServer(before, address);
    const putFileBack = connectionsAsNow(path);
    let putKeysBack: (() => void) | undefined;
    // A key that the file names belongs to the address too.
    const id = writeConnection(path, { ...change, withoutKey: typedKey === null || isElsewhere }, isTaken);
    try {
      const stays = typedKey !== null && !key && before?.spec && !isElsewhere && !secrets.has(connectionKeyName(id, address))
        ? secrets.get(connectionKeyName(id, before.address))
        : undefined;
      putKeysBack = secrets.setAll({
        // What is left of a connection that was taken out of the file by hand goes when its id is given again.
        ...(typedKey === null || !before ? this.withoutKeys(id) : {}),
        [`provider.connection.${connectionKeyPart(id, address)}`]: key || stays || (typedKey === null || !before ? null : undefined),
      });
      nameStoredKey(path, id, (keyName) => secrets.has(keyName));
    } catch (error) {
      for (const putBack of [putKeysBack, putFileBack]) {
        try {
          putBack?.();
        } catch {
          // What went wrong first is what the person has to know.
        }
      }
      throw error;
    }
    return id;
  }

  private async read({ id, address, format, key }: ConnectionQuestion, signal?: AbortSignal): Promise<CheckedConnection> {
    const { native } = this.options;
    const typed = key?.trim() ? await native.typedKey(key.trim()) : undefined;
    const own = key === undefined && id !== undefined ? this.entry(id) : undefined;
    let asked: string | undefined;
    const checked = await checkConnection({
      address,
      format,
      key: own ? (at) => {
        asked = at;
        return this.keyFor(own, at);
      } : typed,
    }, { ...native.connectionNet(), signal });
    signal?.throwIfAborted();
    if (own && asked !== undefined && this.isAtItsServer(own, asked) && !isAtServerOf(checked.address, asked)) this.movedTo.set(own.id, checked.address);
    return checked;
  }

  /** The key that was given for an address: the one that is used now, or one from when the connection had that address. */
  private async keyFor(entry: ConnectionEntry, address: string): Promise<string | undefined> {
    const { secrets, native } = this.options;
    if (this.isAtItsServer(entry, address)) return native.connectionKey(entry.id);
    const stored = entry.spec && secrets.get(connectionKeyName(entry.id, address));
    return stored ? native.typedKey(stored) : undefined;
  }

  private isAtItsServer({ id, address: own }: ConnectionEntry, address: string): boolean {
    return isAtServerOf(address, own) || isAtServerOf(address, this.movedTo.get(id));
  }

  /** What takes the keys of a connection out of the store. */
  private withoutKeys(id: string): SecretChanges {
    const names = connectionKeyName(id);
    return Object.fromEntries(this.options.secrets.list().flatMap(({ key }) => (key.startsWith(names) ? [[key, null]] : [])));
  }

  private entry(id: string): ConnectionEntry {
    const entry = readConnectionFile(this.options.path).entries.find((one) => one.id === id);
    if (!entry) throw new Error(GONE);
    return entry;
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

  private keyOf({ id, address, keyName, spec }: ConnectionEntry, isThere: boolean): ConnectionKey {
    if (spec && this.options.secrets.has(connectionKeyName(id, address))) return 'stored';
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

function namesOnly({ models, ...check }: CheckedConnection): ConnectionCheck {
  return { ...check, models: models.map(({ id }) => id) };
}
