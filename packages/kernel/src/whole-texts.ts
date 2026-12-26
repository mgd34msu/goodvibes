import { isUtf8 } from 'node:buffer';
import type { Database } from 'bun:sqlite';
import type { MessagePart, SessionEvent } from '@goodvibes/contracts';

/**
 * A character such as an emoji has two halves in a text here. SQLite stores one half alone in a form in which the
 * whole text comes back empty when it is short, and with other characters when it is long.
 */

const withoutHalves = (text: string): string => (text.isWellFormed() ? text : text.replace(/\p{Surrogate}/gu, ''));

const storable = (value: unknown): unknown => (typeof value === 'string' ? withoutHalves(value) : value);

function withWholeTexts<Args extends unknown[], Result>(run: (...args: Args) => Result): (...args: Args) => Result {
  return (...args) => run(...(args.map(storable) as Args));
}

/** Has everything that is given to `db` from now on stored without halves that a cut has left, so that the rest of the text stays. */
export function keepTextsWhole(db: Database): Database {
  const prepare = db.prepare.bind(db);
  // `query` comes through here as well.
  db.prepare = ((...args: Parameters<typeof prepare>) => {
    const statement = prepare(...args);
    if (statement.paramsCount === 0) return statement;
    statement.run = withWholeTexts(statement.run.bind(statement));
    statement.get = withWholeTexts(statement.get.bind(statement));
    statement.all = withWholeTexts(statement.all.bind(statement));
    statement.values = withWholeTexts(statement.values.bind(statement));
    statement.iterate = withWholeTexts(statement.iterate.bind(statement));
    return statement;
  }) as typeof db.prepare;
  return db;
}

/** Whether a text ends with the first half of a character, so that the other half may follow. */
export const endsInHalf = (text: string): boolean => (text.charCodeAt(text.length - 1) & 0xfc00) === 0xd800;

/** The first half of a character, and the second one that SQLite was given with the next character: both are in what it made of them. */
const TORN_APART = /([\ud800-\udbff])([\ud800-\udbff])([\udc00-\udfff])/g;

/** The text that version 4.4.0 and earlier ones have stored as `bytes`; undefined when nothing is wrong with it. */
export function mendedText(bytes: Uint8Array): string | undefined {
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

/** Gives the texts back that came back empty or with other characters because of half a character, in every table. */
export function mendTexts(db: Database): void {
  const columns = db.query<{ table: string; column: string }, []>(`
    SELECT t.name AS "table", c.name AS "column" FROM sqlite_master AS t JOIN pragma_table_info(t.name) AS c
    WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%' AND t.sql NOT LIKE 'CREATE VIRTUAL%' AND t.sql NOT LIKE '%WITHOUT ROWID%'
      AND c.type LIKE '%TEXT%' AND c.name NOT LIKE '%json%'
  `).all();
  for (const { table, column } of columns) {
    const mended: Array<readonly [text: string, id: number]> = [];
    // Only what has this byte can have half a character in it.
    const rows = db.prepare<{ id: number; bytes: Uint8Array }, []>(`
      SELECT rowid AS id, CAST(${quoted(column)} AS BLOB) AS bytes FROM ${quoted(table)}
      WHERE typeof(${quoted(column)}) = 'text' AND INSTR(CAST(${quoted(column)} AS BLOB), X'ED') > 0
    `).iterate();
    for (const { id, bytes } of rows) {
      const text = mendedText(bytes);
      if (text !== undefined) mended.push([text, id]);
    }
    for (const [text, id] of mended) db.query(`UPDATE OR IGNORE ${quoted(table)} SET ${quoted(column)} = ? WHERE rowid = ?`).run(text, id);
  }
  mendShownParts(db);
}

type TextPart = Extract<MessagePart, { kind: 'text' }>;

/** A reply was whole at its end, but what is shown of it was taken from the text that came back wrong until then. */
function mendShownParts(db: Database): void {
  const replies = db.query<{ id: string; session_id: string; turn_id: string | null; content: string; parts_json: string }, []>(`
    SELECT id, session_id, turn_id, content, parts_json FROM messages
    WHERE INSTR(parts_json, '"text":""') > 0 OR INSTR(parts_json, CHAR(65533, 65533, 65533)) > 0
  `).all();
  const isWrong = ({ text }: TextPart): boolean => text === '' || /\ufffd{3}[\u{10000}-\u{10ffff}]/u.test(text ?? '');
  for (const { id, session_id: sessionId, turn_id: turnId, content, parts_json: json } of replies) {
    const parts = JSON.parse(json) as MessagePart[];
    const shown = parts.filter((part) => part.kind === 'text');
    if (!shown.some(isWrong)) continue;
    const written = turnId === null ? [] : writtenTexts(db, sessionId, turnId);
    const texts = new Map<MessagePart, TextPart>();
    if (written.length === shown.length) {
      let at = 0;
      const isAll = written.join('') === content;
      for (const [i, part] of shown.entries()) {
        texts.set(part, { kind: 'text', at, ...(isAll ? {} : { text: written[i]! }) });
        at += written[i]!.length;
      }
    } else {
      // What came where is not known any more, so all of the reply stands where its last text was.
      texts.set(shown.at(-1)!, { kind: 'text', at: 0 });
    }
    const mended = parts.flatMap((part) => (part.kind === 'text' ? texts.get(part) ?? [] : part));
    db.query('UPDATE messages SET parts_json = ? WHERE id = ?').run(JSON.stringify(mended), id);
  }
}

/** The texts of a turn, each up to the thinking or the call after it, from the events; none when they are not all there any more. */
function writtenTexts(db: Database, sessionId: string, turnId: string): string[] {
  const events = db.query<{ payload_json: string }, [string, string]>(`
    SELECT payload_json FROM events
    WHERE session_id = ? AND type IN ('turn.started', 'turn.delta', 'turn.thinking_delta', 'turn.tool_call') AND json_extract(payload_json, '$.turnId') = ?
    ORDER BY seq
  `).all(sessionId, turnId);
  let texts: string[] = [];
  let chars = 0;
  let isOpen = false;
  for (const { payload_json: json } of events) {
    const event = JSON.parse(json) as SessionEvent;
    if (event.type === 'turn.started') {
      texts = [];
      chars = 0;
      isOpen = false;
    } else if (event.type === 'turn.delta') {
      if (event.offset !== chars) return [];
      chars += event.delta.length;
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
