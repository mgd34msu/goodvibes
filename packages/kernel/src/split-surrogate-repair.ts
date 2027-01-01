/** Gives back the texts that version 4.4.0 and earlier ones have stored wrong because of half a character in them. */
import { isUtf8 } from 'node:buffer';
import { Database } from 'bun:sqlite';
import type { MessagePart, SessionEvent } from '@goodvibes/contracts';
import { withoutHalves } from './surrogate-pair-guard.ts';

/** A text that comes back empty or with other characters, where it stands, and what it should be. */
export interface TornText {
  readonly table: string;
  readonly column: string;
  readonly rowid: number;
  readonly was: Uint8Array;
  readonly text: string;
}

const TO_MEND = 'texts_to_mend';

/** Reading every text takes about a second for 200 MB, so this only notes that it is to be done beside everything else. */
export function noteTextsToMend(db: Database): void {
  db.query('INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) SELECT ?, 1, ? WHERE EXISTS (SELECT 1 FROM sessions)').run(TO_MEND, Date.now());
}

export const hasTextsToMend = (db: Database): boolean => db.query('SELECT 1 FROM runtime_meta WHERE key = ? AND value_int = 1').get(TO_MEND) !== null;

/** Puts one text into its place at each step, unless another stands there by now. */
export function* mendTexts(db: Database, torn: readonly TornText[]): Generator<void> {
  for (const { table, column, rowid, was, text } of torn) {
    yield void db.query(`UPDATE OR IGNORE ${quoted(table)} SET ${quoted(column)} = ? WHERE rowid = ? AND CAST(${quoted(column)} AS BLOB) = ?`)
      .run(text, rowid, was);
  }
  // The row stays: one that is gone would be taken away again when the version before was used in between.
  db.query('UPDATE runtime_meta SET value_int = 0, updated_at = ? WHERE key = ?').run(Date.now(), TO_MEND);
}

/** The first half of a character, and the second one that SQLite was given with the next character: both are in what it made of them. */
const TORN_APART = /([\ud800-\udbff])([\ud800-\udbff])([\udc00-\udfff])/g;

