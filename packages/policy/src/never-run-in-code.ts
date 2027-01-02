/**
 * The entries of the never-run list in code for Python, JavaScript and the like. A command that stands in a call which starts a
 * program is checked as a command. In the rest of the code only the words of an entry can be looked for.
 */

import { basename } from 'node:path';
import { isFilledIn, LANGUAGES, openingBefore, readSource, receiverBefore, TooMuch } from './code-deletions.ts';
import { unquoteShellRuleWord } from './command-expansion.ts';
import { decodeInlineCodeEscapes } from './inline-code-inspection.ts';
import type { CompiledNeverRunPattern, PolicyRequest } from './policy-types.ts';

/** Calls that show a text and do nothing else with it. */
const SHOWS_RE = /^(?:print|logging\.\w+|console\.\w+)$/;
/** With one of these, such a call can be another one, or what it shows can go to a program. */
const SHOWS_ELSEWHERE_RE = /\b(?:print|logging|console)(?:\.\w+)?\s*=(?!=)|\b(?:as|def|function|class)\s+(?:print|logging|console)\b|\bstd(?:out|err)\b/;

/** The code without its comments and without the texts that it only shows. Spaces stand in their place. */
export function withoutShownTexts(code: string, languageName: string): string {
  const language = LANGUAGES[languageName];
  if (language === undefined) return code;
  const source = readSource(code, language);
  const { bare, brackets, texts } = source;
  const canShowElsewhere = SHOWS_ELSEWHERE_RE.test(bare);
  const shows = new Map<number, boolean>();
  const onlyShows = (open: number): boolean => {
    const known = shows.get(open);
    if (known !== undefined) return known;
    const is = bare[open] === '(' && SHOWS_RE.test(receiverBefore(source, open).trim())
      && !/\bfile\s*=/.test(bare.slice(open, brackets.closed.get(open) ?? bare.length));
    shows.set(open, is);
    return is;
  };
  let rest = '';
  let from = 0;
  try {
    for (const { start, end } of texts) {
      const text = code.slice(start, end);
      const open = canShowElsewhere || isFilledIn(text, language) ? undefined : openingBefore(brackets, start);
      rest += bare.slice(from, start) + (open !== undefined && onlyShows(open) ? ' '.repeat(text.length) : text);
      from = end;
    }
  } catch (err) {
    if (err instanceof TooMuch) return code;
    throw err;
  }
  return rest + bare.slice(from);
}

/** Whether the words of an entry stand in a text in their order, not far from each other. */
export function hasWordsOf(pattern: string, text: string): boolean {
  const [program, ...args] = pattern.trim().split(/\s+/).map((word) => unquoteShellRuleWord(word).toLowerCase()).filter(Boolean);
  if (program === undefined) return false;
  const words = text.split(/[^A-Za-z0-9_./+:=@-]+/).filter(Boolean).map((word) => word.toLowerCase());
  const name = basename(program);
  return words.some((word, at) => {
    if (basename(word) !== name) return false;
    let found = 0;
    for (const next of words.slice(at + 1, at + 13)) if (found < args.length && next === args[found]) found += 1;
    return found === args.length;
  });
}

/** What the agent's code tools are given is written in. */
export function codeLanguageOf({ toolName, rawInput }: PolicyRequest): string {
  const runtime = rawInput?.['runtime'];
  return /python/i.test(toolName) ? 'python' : typeof runtime === 'string' ? runtime : 'javascript';
}

/** Why code of the agent's code tools isn't run when it names an entry. */
export function namesNeverRun(code: string, languageName: string, entries: readonly CompiledNeverRunPattern[]): string | undefined {
  if (entries.length === 0) return undefined;
  const text = withoutShownTexts(code, languageName);
  const forms = [...new Set([text, decodeInlineCodeEscapes(text)])];
  const entry = entries.find(({ re, pattern }) => forms.some((form) => re.test(form) || hasWordsOf(pattern, form)));
  return entry && `Blocked by ${entry.label}: this code names it.`;
}
