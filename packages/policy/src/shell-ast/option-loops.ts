/*
 * What a script asks of its arguments in the loop in which it goes through its options, such as `while [ $# -gt 0 ]` and `case $1 in`.
 * An answer is only given where every shell gives the same one.
 */
import type { ListNode, ShellNode } from './parser.ts';

/** These decide how a loop goes on, or change the arguments, themselves or by what they carry out. */
const DECIDES = new Set(['shift', 'set', 'break', 'continue', 'exit', 'return', 'eval', 'source', '.']);
/** An argument, or how many there are, as such or with something cut off or put in its place. */
const ARGUMENT_RE = /\$(?:[#\d]|\{(?:#|\d+(?:[:#%+-][^{}$`"'\\]*)?)\})/g;
/** Marks for what isn't known and for what has a meaning of its own in a pattern. */
const MARKS_RE = /[\uE000-\uF8FF]/;
const NUMBER_RE = /^(?:0|[1-9]\d{0,14})$/;
export const ONE_NAME_RE = /^"?\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))"?$/;

/** Whether nothing but texts and arguments is in it, so that it comes to the same however often it is looked at. */
export const isOfArguments = (raw: string): boolean => !/[$`]|[<>]\(/.test(raw.replace(ARGUMENT_RE, ''));

export const hasMarks = (text: string): boolean => MARKS_RE.test(text);

export function canDecide(node: ShellNode): boolean {
  switch (node.kind) {
    case 'command': return node.words.some(({ value }) => DECIDES.has(value));
    case 'pipeline': return node.commands.some(canDecide);
    case 'list': return node.items.some((each) => canDecide(each.node));
    case 'compound': return node.body.some(canDecide);
    default: return canDecide(node.body);
  }
}

/** The parts of a list between which nothing depends on how the one before ended. */
export function partsOfList(items: ListNode['items']): Array<ListNode['items']> {
  const parts: Array<Array<ListNode['items'][number]>> = [];
  let isOpen = false;
  for (const item of items) {
    if (isOpen) parts.at(-1)!.push(item);
    else parts.push([item]);
    isOpen = item.operator === '&&' || item.operator === '||';
  }
  return parts;
}

/** What `[ … ]` says to these words. Nothing when that isn't only about texts and numbers. */
export function saidOf(words: readonly string[]): boolean | undefined {
  const [first = '', second = '', third = ''] = words;
  if (words.length < 2) return first !== '';
  if (words.length === 2) return first === '-n' ? second !== '' : first === '-z' || first === '!' ? second === '' : undefined;
  if (words.length > 3) return undefined;
  if (second === '=') return first === third;
  if (second === '!=') return first !== third;
  // Not every shell knows that sign.
  if (second === '==') return first === third ? undefined : false;
  if (!NUMBER_RE.test(first) || !NUMBER_RE.test(third)) return undefined;
  const more = Number(first) - Number(third);
  switch (second) {
    case '-eq': return more === 0;
    case '-ne': return more !== 0;
    case '-gt': return more > 0;
    case '-ge': return more >= 0;
    case '-lt': return more < 0;
    case '-le': return more <= 0;
    default: return undefined;
  }
}

/** The number that `((…))` asks for, as it is written, when it asks whether there is one or whether it is more than none. */
export function countAskedFor(node: ShellNode): string | undefined {
  // It is read as one in another.
  const sum = node.kind === 'subshell' && node.isSum && node.redirects.length === 0 && node.body.kind === 'subshell' ? node.body : undefined;
  const asks = sum?.redirects.length === 0 && sum.body.kind === 'command' && sum.body.assignments.length === 0 ? sum.body : undefined;
  const [count, sign, none, ...more] = asks?.words.map(({ raw }) => raw) ?? [];
  if (!asks || count === undefined || more.length > 0) return undefined;
  // The sign for greater reads as one that leads into a file there.
  const [than, ...others] = asks.redirects;
  const isMoreThanNone = than === undefined ? sign === undefined || (sign === '!=' && none === '0') : sign === undefined && than.operator === '>' && than.target.raw === '0';
  return others.length === 0 && isMoreThanNone ? count : undefined;
}
