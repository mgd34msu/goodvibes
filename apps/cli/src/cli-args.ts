import { begunMention, mentionOf, typedName, type ApprovalRecord, type LimitedRights } from '@goodvibes/contracts';
import {
  CORE_SLASH_COMMANDS,
  type SlashCommandDef,
} from './commands.ts';
import { hasCommand } from './restricted-connection.ts';
import type { FilePage } from './file-mentions.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';

export * from './cli/args-parse.ts';

/** Control characters, and the ones that turn the direction of a text, must not reach the terminal. */
const UNSAFE_COMPLETION_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

/** The hits, and the end of the line that one of them stands in for. */
type Completed = [string[], string];

/**
 * What Tab puts into the line of `--inline`: a file behind an `@`, or a `/slash` command. None of them writes escapes to
 * the terminal: `mentionOf` has other signs for those in the name of a file.
 */
export function createInlineLineCompleter(options: {
  /** Finds files of the project by a part of their path. Missing with `--ssh`. */
  readonly findFiles?: ((query: string) => Promise<FilePage>) | undefined;
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  /** The open approval cards, so `/approve` completes only the answers a card offers. */
  readonly getApprovals?: (() => readonly ApprovalRecord[]) | undefined;
  /** What this connection may do, so that only commands are completed that it may use. */
  readonly getRights?: (() => LimitedRights | undefined) | undefined;
}): (line: string, done: (err: null, completed: Completed) => void) => void {
  const { findFiles, commands, slashMap, getApprovals, getRights } = options;
  const completeFile = async (typed: string): Promise<Completed> => {
    if (!findFiles) return [[], typed];
    const { files, total = files.length } = await findFiles(typedName(typed));
    const hits = files.map((path) => `${mentionOf(path)}${path.endsWith('/') ? '' : ' '}`);
    if (hits.length < 2 || (total <= files.length && hits.every((hit) => hit.startsWith(typed)))) return [hits, typed];
    // With this line among them, what the hits begin with isn't put in the place of what is typed.
    const said = total > files.length ? `The first ${hits.length} of ${total.toLocaleString('en-US')} files.` : `${hits.length} files.`;
    return [[...hits, `${said} Type more of the name.`], typed];
  };
  const completeCommand = (line: string): Completed => {
    if (!line.startsWith('/')) return [[], line];
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx === -1) {
      const rights = getRights?.();
      const coreNames = commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name) && hasCommand(rights, c.name)).map((c) => `/${c.name}`);
      const allKeys = [...slashMap].filter(([, { name }]) => hasCommand(rights, name)).map(([k]) => `/${k}`);
      const coreHits = coreNames.filter((n) => n.startsWith(line));
      if (coreHits.length > 0) return [coreHits, line];
      const allHits = allKeys.filter((n) => n.startsWith(line));
      return [allHits.length ? allHits : coreNames, line];
    }
    const cmdName = line.slice(1, spaceIdx).toLowerCase();
    const cmd = slashMap.get(cmdName);
    if (!cmd?.complete) return [[], line];
    const afterSpace = line.slice(spaceIdx + 1);
    const partialArgs = afterSpace.split(/\s+/);
    const currentArg = partialArgs[partialArgs.length - 1] ?? '';
    const suggestions = cmd.complete(partialArgs, getApprovals?.());
    const prefix = line.slice(0, line.length - currentArg.length);
    const hits = suggestions
      .filter((s) => s.startsWith(currentArg) && !UNSAFE_COMPLETION_CHARS_RE.test(s))
      .map((s) => `${prefix}${stripAllAnsi(s)}`)
      .filter((s) => !UNSAFE_COMPLETION_CHARS_RE.test(s));
    return [hits, line];
  };
  return (line, done) => {
    const typed = begunMention(line);
    if (typed === undefined) done(null, completeCommand(line));
    else completeFile(typed).then((completed) => done(null, completed), () => done(null, [[], typed]));
  };
}
