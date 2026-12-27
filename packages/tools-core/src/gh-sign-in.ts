import { nameForModels } from './tool-names.ts';

/** What the GitHub CLI says without a sign-in, and where it can't even read its own settings, as with Landlock and on macOS. */
const WANTS_SIGN_IN = /^To get started with GitHub CLI, please run: +gh auth login|^You are not logged into any GitHub hosts\.|failed to read configuration: open [^\n]*\/gh\/config\.yml: (?:permission denied|operation not permitted)/m;
const IS_FOR_GITHUB = /github|(?:^|[^a-z])gh(?:[^a-z]|$)/i;
/** So many are named. It says how many more there are. */
const NAMED = 3;

/**
 * The sign-in of the GitHub CLI is closed to commands, and what it says sends the agent, or the user, to sign in once more for nothing.
 * `tools` are those that the agent has, when that is known.
 */
export function aboutGhSignIn(said: string, tools: readonly { readonly name: string }[] | undefined): string | undefined {
  if (!WANTS_SIGN_IN.test(said)) return undefined;
  const why = 'The sign-in of "gh" isn\'t available in commands, and "gh auth login" doesn\'t change that.';
  if (!tools) return why;
  const names = tools.filter(({ name }) => IS_FOR_GITHUB.test(name)).map(({ name }) => nameForModels(name));
  const more = names.length - NAMED;
  if (names.length > 0) return `${why} Use your tools for GitHub instead: ${names.slice(0, NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
  return `${why} You have no tools for GitHub. The user can give you some under "MCP Servers" in GoodVibes, by adding https://api.githubcopilot.com/mcp/ with a GitHub access token as its key, or make the pull request or issue in GoodVibes themselves.`;
}
