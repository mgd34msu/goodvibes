import type { Database } from 'bun:sqlite';

/**
 * A character such as an emoji has two halves in a text here. SQLite stores one half alone in a form in which the
 * whole text comes back empty when it is short, and with other characters when it is long.
 */

export const withoutHalves = (text: string): string => (text.isWellFormed() ? text : text.replace(/\p{Surrogate}/gu, ''));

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
