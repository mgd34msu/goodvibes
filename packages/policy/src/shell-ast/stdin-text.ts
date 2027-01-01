import type { ShellNode, ShellRedirect } from './parser.ts';
import { stripRedirectFdPrefix } from './tokenizer.ts';
import type { ShellWord } from './word-parser.ts';

export interface PrintedText {
  readonly text: string;
  /** It comes out as it is written: with no variable, pattern or escape in it. */
  readonly isAsWritten: boolean;
}

const isPlain = ({ built, hasUnquotedGlob, value }: ShellWord): boolean => !built && !hasUnquotedGlob && !value.includes('\\');

/** What a program reads from the here-document or here-string attached to it. */
export function hereText(redirects: readonly ShellRedirect[]): string | undefined {
  for (const { operator, target } of redirects.toReversed()) {
    const op = stripRedirectFdPrefix(operator);
    if (op === '<<<') return target.value;
    if (op.startsWith('<<')) return (target.quotedHeredocBodies ?? target.heredocBodies)?.join('');
  }
  return undefined;
}

const isHereTextAsWritten = ({ operator, target }: ShellRedirect): boolean => (operator.endsWith('<<<')
  ? !target.built
  : target.quotedHeredocBodies !== undefined || (target.heredocBodies?.every((body) => !/[$`\\]/.test(body)) ?? false));

/** Whether `hereText`, or what comes through the pipe, is all that a program reads, and as it is written. */
export function readsAsWritten(redirects: readonly ShellRedirect[], piped: PrintedText | undefined): boolean {
  const last = redirects.findLast(({ operator }) => stripRedirectFdPrefix(operator).startsWith('<'));
  return last === undefined ? piped?.isAsWritten === true : /^0?<</.test(last.operator) && isHereTextAsWritten(last);
}

/** What `echo`, `printf` or `cat` with a here-document hands to the next program in a pipe. */
export function printedText(node: ShellNode): PrintedText | undefined {
  if (node.kind !== 'command') return undefined;
  const [program, ...args] = node.words.map((word) => word.value);
  const areWordsPlain = node.words.every(isPlain);
  if (program === 'cat') {
    const text = args.every((arg) => arg === '-') ? hereText(node.redirects) : undefined;
    return text === undefined ? undefined : { text, isAsWritten: readsAsWritten(node.redirects, undefined) };
  }
  if (program === 'printf') {
    return { text: args.map((arg) => arg.replace(/\\n/g, '\n')).join('\n'), isAsWritten: areWordsPlain && args.length === 1 && !args[0]!.includes('%') };
  }
  if (program !== 'echo') return undefined;
  const from = args.findIndex((arg) => !/^-[neE]+$/.test(arg));
  return from < 0 ? undefined : { text: args.slice(from).join(' '), isAsWritten: areWordsPlain };
}
