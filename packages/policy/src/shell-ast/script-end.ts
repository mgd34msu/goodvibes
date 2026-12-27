/**
 * Where a script ends: at an `exit`, or an `exec` with a program, that it comes to in any case. What stands behind that is often the
 * packed contents of an installer.
 */
import type { ListNode, parseCommandASTBounded, ShellNode } from './parser.ts';

/** With one of these it can go on behind them. */
const GOES_ON_RE = /\bexecfail\b|\benable\s+-\w*n|\balias\s[^\n]*\b(?:exit|exec)=|\b(?:exit|exec)\s*\(|\bfunction\s+(?:exit|exec)\b/;
/** With more than one `exit` only complains. */
const ONE_WORD_RE = /^(?:\d+|\$\?|\$\{?\w+\}?|"[^"]*")$/;
/** What stands for a program, whatever the variables hold that were in it. */
const PROGRAM_RE = /^["']|^[^{$`]*[\w./~]/;
/** In a script only when it has packed contents, or writes out an escape as it is. */
const PACKED_RE = /[\x00-\x08\x0e-\x1f\x7f\ufffd]/;

function isEnd(node: ShellNode): boolean {
  if (node.kind !== 'command') return false;
  const [first, ...others] = node.words.map(({ raw }) => raw);
  if (first === 'exit') return others.length === 0 || (others.length === 1 && ONE_WORD_RE.test(others[0]!));
  if (first !== 'exec') return false;
  let at = 0;
  while (others[at]?.startsWith('-')) at += others[at] === '-a' ? 2 : 1;
  return PROGRAM_RE.test((others[at] ?? '').replace(/\$(?:\w+|\{\w+\})/g, ''));
}

/** The same as below, when it does end somewhere in any case. */
function upToEnd(node: ShellNode, script: string): ShellNode | undefined {
  const items: ListNode['items'] = node.kind === 'list' ? node.items : [{ node }];
  const end = items.findIndex(({ node: each, operator }, i) => {
    const before = items[i - 1]?.operator;
    return operator !== '&' && before !== '&&' && before !== '||' && isEnd(each);
  });
  if (end < 0 || GOES_ON_RE.test(script)) return undefined;
  return node.kind !== 'list' || end === items.length - 1 ? node : { kind: 'list', items: items.slice(0, end + 1) };
}

/** What is carried out of a script with this text. */
export const upToItsEnd = (node: ShellNode, script: string): ShellNode => upToEnd(node, script) ?? node;

/** The same script without packed contents behind its end, which can keep all of it from being read. */
export function withoutPacked(script: string, parse: (text: string) => ReturnType<typeof parseCommandASTBounded>): string {
  const packed = script.search(PACKED_RE);
  if (packed < 0) return script;
  const own = script.slice(0, script.lastIndexOf('\n', packed) + 1);
  const read = parse(own);
  return read.ok && !read.endsOtherwise && read.ast && upToEnd(read.ast, own) ? own : script;
}
