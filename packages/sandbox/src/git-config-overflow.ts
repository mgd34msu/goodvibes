/**
 * Git keeps all that `-c` sets in one variable, for each Git that it starts itself. It puts that together anew for every `-c` and never lets
 * go of the ones before, so thousands of them take gigabytes. And no program starts with a variable of more than 128 KB. A repository can
 * name thousands of filters and submodules, and each has settings of its own that are overruled.
 */
import { writeFileSync } from 'node:fs';
import { lineFor } from './git-identity.ts';

const MOST = { settings: 500, bytes: 64 * 1024 };
/** So many stay with Git where there are more. The first ones are the ones that hold for every repository. */
const STAY = 100;

/** How `text` stands in that variable. */
export const asHandedOn = (text: string): string => `'${text.replace(/['!]/g, (c) => `'\\${c}'`)}'`;

const BY_VARIABLE = '--config-env=';

/** The settings among the flags, each with the flags that it stands in. */
function* settingsIn(flags: readonly string[]): Generator<{ readonly text: string; readonly flags: readonly string[] }> {
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i]!;
    if (flag === '-c') {
      const text = flags[i += 1] ?? '';
      yield { text, flags: [flag, text] };
    } else if (flag.startsWith(BY_VARIABLE)) yield { text: flag.slice(BY_VARIABLE.length), flags: [flag] };
  }
}

export function isTooMuch(flags: readonly string[]): boolean {
  let bytes = 0;
  let count = 0;
  for (const { text } of settingsIn(flags)) {
    bytes += Buffer.byteLength(asHandedOn(text)) + 1;
    count += 1;
  }
  return count > MOST.settings || bytes > MOST.bytes;
}

/**
 * The flags of Git with the same settings in the same order, but when they are too much, one of them includes `file`, which has all from
 * there on. Git passes over a file that isn't there, so it has to be in sight wherever these flags count. `env` is what the flags with a
 * variable take their values from.
 */
export function inShort(flags: readonly string[], file: string, env: Readonly<Record<string, string>> = {}): readonly string[] {
  if (!isTooMuch(flags)) return flags;
  const settings = [...settingsIn(flags)];
  const lines = settings.slice(STAY).map(({ text, flags: [flag] }) => {
    const at = flag === '-c' ? text.indexOf('=') : text.lastIndexOf('=');
    if (at < 0) return lineFor(text, null);
    const value = text.slice(at + 1);
    return lineFor(text.slice(0, at), flag === '-c' ? value : env[value] ?? '');
  });
  writeFileSync(file, lines.join(''), { flag: 'wx', mode: 0o600 });
  const others = flags.filter((flag, i) => flags[i - 1] !== '-c' && flag !== '-c' && !flag.startsWith(BY_VARIABLE));
  return [...others, ...settings.slice(0, STAY).flatMap((setting) => setting.flags), '-c', `include.path=${file}`];
}
