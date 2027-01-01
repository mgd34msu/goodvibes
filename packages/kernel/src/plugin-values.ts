import type { Database } from 'bun:sqlite';
import { freeSpaceIn, freeText, isDiskFull, rest, sizeText, STEP_MS } from '@goodvibes/sandbox';
import type { StepwiseWrites } from './incremental-writes.ts';
import { SPACE_LEFT_BYTES } from './disk-spill-queue.ts';

const MAX_KEY_CHARS = 256;

/** A value as JSON. A large one comes and goes as its UTF-8 bytes, and is stored and read in pieces. */
export type PluginValue = string | Uint8Array<ArrayBuffer>;

/** Called before so many bytes are read for a plugin. Throws when it has no room for them. */
export type TakeRoom = (bytes: number) => void;

/** What plugins keep with `api.storage`, each for itself. */
export interface PluginValueStore {
  get(pluginId: string, key: string, takeRoom?: TakeRoom): Promise<PluginValue | undefined>;
  set(pluginId: string, key: string, value: PluginValue): Promise<void>;
  /** False when there was none. */
  delete(pluginId: string, key: string): Promise<boolean>;
  /** The keys in their order. */
  list(pluginId: string, prefix?: string, takeRoom?: TakeRoom): Promise<string[]>;
  clear(pluginId: string): Promise<void>;
}

/** One takes 1 to 3 ms to write. */
const PIECE_BYTES = 256 * 1024;
const KEYS_AT_ONCE = 1_000;
/** While less than this is written, it is not looked again how much room the disk has. */
const LOOK_AFTER_BYTES = 1024 * 1024;
/** Up to this size, a value can be changed while the disk is nearly full. */
const SMALL_BYTES = 4096;

/** In the place of a key: all of a plugin's. */
const ALL = '';

function pluginIdOf(pluginId: string): string {
  const trimmed = typeof pluginId === 'string' ? pluginId.trim() : '';
  if (!trimmed || trimmed.length > 128 || /[\0\r\n]/.test(trimmed)) {
    throw new Error('Plugin storage requires a valid non-empty pluginId (<= 128 chars)');
  }
  return trimmed;
}

function assertKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_CHARS || key.includes('\0')) {
    throw new Error(`Plugin storage key must be a non-empty string <= ${MAX_KEY_CHARS} chars without NUL bytes`);
  }
}

/**
 * The values of all plugins, in the database. Small ones are written and read at once. A large one goes in pieces with
 * other work between them, and takes the place of the one before in one step at its end. What is asked for a key
 * is done in the order in which it came.
 */
export class PluginValues implements PluginValueStore {
  /** What is still under way, by plugin and key. */
  private readonly underWay = new Map<string, Map<string, Promise<unknown>>>();
  private nextValueId: number;
  private writtenSinceLook = LOOK_AFTER_BYTES;

  constructor(
    private readonly db: Database,
    private readonly stepwise: StepwiseWrites,
    /** The folder of the database, when it is on a disk. */
    private readonly folder: string | undefined,
    private readonly isClosed: () => boolean,
  ) {
    const last = db.query<{ id: number | null }, []>('SELECT MAX(value_id) AS id FROM plugin_kv_pieces').get()?.id;
    this.nextValueId = (last ?? 0) + 1;
    if (last != null) void this.dropLeftPieces().catch(() => {});
  }

  async get(pluginId: string, key: string, takeRoom?: TakeRoom): Promise<PluginValue | undefined> {
    if (this.isClosed()) return undefined;
    const id = pluginIdOf(pluginId);
    assertKey(key);
    return this.inTurn<PluginValue | undefined>(id, key, () => {
      const row = this.db.query<{ value_json: string; size_bytes: number; value_id: number | null }, [string, string]>(
        'SELECT value_json, size_bytes, value_id FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?',
      ).get(id, key);
      if (!row) return undefined;
      takeRoom?.(row.size_bytes);
      return row.value_id === null ? row.value_json : this.readPieces(key, row.value_id, row.size_bytes);
    });
  }

  async set(pluginId: string, key: string, value: PluginValue): Promise<void> {
    this.assertOpen();
    const id = pluginIdOf(pluginId);
    assertKey(key);
    const bytes = typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
    await this.inTurn(id, key, async () => {
      this.assertOpen();
      this.assertRoom(id, key, bytes);
      try {
        const before = typeof value === 'string'
          ? this.stepwise.runSmall(bytes, () => this.putRow({ id, key, json: value, bytes, valueId: null }))
          : await this.writePieces(value, (valueId) => this.putRow({ id, key, json: '', bytes, valueId }));
        if (before !== null) this.dropLater(before);
      } catch (err) {
        throw isDiskFull(err) ? new Error(`The value for "${key}" could not be stored, as the disk is full.`) : err;
      }
    });
  }

