import type { Database } from 'bun:sqlite';

/** Blanks, comments and lone semicolons, which SQLite does not take for a statement. */
const NO_STATEMENT = /^(?:[\s;]+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))+/;

/** What a statement does and to which table, without any value from it. */
const beginningOf = (statement: string): string =>
  (/^[\w\s".]+?(?=\s+(?:AS|BEGIN|SELECT|SET|VALUES|WHERE)\b|[^\w\s".]|$)/i.exec(statement)?.[0] ?? '').replace(/\s+/g, ' ').trim();

/**
 * Runs the statements of a text one after the other, up to the first that fails, and throws its error with the
 * beginning of that statement in it. Bun's `exec` and `run` only report the error of the last one: when an earlier one
 * fails because of what is in the database, a full disk or somebody else's lock, they go on as if it had run.
 */
export function runStatements(db: Database, text: string): void {
  for (let rest = text.replace(NO_STATEMENT, ''); rest !== '';) {
    let statement: ReturnType<Database['prepare']> | undefined;
    let sql = rest;
    try {
      statement = db.prepare(rest);
      // SQLite says itself where the first one ends.
      sql = statement.toString();
      if (!rest.startsWith(sql)) throw new Error('SQLite did not say where the statement ends');
      statement.run();
    } catch (err) {
      if (err instanceof Error) err.message += ` (in ${beginningOf(rest)})`;
      throw err;
    } finally {
      statement?.finalize();
    }
    rest = rest.slice(sql.length).replace(NO_STATEMENT, '');
  }
}
