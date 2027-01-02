/** What a person has to know of a rule they wrote for a tool that isn't there, such as one whose name is misspelled. */
import type { DaemonContext } from './daemon-context.ts';
import { nameForPagesOf } from './mcp-pages.ts';
import { nearestName } from './nearest-name.ts';

/** What tools are called elsewhere, and here. */
const CALLED_HERE: Readonly<Record<string, string>> = {
  bash: 'exec', shell: 'exec', sh: 'exec', zsh: 'exec', powershell: 'exec', terminal: 'exec', command: 'exec', execute: 'exec',
  run: 'exec', run_command: 'exec', run_shell_command: 'exec', run_terminal_cmd: 'exec', execute_command: 'exec', local_shell: 'exec',
  ls: 'glob', list: 'glob', list_dir: 'glob', list_directory: 'glob', find: 'glob', search: 'grep', rg: 'grep', search_file_content: 'grep',
  cat: 'read', view: 'read', read_file: 'read', create: 'write', write_file: 'write', create_file: 'write',
  str_replace: 'edit', replace: 'edit', apply_patch: 'edit', patch: 'edit', multiedit: 'multi_edit',
  webfetch: 'fetch', web_fetch: 'fetch', url_fetch: 'fetch', websearch: 'web_search', google_web_search: 'web_search',
  task: 'delegate', agent: 'delegate', subagent: 'delegate', todowrite: 'todo', todo_write: 'todo', update_plan: 'todo',
};

/** With `--ssh`, a rule can be for what is done on that computer alone. */
const ON_SSH_HOST: readonly string[] = ['ssh.exec', 'ssh.read', 'ssh.find', 'ssh.grep', 'ssh.write', 'ssh.edit', 'ssh.multi_edit'];

/** `Bash(git status)` is about Bash. */
const nameIn = (typed: string): string => typed.replace(/\(.*$/s, '').trim();

/**
 * Says of a rule that no tool has its name, with the one that was probably meant. Nothing while an MCP server of that name
 * is not connected, as its tools are only known then.
 */
export function remarkOnToolName(typed: string, { tools, mcpServerStates }: Pick<DaemonContext, 'tools' | 'mcpServerStates'>): string | undefined {
  const name = typed.trim();
  const names = tools.list().map((tool) => tool.name);
  for (const { id, status } of mcpServerStates.values()) {
    if (status !== 'connected' && name.toLowerCase().startsWith(`mcp:${id.toLowerCase()}:`)) return undefined;
    names.push(`mcp:${id}:read_resource`, nameForPagesOf(id));
  }
  if (name === '*' || [...names, ...ON_SSH_HOST].some((known) => known.toLowerCase() === name.toLowerCase())) return undefined;
  const word = nameIn(name);
  const same = names.find((known) => known.toLowerCase() === word.toLowerCase());
  const called = CALLED_HERE[word.toLowerCase()];
  const meant = same ?? (called && names.includes(called) ? called : undefined) ?? nearestName(word, names);
  return `GoodVibes' agent has no tool named "${name}", so the rule counts only once there is one.${meant ? ` Did you mean "${meant}"?` : ''}`;
}
