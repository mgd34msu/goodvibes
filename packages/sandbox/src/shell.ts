export interface ResolveShellCommandOptions {
  readonly which?: ((bin: string) => string | null) | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** A value as one word for the shell. */
export const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Resolve a shell command string into a POSIX executable argv tuple (`['sh', '-c', command]`).
 * GoodVibes supports Linux, macOS, and Windows via WSL2 (POSIX shell environment).
 */
export function resolveShellCommandArgv(
  command: string,
  _platform: NodeJS.Platform = process.platform,
  _options?: ResolveShellCommandOptions,
): readonly [string, ...string[]] {
  return ['sh', '-c', command];
}
