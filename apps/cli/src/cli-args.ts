import { begunMention } from '@goodvibes/client-runtime';
import type { ApprovalRecord } from '@goodvibes/contracts';
import {
  CORE_SLASH_COMMANDS,
  type SlashCommandDef,
} from './commands.ts';
import { completeAtFileCandidates, UNSAFE_COMPLETION_CHARS_RE } from './mentioned-files.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';

export * from './cli/args-parse.ts';

/**
 * Readline tab-completer for inline / accessible TUI sessions.
 * Completes `@file` mentions (via `completeAtFileCandidates`) and `/slash` commands while
 * rejecting/stripping ANSI escape, control, and Unicode BiDi characters so untrusted
 * filenames or dynamic command suggestions can never inject raw terminal escapes.
 */
export function createInlineLineCompleter(options: {
  readonly getCwd: () => string;
  readonly commands: readonly SlashCommandDef[];
  readonly slashMap: ReadonlyMap<string, SlashCommandDef>;
  readonly sshActive?: boolean | undefined;
  /** The open approval cards, so `/approve` completes only the answers a card offers. */
  readonly getApprovals?: (() => readonly ApprovalRecord[]) | undefined;
}): (line: string) => [string[], string] {
  const { getCwd, commands, slashMap, sshActive, getApprovals } = options;
  return (line: string): [string[], string] => {
    const partial = begunMention(line);
    if (partial !== undefined) {
      if (sshActive) return [[], line];
      const entries = completeAtFileCandidates(partial, getCwd());
      const prefix = line.slice(0, line.length - partial.length);
      return [entries.map((e) => `${prefix}${e}`), line];
    }
    if (!line.startsWith('/')) return [[], line];
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx === -1) {
      const coreNames = commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name)).map((c) => `/${c.name}`);
      const allKeys = [...slashMap.keys()].map((k) => `/${k}`);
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
}
