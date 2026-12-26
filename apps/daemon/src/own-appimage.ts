/**
 * For a service that came in the AppImage of the desktop app. The AppImage has its programs look for libraries, settings
 * and commands in itself first. The programs of the system and of the user that the service runs are not made for those,
 * and may fail with them. So this is loaded before anything else that starts a program.
 */
import { realpathSync } from 'node:fs';
import { delimiter, sep } from 'node:path';

export interface AppImage {
  /** The file itself, wherever the user has put it. */
  readonly file: string;
  /** Where its content is while something in it runs. */
  readonly content: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

/** The AppImage that `program` is in. */
export function appImageOf(program: string, { APPIMAGE: file, APPDIR: content }: Environment): AppImage | undefined {
  if (!file || !content) return undefined;
  try {
    // A terminal can be an AppImage too, and hands its names on to whatever is started in it.
    return program.startsWith(`${realpathSync(content)}${sep}`) ? { file, content } : undefined;
  } catch {
    return undefined;
  }
}

const ITS_NAMES: ReadonlySet<string> = new Set(['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']);

/** The environment without what the AppImage has put into it. */
export function environmentOutside(env: Environment, { content }: AppImage): Record<string, string> {
  const outside: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || ITS_NAMES.has(name)) continue;
    const parts = value.includes(content) ? value.split(delimiter).filter((part) => part !== '' && !part.startsWith(content)) : [value];
    if (parts.length > 0) outside[name] = parts.join(delimiter);
  }
  return outside;
}

/** The AppImage this program is in. */
export const OWN_APPIMAGE = appImageOf(process.execPath, process.env);

if (OWN_APPIMAGE) {
  const outside = environmentOutside(process.env, OWN_APPIMAGE);
  for (const name of Object.keys(process.env)) {
    const value = outside[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