  async delete(pluginId: string, key: string): Promise<boolean> {
    if (this.isClosed()) return false;
    const id = pluginIdOf(pluginId);
    assertKey(key);
    return this.inTurn(id, key, () => {
      const gone = this.stepwise.runSmall(0, () => this.db.query<{ value_id: number | null }, [string, string]>(
        'DELETE FROM plugin_kv_storage WHERE plugin_id = ? AND key = ? RETURNING value_id',
      ).get(id, key));
      if (gone?.value_id != null) this.dropLater(gone.value_id);
      return gone !== null;
    });
  }

  async list(pluginId: string, prefix = '', takeRoom?: TakeRoom): Promise<string[]> {
    if (this.isClosed()) return [];
    const id = pluginIdOf(pluginId);
    if (typeof prefix !== 'string' || prefix.includes('\0') || prefix.length > MAX_KEY_CHARS) {
      throw new Error(`Plugin storage key prefix must be a string <= ${MAX_KEY_CHARS} chars without NUL bytes`);
    }
    return this.inTurn(id, ALL, async () => {
      const page = this.db.query<{ key: string }, [string, string, number]>(
        'SELECT key FROM plugin_kv_storage WHERE plugin_id = ? AND key > ? ORDER BY key LIMIT ?',
      );
      // The keys with the prefix stand together, right behind it. One can be the prefix itself.
      const keys: string[] = prefix !== '' && this.has(id, prefix) ? [prefix] : [];
      for (let after = prefix, until = performance.now() + STEP_MS; ;) {
        const rows = page.all(id, after, KEYS_AT_ONCE);
        const found = rows.map(({ key }) => key).filter((key) => key.startsWith(prefix));
        takeRoom?.(found.reduce((sum, key) => sum + 2 * key.length, 0));
        for (const key of found) keys.push(key);
        if (found.length < KEYS_AT_ONCE) return keys;
        after = found.at(-1)!;
        if (performance.now() < until) continue;
        await rest();
        this.assertOpen();
        until = performance.now() + STEP_MS;
      }
    });
  }

  async clear(pluginId: string): Promise<void> {
    if (this.isClosed()) return;
    const id = pluginIdOf(pluginId);
    await this.inTurn(id, ALL, () => {
      const { db } = this;
      const large = db.query<{ value_id: number }, [string]>(
        'SELECT value_id FROM plugin_kv_storage WHERE plugin_id = ? AND value_id IS NOT NULL',
      ).all(id);
      const dropSome = db.query('DELETE FROM plugin_kv_storage WHERE rowid IN (SELECT rowid FROM plugin_kv_storage WHERE plugin_id = ? LIMIT 100)');
      const dropPieces = this.dropPieces.bind(this);
      return this.stepwise.run((function* () {
        while (dropSome.run(id).changes > 0) yield;
        for (const { value_id: valueId } of large) yield* dropPieces(valueId);
      })());
    });
  }

  private assertOpen(): void {
    if (this.isClosed()) throw new Error('GoodVibes is stopping.');
  }

  private has(id: string, key: string): boolean {
    return this.db.query('SELECT 1 FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?').get(id, key) !== null;
  }

  /** Does what is asked for a key, or for all of a plugin's, when what was asked for it before is done: at once if there is nothing. */
  private async inTurn<T>(id: string, key: string, work: () => T | Promise<T>): Promise<T> {
    let own = this.underWay.get(id);
    const before = key === ALL ? [...(own?.values() ?? [])] : [own?.get(ALL), own?.get(key)].filter((one) => one !== undefined);
    const done = before.length === 0 ? work() : Promise.all(before).then(work);
    if (!(done instanceof Promise)) return done;
    if (!own) this.underWay.set(id, own = new Map<string, Promise<unknown>>());
    const over = done.then(() => {}, () => {}).then(() => {
      if (own.get(key) === over) own.delete(key);
      if (own.size === 0 && this.underWay.get(id) === own) this.underWay.delete(id);
    });
    own.set(key, over);
    return done;
  }

