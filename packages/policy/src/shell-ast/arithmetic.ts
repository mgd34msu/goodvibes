import type { ShellNode } from './parser.ts';
import { MATTERS_RE } from './possible-values.ts';
import type { ShellWord } from './word-parser.ts';

/** The inside of `((…))`, which comes as commands. What it comes to isn't known, and it prints nothing. */
export interface Sum {
  /** What would be the programs in it for a shell that knows no sums: for that one it is a command in brackets. */
  readonly starts: readonly string[];
  /** Those of its words that do something by themselves. */
  readonly doing: readonly ShellWord[];
}

/** Whether a word does something by itself: there is a command in it, or it sets a variable. */
export const doesSomething = (raw: string): boolean => /[`(=]/.test(raw);

/** What a sum or a part of it can begin with, as far as that isn't put together. */
const BEGINS_A_SUM_RE = /^(?:[\w.+*/%!~=?:,^[\]-]|\$[#?]|\$\{#[\w@*[\]]+\})+$/;

/** Nothing when it could be something else than a sum. */
export function sumIn(node: ShellNode, isProgram: (name: string) => boolean): Sum | undefined {
  const words: ShellWord[] = [];
  const starts: string[] = [];
  let isOne = true;
  const go = (each: ShellNode): void => {
    switch (each.kind) {
      case 'pipeline': each.commands.forEach(go); return;
      case 'list': each.items.forEach((item) => go(item.node)); return;
      case 'command':
        if (each.words[0]) starts.push(each.words[0].raw);
        words.push(...each.assignments, ...each.words);
        break;
      case 'compound': isOne = false; break;
      default: go(each.body);
    }
    words.push(...each.redirects.map(({ target }) => target));
  };
  go(node);
  if (!isOne || starts.some((name) => !BEGINS_A_SUM_RE.test(name) || isProgram(name)) || words.some(({ raw }) => MATTERS_RE.test(raw))) return undefined;
  return { starts, doing: words.filter(({ raw }) => doesSomething(raw)) };
}
