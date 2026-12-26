/** `goodvibes service install` where there is an entry already: only what is GoodVibes' own changes, and the rest stays as somebody has written it. */
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { completedEntry, systemdCommand, type ServiceManager } from '../../daemon/src/service-entry.ts';

export interface RenewedEntry {
  readonly text: string;
  /** What somebody has written into it. Of a variable only the name, as it may hold a key. */
  readonly own: readonly string[];
}

interface FreshEntry {
  /** The entry as GoodVibes writes a new one. */
  readonly text: string;
  readonly program: string;
  /** Whether it names a data folder. Without one, the entry that is there keeps its own. */
  readonly hasDataDir: boolean;
}

const isOurs = (program: string): boolean => isAbsolute(program) && /^goodvibes(?:-daemon|-agent)?$/.test(basename(program));

/** The program to put in the place of this one, which is started with more than `daemon`: only the command itself takes that. */
function sibling(program: string, fresh: FreshEntry): string | undefined {
  const there = join(dirname(fresh.program), basename(program));
  return isOurs(program) && existsSync(there) ? there : undefined;
}

function renewedUnit(text: string, fresh: FreshEntry): RenewedEntry | undefined {
  const freshLines = fresh.text.split('\n');
  const freshStart = freshLines.find((line) => line.startsWith('ExecStart=')) ?? '';
  let lines = completedEntry(text, 'systemd', 'version before').split('\n');
  if (!lines.some((line) => /^\s*ExecStart\s*=/.test(line))) return undefined;

  lines = lines.map((line) => {
    const [, quoted, plain, rest = ''] = /^\s*ExecStart\s*=\s*(?:"((?:[^"\\]|\\.)*)"|(\S+))(.*)$/.exec(line) ?? [];
    const program = (quoted?.replace(/\\(.)/g, '$1') ?? plain)?.replace(/([%$])\1/g, '$1');
    if (program === undefined || !isOurs(program)) return line;
    if (/^\s*(?:daemon)?\s*$/.test(rest)) return freshStart;
    const there = sibling(program, fresh);
    return there === undefined ? line : `ExecStart=${systemdCommand([there])}${rest}`;
  });

  // Of two lines for one variable, the later one holds.
  const variables = freshLines.filter((line) => line.startsWith('Environment='));
  if (fresh.hasDataDir) lines = lines.filter((line) => !/^\s*Environment\s*=\s*"?GOODVIBES_HOME=(?:[^"\s]*|[^"]*")\s*$/.test(line));
  const missing = variables.filter((line) => !lines.includes(line));
  lines.splice(lines.findLastIndex((line) => /^\s*(?:Environment\s*=|\[Service\])/.test(line)) + 1, 0, ...missing);

  const own = lines
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^[#;[]/.test(line) && !freshLines.includes(line) && !/^Environment\s*=\s*"?GOODVIBES_HOME=/.test(line))
    .map((line) => {
      const variablesOfLine = /^Environment\s*=(.*)$/.exec(line)?.[1];
      return variablesOfLine === undefined ? line : `Environment=${[...variablesOfLine.matchAll(/(?:^|[\s"'])([A-Za-z_]\w*)=/g)].map(([, name]) => name).join(' ')}`;
    });
  return { text: lines.join('\n'), own };
}

const SCALAR = /<key>([^<]*)<\/key>\s*(<(string|integer|real)>[^<]*<\/\3>|<\w+\/>)?/g;
const scalars = (text: string): Array<readonly [key: string, value: string | undefined]> => (
  [...text.matchAll(SCALAR)].map(([, key = '', value]) => [key, value])
);

function renewedPlist(text: string, fresh: FreshEntry): RenewedEntry | undefined {
  const PROGRAM = /(<key>ProgramArguments<\/key>\s*)<array>([\s\S]*?)<\/array>/;
  const VARIABLES = /<key>EnvironmentVariables<\/key>\s*<dict>/;
  const freshArray = PROGRAM.exec(fresh.text)?.[0];
  const words = [...(PROGRAM.exec(text)?.[2] ?? '').matchAll(/<string>([^<]*)<\/string>/g)].map(([, word = '']) => word);
  if (freshArray === undefined || words[0] === undefined) return undefined;

  let renewed = completedEntry(text, 'launchd', 'version before');
  const [program, ...rest] = words;
  if (isOurs(program) && (rest.length === 0 || (rest.length === 1 && rest[0] === 'daemon'))) {
    renewed = renewed.replace(PROGRAM, () => freshArray);
  } else {
    const there = sibling(program, fresh);
    if (there !== undefined) renewed = renewed.replace(`<string>${program}</string>`, () => `<string>${there}</string>`);
  }

  const freshVariables = scalars(/<key>EnvironmentVariables<\/key>\s*<dict>[\s\S]*?<\/dict>/.exec(fresh.text)?.[0] ?? '').filter(([, value]) => value !== undefined);
  if (!VARIABLES.test(renewed)) renewed = renewed.replace(PROGRAM, (array) => `${array}\n  <key>EnvironmentVariables</key>\n  <dict>\n  </dict>`);
  for (const [key, value] of freshVariables) {
    const there = new RegExp(`(<key>${key}</key>\\s*)<string>[^<]*</string>`);
    renewed = there.test(renewed)
      ? renewed.replace(there, (_all, before: string) => `${before}${value}`)
      : renewed.replace(VARIABLES, (heading) => `${heading}\n    <key>${key}</key>\n    ${value}`);
  }

  const known = new Map(scalars(fresh.text));
  const own = scalars(renewed)
    .filter(([key, value]) => key !== 'GOODVIBES_HOME' && (!known.has(key) || known.get(key) !== value))
    .map(([key]) => key);
  return { text: renewed, own: isOurs(program) && rest.every((word) => word === 'daemon') ? own : ['ProgramArguments', ...own] };
}

/** Undefined when it is not an entry that can be changed. */
export const renewedEntry = (kind: ServiceManager, text: string, fresh: FreshEntry): RenewedEntry | undefined => (
  kind === 'launchd' ? renewedPlist(text, fresh) : renewedUnit(text, fresh)
);
