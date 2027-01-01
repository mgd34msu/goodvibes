/**
 * What reaches a server for the person runs outside of the sandbox with their own settings and sign-in, as in a terminal, but nobody
 * is there to be asked for anything.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { quote } from './shell.ts';

export interface AsPerson {
  /** The settings of the person and of the computer, each byte as one character. */
  readonly settings: string;
  readonly env: Readonly<Record<string, string>>;
  /** What else is in the environment and can hold a password: a program that signs in may need it. It is never written to the disk. */
  readonly secrets: Readonly<Record<string, string>>;
  /** Their program that asks for a password. */
  readonly askPass?: string | undefined;
}

/** What Git and the shell around it set, and what would lead the person's own Git to the project. */
const OF_THE_RUN = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_CONFIG_PARAMETERS', 'GIT_EXEC_PATH', 'GIT_REFLOG_ACTION', 'GIT_ALLOW_PROTOCOL',
  'GIT_NO_LAZY_FETCH', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_ATTR_NOSYSTEM', 'GIT_EDITOR',
];

const isName = (name: string): boolean => /^[A-Za-z_]\w*$/.test(name);

/** Those that a shell can take away again. */
export const secretsOf = ({ secrets }: AsPerson): Readonly<Record<string, string>> => Object.fromEntries(Object.entries(secrets).filter(([name]) => isName(name)));

/** So that nothing waits for an answer. A program that asks for a password can also have it from somewhere: without a screen, it can ask nobody. On a Mac nothing keeps it from one. */
function withoutQuestions({ askPass }: AsPerson, folder: string): Readonly<Record<string, string>> {
  const asks = askPass && process.platform !== 'darwin' ? join(folder, 'askpass') : '';
  if (askPass && asks) writeFileSync(asks, `#!/bin/sh\nunset DISPLAY WAYLAND_DISPLAY\nexec ${quote(askPass)} "$@"\n`, { flag: 'wx', mode: 0o700 });
  return { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: asks, SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never' };
}

/** The lines for a shell that has the environment `before`, which starts something for the person. What stands in `folder` is only theirs. */
export function becomePerson(person: AsPerson, before: Readonly<Record<string, string>>, folder: string): string {
  const { env } = person;
  return `unset ${[...new Set([...OF_THE_RUN, ...Object.keys(before).filter((name) => isName(name) && !(name in env))])].join(' ')}
${Object.entries(env).filter(([name, value]) => isName(name) && name !== 'PATH' && before[name] !== value).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n')}
export ${Object.entries(withoutQuestions(person, folder)).map(([name, value]) => `${name}=${quote(value)}`).join(' ')}`;
}

/** The environment for what GoodVibes starts for the person itself. Their settings are written into `folder`. */
export function environmentOfPerson(person: AsPerson, folder: string): Record<string, string> {
  const settings = join(folder, 'settings');
  writeFileSync(settings, Buffer.from(person.settings, 'latin1'), { flag: 'wx', mode: 0o600 });
  const all = { ...person.secrets, ...person.env, ...withoutQuestions(person, folder), GIT_CONFIG_GLOBAL: settings, GIT_CONFIG_NOSYSTEM: '1' };
  return Object.fromEntries(Object.entries(all).filter(([name]) => !OF_THE_RUN.includes(name)));
}

/** What `~/.netrc` has for the server of this name: every Git takes it before it asks any program. What stands there for any other server is for none. */
export function signInFromFile(host: string): { readonly user: string; readonly password: string } | undefined {
  let text: string;
  try {
    text = readFileSync(join(process.env['HOME']?.trim() || homedir(), '.netrc'), 'utf8');
  } catch {
    return undefined;
  }
  const words = text.replace(/^[ \t]*macdef\b[^]*?(?:\n[ \t]*\n|$)/gm, '').replace(/^[ \t]*#.*$/gm, '').match(/"(?:[^"\\]|\\[^])*"|\S+/g) ?? [];
  const plain = words.map((word) => (word.startsWith('"') ? word.slice(1, -1).replace(/\\([^])/g, '$1') : word));
  let [isHere, user, password] = [false, '', ''];
  for (let i = 0; i < plain.length; i += 1) {
    const word = plain[i];
    if (word === 'machine' || word === 'default') {
      if (isHere && password !== '') break;
      isHere = word === 'machine' && plain[i += 1]?.toLowerCase() === host.toLowerCase();
      [user, password] = ['', ''];
    } else if (isHere && word === 'login') user = plain[i += 1] ?? '';
    else if (isHere && word === 'password') password = plain[i += 1] ?? '';
  }
  return isHere && password !== '' ? { user, password } : undefined;
}

/** These say nothing to anybody. */
const ALWAYS_SAID = /^(?:Please make sure you have the correct access rights|and the repository exists\.)/;

export const inOneLine = (lines: readonly string[]): string => {
  const said = lines.map((line) => line.trim().replace(/^(?:fatal|error|remote): /, '').replace(/\/\/[^/\s@]+@/g, '//')).filter((line) => line && !ALWAYS_SAID.test(line));
  return firstChars([...new Set(said)].slice(0, 4).map((line) => line.replace(/[.\s]+$/, '')).join('; '), 600).replace(/[.\s]*$/, '.');
};

/** Without a sign-in, Git asks for one, and nobody is there. */
const NOBODY_ANSWERS = /terminal prompts disabled|could not read (?:Username|Password)/;

export const ONLY_WHERE_TRUSTED = 'GoodVibes signs in to a server only in a folder that you trust.';
export const refusedSignIn = (server: string): string =>
  `${server} refused the sign-in that this computer's Git has for it. Renew it in a terminal, for GitHub with "gh auth login", and try it again.`;
/** `said` by the person's Git when it looked for one. */
export function noSignIn(server: string, said = ''): string {
  const lines = said.split('\n').filter((line) => line.trim() && !NOBODY_ANSWERS.test(line));
  return `This computer's Git has no sign-in for ${server} that works without asking${lines.length > 0 ? `: ${inOneLine(lines)}` : '.'} Set one up in a terminal and try it again: `
    + 'for GitHub with "gh auth login", and for any other server with "git config --global credential.helper <program>", where the program is one that keeps passwords, and one push of your own, for which Git asks you.';
}