  private assertRoom(id: string, key: string, bytes: number): void {
    this.writtenSinceLook += bytes;
    if (this.folder === undefined || this.writtenSinceLook < LOOK_AFTER_BYTES) return;
    this.writtenSinceLook = 0;
    // It is written into SQLite's log first, and from there into the database.
    const free = freeSpaceIn(this.folder);
    if (free === undefined || free >= SPACE_LEFT_BYTES + 2 * bytes) return;
    this.writtenSinceLook = LOOK_AFTER_BYTES;
    // It takes the room of the one before.
    if (bytes <= SMALL_BYTES && this.has(id, key)) return;
    throw new Error(
      `The value for "${key}" is not stored, as the disk has not enough room: ${freeText(free)} are free, and ${sizeText(SPACE_LEFT_BYTES)} of it stay free.`,
    );
  }

  /** Gives the pieces of the value before, which nothing leads to any more once this is written. */
  private putRow({ id, key, json, bytes, valueId }: {
    readonly id: string;
    readonly key: string;
    readonly json: string;
    readonly bytes: number;
    readonly valueId: number | null;
  }): number | null {
    const before = this.db.query<{ value_id: number | null }, [string, string]>(
      'SELECT value_id FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?',
    ).get(id, key)?.value_id;
    this.db.query(
      `INSERT INTO plugin_kv_storage (plugin_id, key, value_json, size_bytes, updated_at, value_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(plugin_id, key) DO UPDATE SET
         value_json = excluded.value_json,
         size_bytes = excluded.size_bytes,
         updated_at = excluded.updated_at,
         value_id = excluded.value_id`,
    ).run(id, key, json, bytes, Date.now(), valueId);
    return before ?? null;
  }

  /** `putRow` belongs to the last step. Without it, the value is not there. */
  private async writePieces(value: Uint8Array, putRow: (valueId: number) => number | null): Promise<number | null> {
    const valueId = this.nextValueId;
    this.nextValueId += 1;
    const add = this.db.query('INSERT INTO plugin_kv_pieces (value_id, seq, body) VALUES (?, ?, ?)');
    let before = null as number | null;
    try {
      await this.stepwise.run((function* () {
        for (let seq = 0, at = 0; at < value.byteLength; seq += 1, at += PIECE_BYTES) {
          add.run(valueId, seq, value.subarray(at, at + PIECE_BYTES));
          yield;
        }
        before = putRow(valueId);
      })());
    } catch (err) {
      this.dropLater(valueId);
      throw err;
    }
    return before;
  }

  private async readPieces(key: string, valueId: number, bytes: number): Promise<Uint8Array<ArrayBuffer>> {
    const value = new Uint8Array(bytes);
    const pieceAt = this.db.query<{ body: Uint8Array }, [number, number]>('SELECT body FROM plugin_kv_pieces WHERE value_id = ? AND seq = ?');
    for (let seq = 0, at = 0, until = performance.now() + STEP_MS; at < bytes; seq += 1) {
      if (performance.now() >= until) {
        await rest();
        this.assertOpen();
        until = performance.now() + STEP_MS;
      }
      const body = pieceAt.get(valueId, seq)?.body;
      if (!body || at + body.byteLength > bytes) throw new Error(`The value for "${key}" can't be read: a part of it is missing in the database.`);
      value.set(body, at);
      at += body.byteLength;
    }
    return value;
  }

  private* dropPieces(valueId: number): Generator<void> {
    const dropOne = this.db.query('DELETE FROM plugin_kv_pieces WHERE rowid = (SELECT rowid FROM plugin_kv_pieces WHERE value_id = ? LIMIT 1)');
    while (dropOne.run(valueId).changes > 0) yield;
  }

  /** What a stop leaves of it goes at the next start. */
  private dropLater(valueId: number): void {
    void this.stepwise.run(this.dropPieces(valueId)).catch(() => {});
  }

  /** Those of values that were not written to their end, or have no row any more. */
  private async dropLeftPieces(): Promise<void> {
    const below = this.nextValueId;
    const next = this.db.query<{ id: number | null }, [number, number]>('SELECT MIN(value_id) AS id FROM plugin_kv_pieces WHERE value_id > ? AND value_id < ?');
    const isUsed = this.db.query('SELECT 1 FROM plugin_kv_storage WHERE value_id = ?');
    const dropPieces = this.dropPieces.bind(this);
    await this.stepwise.run((function* () {
      for (let id = next.get(0, below)?.id; id != null; id = next.get(id, below)?.id) {
        if (isUsed.get(id) === null) yield* dropPieces(id);
        yield;
      }
    })());
  }
}
