/** Whether GoodVibes is a compiled program. It is a Bun as well then, but only when it is told so. */
export const IS_COMPILED = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');

/**
 * How a program of GoodVibes' own is started through Bun, or through GoodVibes itself as Bun. From the folder it is started
 * in Bun takes `bunfig.toml`, which can name files to run first, the `.env` files, `tsconfig.json` and `package.json`. That
 * is often the folder of a project, and nothing of it may run or count for GoodVibes.
 */
export const OWN_BUN_ARGS = ['--config=/dev/null', '--no-env-file'] as const;

/** Bun leaves the folder at once, and doesn't look at it at all. */
export const LEAVING_BUN_ARGS = [...OWN_BUN_ARGS, '--cwd=/'] as const;

/**
 * For what puts a command in its sandbox: the command has to start in the folder that Bun leaves, and Bun doesn't say which
 * one that was. So a shell keeps it open as descriptor 9. One that can't be opened goes by its name.
 */
export const KEEP_FOLDER = 'if [ -r . ]; then exec 9<.; else export PWD; fi';

/** Starts the Bun in its arguments, or GoodVibes as Bun, with the folder kept. */
export const SHELL_STARTS = `${KEEP_FOLDER}
export BUN_BE_BUN=1
exec "$@"`;

/** `bun …` as a command for the Bun that GoodVibes is itself, whose program the command finds at `program`. */
export function throughOwnBun([, ...args]: readonly string[], program: string): string[] {
  return [...(IS_COMPILED ? ['/usr/bin/env', 'BUN_BE_BUN=1'] : []), program, ...args];
}
