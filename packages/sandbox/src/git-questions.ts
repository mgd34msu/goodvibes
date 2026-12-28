import { OUT_OF_MEMORY } from './memory-shortage.ts';
import { isInWorkFolder } from './private-folder.ts';
import { runContained } from './spawn.ts';
import { withinLimit } from './within-limit.ts';

export interface GitAnswer {
  /** 1 when there is nothing of the kind, `UNKNOWN_TO_GIT` when this Git doesn't know the question, more when it was ended before it had answered. */
  readonly exitCode: number;
  /** What it has told, each piece up to a zero byte. */
  readonly fields: readonly string[];
  /** Why there is no answer. */
  readonly why: string;
}

/** What Git exits with when it doesn't know a command or an option. */
export const UNKNOWN_TO_GIT = 129;

/** Git has answered that it can't read the settings, or do anything with one of them. */
export const isUnreadable = ({ exitCode }: Pick<GitAnswer, 'exitCode'>): boolean => exitCode > 1 && exitCode < UNKNOWN_TO_GIT;

/**
 * For questions to Git about what is set for a folder, on the whole computer as well: that is off otherwise. Git has as long as it needs,
 * and whoever asks must not go on without an answer: files would be stored past their filter, and commits made past the hooks.
 * `signal` ends the question.
 */
export function questionsAbout(cwd: string, env: Readonly<Record<string, string>>, signal?: AbortSignal): (...args: readonly string[]) => Promise<GitAnswer> {
  const readEnv: Record<string, string> = { ...env };
  if (!process.env['GIT_CONFIG_NOSYSTEM']) delete readEnv['GIT_CONFIG_NOSYSTEM'];
  const ask = async (args: readonly string[]): Promise<GitAnswer> => {
    signal?.throwIfAborted();
    const { exitCode, stdout, stderr, outOfMemory } = await withinLimit(runContained(['git', '--no-pager', ...args], {
      cwd, ...(cwd === '/' || isInWorkFolder(cwd) ? { isWorkFolder: true } : { workspaceRoot: cwd }),
      signal, maxOutputBytes: Infinity, env: { ...readEnv }, replaceEnv: true, boundary: 'host-allowed',
    }), signal);
    const why = exitCode > UNKNOWN_TO_GIT ? `Git was ended before it had answered. ${outOfMemory ? OUT_OF_MEMORY : 'Try it again.'}` : stderr.trim();
    return { exitCode, fields: exitCode === 0 ? stdout.split('\0') : [], why };
  };
  return async (...args) => {
    const answer = await ask(args);
    if (!isUnreadable(answer) || args[0] !== 'config' || args.includes('--system') || readEnv['GIT_CONFIG_NOSYSTEM']) return answer;
    // GoodVibes' own Git works without the settings of the computer, so what is wrong with those is no reason to stop.
    readEnv['GIT_CONFIG_NOSYSTEM'] = '1';
    return ask(args);
  };
}
