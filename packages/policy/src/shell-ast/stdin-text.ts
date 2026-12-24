import type { ShellNode, ShellRedirect } from './parser.ts';
import { stripRedirectFdPrefix } from './tokenizer.ts';

/** What a program reads from the here-document or here-string attached to it. */
export function hereText(redirects: readonly ShellRedirect[]): string | undefined {
  for (const { operator, target } of redirects.toReversed()) {
    const op = stripRedirectFdPrefix(operator);
    if (op === '<<<') return target.value;
    if (op.startsWith('<<')) return (target.quotedHeredocBodies ?? target.heredocBodies)?.join('');
  }
  return undefined;
}

/** What `echo`, `printf` or `cat` with a here-document hands to the next program in a pipe. */
export function printedText(node: ShellNode): string | undefined {
  if (node.kind !== 'command') return undefined;
  const [program, ...args] = node.words.map((word) => word.value);
  if (program === 'cat') return args.every((arg) => arg === '-') ? hereText(node.redirects) : undefined;
  if (program === 'printf') return args.map((arg) => arg.replace(/\\n/g, '\n')).join('\n');
  if (program !== 'echo') return undefined;
  const from = args.findIndex((arg) => !/^-[neE]+$/.test(arg));
  return from < 0 ? undefined : args.slice(from).join(' ');
}
