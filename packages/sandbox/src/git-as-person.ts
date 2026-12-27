/**
 * What reaches a server for the person runs outside of the sandbox with their own settings and sign-in, as in a terminal, but nobody
 * is there to be asked for anything.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

/**
 * The lines for a shell that has the environment `before`, which starts something for the person. What stands in `folder` is only
 * theirs. A program that asks for a password can also have it from somewhere: without a screen, it can ask nobody. On a Mac nothing
 * keeps it from one.
 */
export function becomePerson({ env, askPass }: AsPerson, before: Readonly<Record<string, string>>, folder: string): string {
  const asks = askPass && process.platform !== 'darwin' ? join(folder, 'askpass') : '';
  if (askPass && asks) writeFileSync(asks, `#!/bin/sh\nunset DISPLAY WAYLAND_DISPLAY\nexec ${quote(askPass)} "$@"\n`, { flag: 'wx', mode: 0o700 });
  return `unset ${[...new Set([...OF_THE_RUN, ...Object.keys(before).filter((name) => isName(name) && !(name in env))])].join(' ')}
${Object.entries(env).filter(([name, value]) => isName(name) && name !== 'PATH' && before[name] !== value).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n')}
export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=${quote(asks)} SSH_ASKPASS_REQUIRE=never GCM_INTERACTIVE=never`;
}
