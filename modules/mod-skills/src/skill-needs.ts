/** What a skill says it needs, and what of it the commands of an agent don't have here. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildSanitizedEnv, SECRET_ENV_PATTERN } from '@goodvibes/sandbox';

export interface Needs {
  readonly requiresEnv: readonly string[];
  readonly requiresCommands: readonly string[];
}

export interface MissingNeeds {
  readonly missingEnv: readonly string[];
  readonly missingCommands: readonly string[];
  /** Variables whose name says that they can hold a secret. No command gets them, whether they are set or not. */
  readonly withheldEnv: readonly string[];
}

/** `folder` is the skill's own, where its paths begin. */
export function missingNeeds(
  { requiresEnv, requiresCommands }: Needs,
  folder: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MissingNeeds {
  const given = buildSanitizedEnv(env);
  const isThere = (command: string): boolean => {
    // It can be written with its arguments, such as "docker compose"
    const program = command.trim().split(/\s/)[0]!;
    const path = program.startsWith('~/') ? join(homedir(), program.slice(2)) : program;
    if (!path.includes('/')) return Bun.which(path, { PATH: given['PATH'] ?? '' }) !== null;
    if (path.startsWith('/')) return Bun.which(path) !== null;
    // Without a folder nobody can say where it would be
    return folder === undefined || Bun.which(join(folder, path)) !== null;
  };
  const isWithheld = (name: string): boolean => SECRET_ENV_PATTERN.test(name);
  return {
    missingEnv: requiresEnv.filter((name) => !isWithheld(name) && !given[name]?.trim()),
    missingCommands: requiresCommands.filter((command) => !isThere(command)),
    withheldEnv: requiresEnv.filter(isWithheld),
  };
}

const listed = (names: readonly string[]): string => new Intl.ListFormat('en').format(names);
const variables = (names: readonly string[]): string => `the variable${names.length === 1 ? '' : 's'} ${listed(names)}`;

/** For the person and for the agent. Undefined when nothing is missing. */
export function needsProblem({ missingEnv, missingCommands, withheldEnv }: MissingNeeds): string | undefined {
  const sentences = [
    missingCommands.length > 0 ? `It needs ${listed(missingCommands)}, which ${missingCommands.length === 1 ? "isn't" : "aren't"} installed where GoodVibes runs.` : '',
    missingEnv.length > 0 ? `It needs ${variables(missingEnv)}, which ${missingEnv.length === 1 ? "isn't" : "aren't"} set for commands.` : '',
    withheldEnv.length > 0 ? `It needs ${variables(withheldEnv)}. GoodVibes gives commands no variable with such a name, because it can hold a secret.` : '',
  ].filter(Boolean);
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}
