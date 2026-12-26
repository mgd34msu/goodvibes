/** The teams of a Linear workspace. Every issue belongs to one, and Linear takes only its internal ID for a new one. */
import { firstChars } from '@goodvibes/contracts';

export interface LinearTeam {
  readonly id: string;
  /** What the numbers of its issues begin with, such as ENG. */
  readonly key: string;
  readonly name: string;
}

const NAMED = 20;

const isSame = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export const teamLine = ({ name, key }: Pick<LinearTeam, 'name' | 'key'>): string => `${name} (${key})`;

function listOf(teams: readonly LinearTeam[]): string {
  const more = teams.length - NAMED;
  return [...teams.slice(0, NAMED).map(teamLine), ...(more > 0 ? [`${more} more`] : [])].join(', ');
}

/** The team with this key or name. The key goes first, because no two teams have the same one. */
export function teamCalled(teams: readonly LinearTeam[], asked: string): LinearTeam {
  const byKey = teams.find(({ key }) => isSame(key, asked));
  if (byKey) return byKey;
  const byName = teams.filter(({ name }) => isSame(name, asked));
  const [only] = byName;
  if (only && byName.length === 1) return only;
  const called = `"${firstChars(asked.trim(), 120)}"`;
  if (only) throw new Error(`More than one team at Linear is called ${called}. Name it by its key: ${listOf(byName)}.`);
  throw new Error(teams.length > 0
    ? `There is no team ${called} at Linear, or the token may not see it. There are: ${listOf(teams)}.`
    : 'Linear shows no team for this token.');
}
