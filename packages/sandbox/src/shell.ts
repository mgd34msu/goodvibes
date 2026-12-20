import { existsSync } from 'node:fs';

export interface ResolveShellCommandOptions {
  readonly which?: ((bin: string) => string | null) | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

function isWslOrStubBashPath(candidate: string): boolean {
  const norm = candidate.replaceAll('/', '\\').toLowerCase();
  return (
    norm.includes('\\windows\\system32\\bash.exe')
    || norm.includes('\\windows\\sysnative\\bash.exe')
    || norm.includes('\\microsoft\\windowsapps\\bash.exe')
  );
}

function findWindowsGitBash(
  which: (bin: string) => string | null,
  fileExists: (path: string) => boolean,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const candidates: string[] = [];
  const programFiles = env['ProgramFiles']?.trim() || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)';
  const localAppData = env['LOCALAPPDATA']?.trim();

  candidates.push(
    `${programFiles}\\Git\\bin\\bash.exe`,
    `${programFiles}\\Git\\usr\\bin\\bash.exe`,
    `${programFilesX86}\\Git\\bin\\bash.exe`,
    `${programFilesX86}\\Git\\usr\\bin\\bash.exe`,
  );
  if (localAppData) {
    candidates.push(
      `${localAppData}\\Programs\\Git\\bin\\bash.exe`,
      `${localAppData}\\Programs\\Git\\usr\\bin\\bash.exe`,
    );
  }

  for (const candidate of candidates) {
    if (fileExists(candidate)) return candidate;
  }

  for (const bin of ['bash.exe', 'bash']) {
    const found = which(bin);
    if (found && !isWslOrStubBashPath(found) && fileExists(found)) {
      return found;
    }
  }
  return null;
}

/**
 * Resolve a shell command string into an executable argv tuple appropriate for the target platform:
 * - POSIX (`linux`, `darwin`, etc.): `['sh', '-c', command]`
 * - Windows (`win32`): prefers Git-Bash (`bash.exe -c <command>`), then PowerShell 7 (`pwsh`),
 *   then Windows PowerShell (`powershell.exe -NoLogo -NoProfile -NonInteractive -Command <command>`).
 */
export function resolveShellCommandArgv(
  command: string,
  platform: NodeJS.Platform = process.platform,
  options?: ResolveShellCommandOptions,
): readonly [string, ...string[]] {
  if (platform !== 'win32') {
    return ['sh', '-c', command];
  }

  const which = options?.which ?? ((bin: string) => Bun.which(bin));
  const fileExists = options?.fileExists ?? existsSync;
  const env = options?.env ?? process.env;

  const gitBash = findWindowsGitBash(which, fileExists, env);
  if (gitBash) {
    return [gitBash, '-c', command];
  }

  for (const bin of ['pwsh.exe', 'pwsh']) {
    const pwsh = which(bin);
    if (pwsh && fileExists(pwsh)) {
      return [pwsh, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command];
    }
  }

  const systemRoot = env['SystemRoot']?.trim() || 'C:\\Windows';
  const defaultPs = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const ps = which('powershell.exe') ?? (fileExists(defaultPs) ? defaultPs : 'powershell.exe');
  return [ps, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command];
}
