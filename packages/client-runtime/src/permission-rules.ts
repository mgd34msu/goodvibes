/** A saved permission rule in plain words. */
export interface SavedRule {
  readonly scope: string;
  /** The folder of the project it counts in. */
  readonly workspaceRoot?: string | undefined;
  /** The chat it counts in. */
  readonly sessionId?: string | undefined;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  /** What an answer on a card covers, in the words of the card. */
  readonly covers?: string | undefined;
  /** The address of the only SSH host it counts for. `covers` has what the person calls it. */
  readonly host?: string | undefined;
  /** That it never counts, or only at High, and why, in whole sentences. */
  readonly remark?: string | undefined;
}

/** What the service answers when a rule was saved. */
export interface SavedRules<T extends SavedRule> {
  readonly rules: T[];
  readonly saved?: T | undefined;
}

/** What an app knows of projects and chats, to call them by their names. */
export interface KnownPlaces {
  readonly projects: readonly { readonly id: string; readonly path: string; readonly name: string }[];
  readonly sessions: readonly { readonly id: string; readonly title: string; readonly projectId: string; readonly worktreePath?: string | undefined }[];
}

const RULE_SCOPES: Readonly<Record<string, string>> = {
  workspace: 'in one project',
  always: 'everywhere',
  session: 'in one chat',
};

/** Where a rule for this folder counts: the name of the project, with the folder where the name alone doesn't tell. */
export function projectPlace(folder: string, { projects, sessions }: KnownPlaces): string {
  const name = projects.find(({ path }) => path === folder)?.name;
  if (name !== undefined) {
    return projects.some((other) => other.name === name && other.path !== folder) ? `in the project ${name} (${folder})` : `in the project ${name}`;
  }
  const projectId = sessions.find(({ worktreePath }) => worktreePath === folder)?.projectId;
  const project = projects.find(({ id }) => id === projectId);
  return project ? `in a worktree of the project ${project.name} (${folder})` : `in ${folder}`;
}

function placeOf({ scope, workspaceRoot, sessionId, host }: SavedRule, known: KnownPlaces): string {
  if (scope === 'workspace' && workspaceRoot) return projectPlace(workspaceRoot, known);
  const chat = scope === 'session' ? known.sessions.find(({ id }) => id === sessionId)?.title : undefined;
  if (chat) return `in the chat "${chat}"`;
  return host !== undefined && scope === 'always' ? 'in every project' : RULE_SCOPES[scope] ?? scope;
}

/** Said once a rule is saved. */
export const savedRuleNotice = ({ saved }: SavedRules<SavedRule>): string => ['Saved the rule.', saved?.remark].filter(Boolean).join(' ');

/** Which uses of the tool the rule is about, and where it counts. */
export function ruleLine(rule: SavedRule, known: KnownPlaces): string {
  const { commandPrefix, pathPrefix, covers, host } = rule;
  const what = host !== undefined ? covers : [
    commandPrefix ? `commands that start with "${commandPrefix}"` : '',
    pathPrefix ? `files under ${pathPrefix}` : '',
  ].filter(Boolean).join(', ') || covers || 'every use';
  return `${what}, ${placeOf(rule, known)}`;
}
