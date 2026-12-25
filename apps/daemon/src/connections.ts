/**
 * Connections: the proxies and model servers a person added. The entries are those of `providers.json`,
 * their keys are in the encrypted store.
 */
import {
  connectionCheckLine,
  connectionNameProblem,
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

  /** Reads the list of models of an address. Without a key it takes the one the connection has. */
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
    const id = writeConnection(
      this.path,
      { id: input.id, name, address, format, models: input.models, withoutKey: input.key === null },
      this.isTaken,
    );
    try {
      if (key) this.secrets.set(`provider.connection.${connectionKeyPart(id)}`, key, 'daemon-needed');
      else if (input.key === null) this.secrets.delete(connectionKeyName(id));
    } catch (error) {
      if (!before) removeConnection(this.path, id);
      throw error;
    }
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
    const removed = removeConnection(this.path, id);
    if (!removed) throw new Error(GONE);
    if (!removed.spec) return;
    this.secrets.delete(connectionKeyName(id));
    this.native.connectionChanged(id);
  }

  private async read({ id, address, format, key }: ConnectionQuestion): Promise<CheckedConnection> {
    const used = key?.trim() ? await this.native.typedKey(key.trim())
      : key === undefined && id !== undefined ? await this.native.connectionKey(id) : undefined;
    return checkConnection({ address, format, key: used }, this.native.connectionNet());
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

  private async keyOf({ id, keyName, spec }: ConnectionEntry): Promise<ConnectionKey> {
    if (spec && this.secrets.has(connectionKeyName(id))) return 'stored';
    if (keyName === undefined) return 'none';
    return !spec || await this.native.connectionKey(id) ? 'variable' : 'missing';
  }
}

function namesOnly({ models, ...check }: CheckedConnection): ConnectionCheck {
  return { ...check, models: models.map(({ id }) => id) };
}
