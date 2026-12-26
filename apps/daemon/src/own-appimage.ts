/**
 * For a service that came in the AppImage of the desktop app. The AppImage has its programs look for libraries, settings
 * and commands in itself first, and starts them in its own folder. The programs of the system and of the user that the
 * service runs are not made for that, and may fail with it. So this is loaded before anything else that starts a program.
 */
import { realpathSync } from 'node:fs';
import { delimiter, sep } from 'node:path';

export interface AppImage {
  /** The file itself, wherever the user has put it. */
  readonly file: string;
  /** Where its content is while something in it runs, by each of its names. */
  readonly content: readonly string[];
}

type Environment = Readonly<Record<string, string | undefined>>;

/** The AppImage that `program` is in. */
export function appImageOf(program: string, { APPIMAGE: file, APPDIR: named }: Environment): AppImage | undefined {
  if (!file || !named) return undefined;
  try {
    const content = realpathSync(named);
    // A terminal can be an AppImage too, and hands its names on to whatever is started in it.
    return program.startsWith(`${content}${sep}`) ? { file, content: [...new Set([named, content])] } : undefined;
  } catch {
    return undefined;
  }
}

/** It sets these whatever the user has in them. */
const ITS_NAMES: ReadonlySet<string> = new Set(['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'GDK_BACKEND', 'GTK_THEME']);

/** The environment without what the AppImage has put into it. What the user has in it stays as it is, empty entries too. */
export function environmentOutside(env: Environment, { content }: AppImage): Record<string, string> {
  const isInside = (part: string): boolean => content.some((folder) => part === folder || part.startsWith(`${folder}${sep}`));
  const outside: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || ITS_NAMES.has(name)) continue;
    const parts = value.split(delimiter);
    const rest = parts.filter((part) => !isInside(part));
    if (rest.length === parts.length) {
      outside[name] = value;
      continue;
    }
    // Here it puts the folder of the system before those of the user as well.
    if (name === 'XDG_DATA_DIRS' && rest[0] === '/usr/share') rest.shift();
    // It leaves one empty entry where the user has none.
    if (rest.length > 1 || rest[0]) outside[name] = rest.join(delimiter);
  }
  return outside;
}

/** The AppImage this program is in. */
export const OWN_APPIMAGE = appImageOf(process.execPath, process.env);

if (OWN_APPIMAGE) {
  for (const folder of [process.env['OWD'], process.env['HOME'], sep]) {
    try {
      if (!folder) continue;
      process.chdir(folder);
      break;
    } catch {
      // It is gone.
    }
  }
  const outside = environmentOutside(process.env, OWN_APPIMAGE);
  for (const name of Object.keys(process.env)) {
    const value = outside[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
