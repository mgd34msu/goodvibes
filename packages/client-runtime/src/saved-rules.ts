/** A saved permission rule in plain words. */
export interface SavedRule {
  readonly scope: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  /** What an answer on a card covers, in the words of the card. */
  readonly covers?: string | undefined;
  /** The address of the only SSH host it counts for. `covers` has what the person calls it. */
  readonly host?: string | undefined;
}

export const RULE_SCOPES: Readonly<Record<string, string>> = {
  workspace: 'in one project',
  always: 'everywhere',
  session: 'in one chat',
};

/** Which uses of the tool the rule is about, and where it counts. */
export function ruleLine({ scope, commandPrefix, pathPrefix, covers, host }: SavedRule): string {
  if (host !== undefined) return `${covers}, ${scope === 'always' ? 'in every project' : RULE_SCOPES[scope] ?? scope}`;
  const what = [
    commandPrefix ? `commands that start with "${commandPrefix}"` : '',
    pathPrefix ? `files under ${pathPrefix}` : '',
  ].filter(Boolean).join(', ') || covers || 'every use';
  return `${what}, ${RULE_SCOPES[scope] ?? scope}`;
}