/** What was written as well as `bytes` alone can tell; undefined when nothing is wrong with them. Ten bits are left of the character after a half. */
function mendedText(bytes: Uint8Array): string | undefined {
  if (isUtf8(bytes)) return undefined;
  const stored = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let text = '';
  let from = 0;
  for (let at = stored.indexOf(0xed); at >= 0; at = stored.indexOf(0xed, at + 1)) {
    const [, second = 0, third = 0] = stored.subarray(at, at + 3);
    if (second < 0xa0) continue;
    text += stored.toString('utf8', from, at) + String.fromCharCode(0xd000 | ((second & 0x3f) << 6) | (third & 0x3f));
    from = at + 3;
  }
  text += stored.toString('utf8', from);
  return withoutHalves(text.replace(TORN_APART, (all, first: string, second: string, next: string) => {
    const following = next.charCodeAt(0) & 0x3ff;
    // Otherwise it is a character of its own that comes after the half.
    if (following < 0x20 && following !== 0x0a) return all;
    return first + String.fromCharCode(second.charCodeAt(0) + 0x400, following);
  }));
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Every text that is stored wrong. The names of the columns with JSON say so, and JSON has a half in another form. */
export function tornTexts(db: Database): TornText[] {
  const torn: TornText[] = [];
  const contents = new Map<number, string>();
  const wasWritten = new WrittenTexts(db);
  const tables = db.query<{ table: string; columns: string }, []>(`
    SELECT t.name AS "table", json_group_array(c.name) AS columns FROM sqlite_master AS t JOIN pragma_table_info(t.name) AS c
    WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%' AND t.sql NOT LIKE 'CREATE VIRTUAL%' AND t.sql NOT LIKE '%WITHOUT ROWID%'
      AND c.type LIKE '%TEXT%' AND c.name NOT LIKE '%json%'
    GROUP BY t.name ORDER BY t.name <> 'sessions'
  `).all();
  for (const { table, columns: names } of tables) {
    const columns = JSON.parse(names) as string[];
    const bytesOf = (column: string): string => `CASE typeof(${quoted(column)}) WHEN 'text' THEN CAST(${quoted(column)} AS BLOB) END`;
    // Only what has this byte can have half a character in it.
    const rows = db.prepare<Record<string, Uint8Array | null> & { readonly at: number }, []>(`
      SELECT rowid AS at, ${columns.map((column, i) => `${bytesOf(column)} AS c${i}`).join(', ')} FROM ${quoted(table)}
      WHERE ${columns.map((column) => `INSTR(${bytesOf(column)}, X'ED') > 0`).join(' OR ')}
    `).iterate();
    for (const row of rows) {
      for (const [i, column] of columns.entries()) {
        const was = row[`c${i}`];
        const guess = was ? mendedText(was) : undefined;
        if (!was || guess === undefined) continue;
        const isMessage = table === 'messages' && column === 'content';
        const text = (isMessage && wasWritten.message(row.at, was)) || guess;
        if (isMessage) contents.set(row.at, text);
        torn.push({ table, column, rowid: row.at, was, text });
      }
    }
  }
  return [...torn, ...tornParts(db, contents, wasWritten)];
}

type TextPart = Extract<MessagePart, { kind: 'text' }>;

/** A reply was whole at its end, but what is shown of it was taken from the text that came back wrong until then. */
function tornParts(db: Database, contents: ReadonlyMap<number, string>, wasWritten: WrittenTexts): TornText[] {
  const replies = db.query<{ rowid: number; session_id: string; turn_id: string | null; content: string; parts_json: string }, []>(`
    SELECT rowid AS rowid, session_id, turn_id, content, parts_json FROM messages
    WHERE INSTR(parts_json, '"text":""') > 0 OR INSTR(parts_json, CHAR(65533, 65533, 65533)) > 0
  `).all();
  const isWrong = ({ text }: TextPart): boolean => text === '' || /\ufffd{3}[\u{10000}-\u{10ffff}]/u.test(text ?? '');
  return replies.flatMap(({ rowid, session_id: sessionId, turn_id: turnId, content, parts_json: json }) => {
    const parts = JSON.parse(json) as MessagePart[];
    const shown = parts.filter((part) => part.kind === 'text');
    if (!shown.some(isWrong)) return [];
    const written = turnId === null ? [] : wasWritten.shown(sessionId, turnId);
    const texts = new Map<MessagePart, TextPart>();
    if (written.length === shown.length) {
      let at = 0;
      const isAll = written.join('') === (contents.get(rowid) ?? content);
      for (const [i, part] of shown.entries()) {
        texts.set(part, { kind: 'text', at, ...(isAll ? {} : { text: written[i]! }) });
        at += written[i]!.length;
      }
    } else {
      // What came where is not known any more, so all of the reply stands where its last text was.
      texts.set(shown.at(-1)!, { kind: 'text', at: 0 });
    }
    const mended = parts.flatMap((part) => (part.kind === 'text' ? texts.get(part) ?? [] : part));
    return [{ table: 'messages', column: 'parts_json', rowid, was: Buffer.from(json), text: JSON.stringify(mended) }];
  });
}

/** What the events say of the texts. They have half a character as it was. */
class WrittenTexts {
  /** Makes of a half what the one that stored it has made of it. */
  private readonly tear = new Database(':memory:').query<{ bytes: Uint8Array }, [string]>('SELECT CAST(? AS BLOB) AS bytes');

  constructor(private readonly db: Database) {}

  /** The text of the message that is stored as `was`; undefined when its events are gone. */
  message(rowid: number, was: Uint8Array): string | undefined {
    const message = this.db.query<{ id: string; session_id: string; turn_id: string | null }, [number]>(
      'SELECT id, session_id, turn_id FROM messages WHERE rowid = ?',
    ).get(rowid);
    if (!message) return undefined;
    const { id, session_id: sessionId, turn_id: turnId } = message;
    const whole = this.db.query<{ content: string }, [string, string]>(`
      SELECT payload_json ->> '$.message.content' AS content FROM events
      WHERE session_id = ? AND type = 'message.upserted' AND payload_json ->> '$.message.id' = ? ORDER BY seq DESC LIMIT 1
    `).get(sessionId, id);
    // A reply was stored piece by piece, and at the end of it may stand why it ended.
    for (const pieces of [turnId === null ? [] : this.pieces(sessionId, turnId), whole ? [whole.content] : []]) {
      const written = Buffer.concat(pieces.map((piece) => (piece.isWellFormed() ? Buffer.from(piece) : this.tear.get(piece)!.bytes)));
      if (written.length === 0 || !written.equals(was.subarray(0, written.length))) continue;
      const rest = was.subarray(written.length);
      return withoutHalves(pieces.join('')) + (mendedText(rest) ?? Buffer.from(rest).toString());
    }
    return undefined;
  }

  private pieces(sessionId: string, turnId: string): string[] {
    return this.turn(sessionId, turnId).flatMap((event) => (event.type === 'turn.delta' ? [event.delta] : []));
  }

  /** The texts of a reply, each up to the thinking or the call after it; none when they are not all there any more. */
  shown(sessionId: string, turnId: string): string[] {
    const texts: string[] = [];
    let isOpen = false;
    for (const event of this.turn(sessionId, turnId)) {
      if (event.type === 'turn.delta') {
        const last = texts.length - 1;
        if (isOpen || (last >= 0 && !event.delta.trim())) texts[last] += event.delta;
        else if (event.delta.trim()) texts.push(event.delta);
        if (event.delta.trim()) isOpen = true;
      } else if (event.type === 'turn.tool_call' || (event.type === 'turn.thinking_delta' && event.delta.trim())) {
        isOpen = false;
      }
    }
    return texts.map(withoutHalves);
  }

  /** What came in a turn since it last began; nothing when a piece of its text is missing. */
  private turn(sessionId: string, turnId: string): SessionEvent[] {
    const events = this.db.query<{ payload_json: string }, [string, string]>(`
      SELECT payload_json FROM events
      WHERE session_id = ? AND type IN ('turn.started', 'turn.delta', 'turn.thinking_delta', 'turn.tool_call') AND payload_json ->> '$.turnId' = ?
      ORDER BY seq
    `).all(sessionId, turnId).map(({ payload_json: json }) => JSON.parse(json) as SessionEvent);
    const since = events.slice(events.findLastIndex((event) => event.type === 'turn.started') + 1);
    let chars = 0;
    for (const event of since) {
      if (event.type !== 'turn.delta') continue;
      if (event.offset !== chars) return [];
      chars += event.delta.length;
    }
    return since;
  }
}
