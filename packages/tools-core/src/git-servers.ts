import { walkShellCommand, type WalkedProgram } from '@goodvibes/policy';
import { everyGitSetting, type GitServersFor } from '@goodvibes/sandbox';

/** Those of Git's own options that have a value behind them. */
const WITH_VALUE: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix']);
/** What reaches a server. */
const ABOUT_SERVERS: ReadonlySet<string> = new Set(['push', 'fetch', 'pull', 'clone', 'ls-remote', 'remote', 'submodule', 'subtree', 'lfs']);
/** The command gets the text of an alias, and nothing in there may sign in. */
const CAN_SIGN_IN = /:\/\/[^/\s]*@|header/i;
/** An alias for a command of the shell, or one that begins with options. */
const IS_NO_COMMAND_OF_GIT = /^\s*[!-]/;

type Aliases = ReadonlyMap<string, string>;

/** The aliases in the person's own settings that stand for a command of Git. What the repository says about aliases counts for nothing. */
function aliasesOfPerson(folder: string): Aliases {
  try {
    return new Map(everyGitSetting(folder).flatMap(({ key, value }) => {
      const [, name] = /^alias\.([^.]+)$/.exec(key) ?? [];
      return name === undefined || !value || IS_NO_COMMAND_OF_GIT.test(value) ? [] : [[name, Buffer.from(value, 'latin1').toString()] as const];
    }));
  } catch {
    // Git itself says what is wrong with its settings.
    return new Map();
  }
}

/** The words of an alias, without the quotes around them. */
const wordsOf = (text: string): readonly string[] => (text.match(/(?:"(?:\\[^]|[^"\\])*"|'[^']*'|\\[^]|[^\s"'\\])+/g) ?? [])
  .map((word) => word.replace(/"((?:\\[^]|[^"\\])*)"|'([^']*)'|\\([^])/g, (_all, inTwo?: string, inOne?: string, sign?: string) => inTwo?.replace(/\\([^])/g, '$1') ?? inOne ?? sign ?? ''));

interface GitCall {
  /** The command of Git and what follows it, with an alias of the person written out. What is only put together while it runs is empty. */
  readonly words: readonly string[];
  /** The names of the aliases that were written out. */
  readonly used: readonly string[];
}

function gitCallIn({ program, args, words }: WalkedProgram, aliases: Aliases): GitCall | undefined {
  if (program !== 'git' && program !== 'git-lfs') return undefined;
  const all = args.map((arg, i) => (words[i + 1]?.built ? '' : arg));
  if (program === 'git-lfs') return { words: ['lfs', ...all], used: [] };
  /** The call can have an alias of its own, as in `git -c alias.p=push p`. */
  const known = new Map(aliases);
  let at = 0;
  while (all[at]?.startsWith('-')) {
    const [, name, text = ''] = /^alias\.([^.=]+)=([^]*)$/i.exec(all[at] === '-c' ? all[at + 1] ?? '' : all[at]!.slice(2)) ?? [];
    if (name !== undefined && !IS_NO_COMMAND_OF_GIT.test(text)) known.set(name.toLowerCase(), text);
    at += WITH_VALUE.has(all[at]!) ? 2 : 1;
  }
  let own = all.slice(at);
  const used: string[] = [];
  for (;;) {
    const name = own[0]?.toLowerCase() ?? '';
    const text = known.get(name);
    if (text === undefined || used.includes(name)) return { words: own, used };
    used.push(name);
    own = [...wordsOf(text), ...own.slice(1)];
  }
}

const isPush = ([first, ...rest]: readonly string[] = []): boolean =>
  first === 'push' || first === 'send-pack' || (first === 'lfs' && rest[0] === 'push') || (first === 'subtree' && withoutOptions(rest).includes('push'));
const withoutOptions = (words: readonly string[]): readonly string[] => words.filter((word) => word !== '' && !word.startsWith('-'));

/**
 * What a command may reach with the sign-in of the person. Whether it pushes is read as for its permission, and before it can change
 * anything about that.
 */
export function gitServersFor(command: string, cwd: string, folders: readonly string[]): GitServersFor {
  const namesGit = /\bgit\b/.test(command);
  const aliases = namesGit && folders[0] !== undefined ? aliasesOfPerson(folders[0]) : new Map<string, string>();
  const text = command.toLowerCase();
  // Nearly all commands have nothing of this in them.
  const isWorthALook = namesGit && (/\b(?:clone|submodule)\b/.test(text) || [...aliases.keys()].some((name) => text.includes(name)));
  const calls = isWorthALook ? walkShellCommand(command, { cwd, readScripts: false }).programs.flatMap((program) => gitCallIn(program, aliases) ?? []) : [];
  const used = new Set(calls.flatMap((call) => (ABOUT_SERVERS.has(call.words[0] ?? '') ? call.used : [])));
  return {
    folders,
    namesGit,
    clones: calls.flatMap(({ words: [first, ...rest] }) => (first === 'clone' ? withoutOptions(rest) : [])),
    newSubmodules: calls.flatMap(({ words: [first, ...rest] }) => {
      const [what, ...addresses] = withoutOptions(rest);
      return first === 'submodule' && what === 'add' ? addresses : [];
    }),
    aliases: [...aliases].filter(([name, value]) => used.has(name) && !CAN_SIGN_IN.test(value)),
    mayPush: () => walkShellCommand(command, { cwd, readScripts: true }).programs.some((program) => isPush(gitCallIn(program, aliases)?.words)),
  };
}
