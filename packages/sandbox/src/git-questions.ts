import { isWithoutSystemGitSettings } from './git-identity.ts';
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

/** It was asked something it knows, and gave up. */
const isRefused = ({ exitCode }: GitAnswer): boolean => exitCode > 1 && exitCode < UNKNOWN_TO_GIT;

/**
 * For questions to Git about what is set for a folder, on the whole computer as well: that is off otherwise. Git has as long as it needs,
 * and whoever asks must not go on without an answer: files would be stored past their filter, and commits made past the hooks.
 * `signal` ends the question.
 *
 * When Git can't read the settings of the computer, it answers nothing at all. Nothing in them can count then, and what GoodVibes does
 * with files goes by the others alone.
 */
export function questionsAbout(cwd: string, env: Readonly<Record<string, string>>, signal?: AbortSignal): (...args: readonly string[]) => Promise<GitAnswer> {
  const isWithoutSystem = isWithoutSystemGitSettings(process.env);
  const askWith = async (readEnv: Readonly<Record<string, string>>, args: readonly string[]): Promise<GitAnswer> => {
    signal?.throwIfAborted();
    const { exitCode, stdout, stderr, outOfMemory } = await withinLimit(runContained(['git', '--no-pager', ...args], {
      cwd, ...(cwd === '/' || isInWorkFolder(cwd) ? { isWorkFolder: true } : { workspaceRoot: cwd }),
      signal, maxOutputBytes: Infinity, env: readEnv, replaceEnv: true, boundary: 'host-allowed',
    }), signal);
    const why = exitCode > UNKNOWN_TO_GIT ? `Git was ended before it had answered. ${outOfMemory ? OUT_OF_MEMORY : 'Try it again.'}` : stderr.trim();
    return { exitCode, fields: exitCode === 0 ? stdout.split('\0') : [], why };
  };
  const { GIT_CONFIG_NOSYSTEM: _, ...withSystem } = env;
  const withoutSystem = { ...env, GIT_CONFIG_NOSYSTEM: '1' };
  return async (...args) => {
    if (isWithoutSystem) return askWith(withoutSystem, args);
    const answer = await askWith(withSystem, args);
    if (!isRefused(answer)) return answer;
    // Only when it is those settings that Git gives up on, and does so each time.
    const others: GitAnswer = args.includes('--system') ? { exitCode: 1, fields: [], why: '' } : await askWith(withoutSystem, args);
    if (isRefused(others)) return answer;
    const again = await askWith(withSystem, args);
    return isRefused(again) ? others : again;
  };
}
