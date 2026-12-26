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
  type SavedConnection,
} from '@goodvibes/contracts';
import {
  askConnection,
  checkConnection,
  connectionKeyName,
  connectionKeyPart,
  keyProblem,
  nameStoredKey,
  readConnectionFile,
  removeConnection,
  writeConnection,
  type CheckedConnection,
  type ConnectionEntry,
  type NativeAgentDriver,
} from '@goodvibes/driver-native';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

export type ConnectionQuestion = Omit<ConnectionInput, 'name' | 'models'>;

const GONE = 'This connection is no longer there.';

export class Connections {
  /** Where the server of a connection sent on to when it was last asked: its key goes there too. */
  private readonly movedTo = new Map<string, string>();

  constructor(
    private readonly path: string,
    private readonly secrets: EncryptedSecretsStore,
    private readonly native: NativeAgentDriver,
    /** Whether something other than a connection already has this name for its models. */
    private readonly isTaken: (id: string) => boolean,
  ) {}

  async list(): Promise<ConnectionList> {
    const { entries, problem } = readConnectionFile(this.path);
    return { connections: await Promise.all(entries.map((entry) => this.shown(entry))), problem };
  }

  /** Reads the list of models of an address. Without a key it takes the one the connection has for it. */
  async check(question: ConnectionQuestion): Promise<ConnectionCheck> {
    return namesOnly(await this.read(question));
  }

  /** Works whether the address answers or not; the check says how it went. */
  async save(input: ConnectionInput): Promise<SavedConnection> {
    const name = input.name.trim();
    const wrong = connectionNameProblem(name);
    if (wrong) throw new Error(wrong);
    const before = input.id === undefined ? undefined : this.entry(input.id);
    const checked = await this.read(input);
    // What a silent server can't tell stays as it was.
    const isUnknown = checked.problem !== undefined && before?.spec !== undefined && before.address === input.address.trim()
      && (input.format === undefined || input.format === before.format);
    const { address, format } = isUnknown ? before : checked;
    const key = input.key?.trim();
    const isElsewhere = before?.spec !== undefined && !this.isAtItsServer(before, address);
    const id = writeConnection(
      this.path,
      // A key that the file names belongs to the address too.
      { id: input.id, name, address, format, models: input.models, withoutKey: input.key === null || isElsewhere },
      this.isTaken,
    );
    try {
      // What is left of a connection that was taken out of the file by hand goes when its id is given again.
      if (input.key === null || !before) this.deleteKeys(id);
      const stays = !key && before?.spec && !isElsewhere && !this.secrets.has(connectionKeyName(id, address))
        ? this.secrets.get(connectionKeyName(id, before.address))
        : undefined;
      const value = key || stays;
      if (value) this.secrets.set(`provider.connection.${connectionKeyPart(id, address)}`, value, 'daemon-needed');
      nameStoredKey(this.path, id, (keyName) => this.secrets.has(keyName));
    } catch (error) {
      if (!before) removeConnection(this.path, id);
      throw error;
    }
    this.movedTo.delete(id);
    const entry = this.entry(id);
    this.native.connectionChanged(id, [...checked.models, ...entry.models.map((model) => ({ id: model }))]);
    return { connection: await this.shown(entry), check: { ...namesOnly(checked), address, format } };
  }

  async test(id: string): Promise<ConnectionTest> {
    const entry = this.entry(id);
    const { address, format, models, problem } = entry;
    if (problem !== undefined) return { works: false, message: problem };
    const net = this.native.connectionNet();
    const connection = { address, format, key: await this.native.connectionKey(id) };
    const checked = await checkConnection(connection, net);
    if (checked.models.length > 0) {
      this.native.connectionChanged(id, [...checked.models, ...models.map((model) => ({ id: model }))]);
      const refused = await keyProblem(connection, checked.models[0]!.id, net);
      return refused ? { works: false, message: refused } : { works: true, message: `It works. ${connectionCheckLine(namesOnly(checked))}` };
    }
    const [model] = models;
    if (model === undefined) return { works: false, message: connectionCheckLine(namesOnly(checked)) };
    const failed = await askConnection(connection, model, net);
    return failed ? { works: false, message: failed } : { works: true, message: `It works. ${model} answered.` };
  }

  remove(id: string): void {
    const { spec } = this.entry(id);
    // While the store is locked nothing goes, so that no key stays behind.
    if (spec) this.deleteKeys(id);
    if (!removeConnection(this.path, id)) throw new Error(GONE);
    if (spec) this.native.connectionChanged(id);
  }

  private async read({ id, address, format, key }: ConnectionQuestion): Promise<CheckedConnection> {
    const typed = key?.trim() ? await this.native.typedKey(key.trim()) : undefined;
    const own = key === undefined && id !== undefined ? this.entry(id) : undefined;
    let asked: string | undefined;
    const checked = await checkConnection({
      address,
      format,
      key: own ? (at) => {
        asked = at;
        return this.keyFor(own, at);
      } : typed,
    }, this.native.connectionNet());
    if (own && asked !== undefined && this.isAtItsServer(own, asked) && !isAtServerOf(checked.address, asked)) this.movedTo.set(own.id, checked.address);
    return checked;
  }

  /** The key that was given for an address: the one that is used now, or one from when the connection had that address. */
  private async keyFor(entry: ConnectionEntry, address: string): Promise<string | undefined> {
    if (this.isAtItsServer(entry, address)) return this.native.connectionKey(entry.id);
    const stored = entry.spec && this.secrets.get(connectionKeyName(entry.id, address));
    return stored ? this.native.typedKey(stored) : undefined;
  }

  private isAtItsServer({ id, address: own }: ConnectionEntry, address: string): boolean {
    return isAtServerOf(address, own) || isAtServerOf(address, this.movedTo.get(id));
  }

  private deleteKeys(id: string): void {
    const names = connectionKeyName(id);
    for (const { key } of this.secrets.list()) if (key.startsWith(names)) this.secrets.delete(key);
  }

  private entry(id: string): ConnectionEntry {
    const entry = readConnectionFile(this.path).entries.find((one) => one.id === id);
    if (!entry) throw new Error(GONE);
    return entry;
  }

  private async shown(entry: ConnectionEntry): Promise<Connection> {
    const { id, name, address, format, keyName, models, problem } = entry;
    return { id, name, address, format, key: await this.keyOf(entry), keyName, hold: this.native.keyHold(id), models, problem };
  }

  private async keyOf({ id, address, keyName, spec }: ConnectionEntry): Promise<ConnectionKey> {
    if (spec && this.secrets.has(connectionKeyName(id, address))) return 'stored';
    if (keyName === undefined) return 'none';
    return !spec || await this.native.connectionKey(id) ? 'variable' : 'missing';
  }
}

function namesOnly({ models, ...check }: CheckedConnection): ConnectionCheck {
  return { ...check, models: models.map(({ id }) => id) };
}
