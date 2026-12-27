/**
 * Where a script ends: at an `exit`, or an `exec` with a program, that it comes to in any case. What stands behind that is often the
 * packed contents of an installer. Only what ends it for certain counts: otherwise what stands behind it is carried out.
 */
import type { CommandNode, ListNode, parseCommandASTBounded, ShellNode, ShellRedirect } from './parser.ts';

/** With one of these it can go on behind them. */
const GOES_ON_RE = /\bexecfail\b|\benable\s+-\w*n|\balias\s[^\n]*\b(?:exit|exec)=|\b(?:exit|exec)\s*\(|\bfunction\s+(?:exit|exec)\b/;
/** With anything else, or with more than one word, bash only complains. */
const NUMBER_RE = /^(?:\d{1,18}|"?\$[?#]"?)$/;
const ONE_VALUE_RE = /^(?:\$(\w+)|\$\{(\w+)\}|"\$(\w+)"|"\$\{(\w+)\}")$/;
/** What stands for a program, whatever the variables hold that were in it. */
const PROGRAM_RE = /^["']|^[^{$`]*[\w./~]/;
/** Where one of these can't be worked out, only that line is given up. */
const SUM_RE = /\$\(\(|\$\[/;
/** In a script only when it has packed contents, or writes out an escape as it is. */
const PACKED_RE = /[\x00-\x08\x0e-\x1f\x7f\ufffd]/;

/** Part of a script, and the command that can end it there. */
export interface ScriptPart {
  readonly node: ShellNode;
  readonly end?: End | undefined;
}

export interface End {
  readonly name: 'exit' | 'exec';
  /** What decides about it as it is written: the number, or the program. */
  readonly word?: string | undefined;
  /** Something stands in front of it on the same line. When that can't be worked out, the whole line is given up. */
  readonly isBehindOthers: boolean;
}

/** What always works. Where a file can't be opened, neither `exit` nor `exec` is carried out. */
const isSafe = ({ operator, target }: ShellRedirect): boolean => operator.includes('<<') || target.raw === '/dev/null' || /^&?[012]$/.test(target.raw);

function endAt(node: ShellNode, isBehindOthers: boolean): End | undefined {
  if (node.kind !== 'command') return undefined;
  const [first, ...others] = node.words.map(({ raw }) => raw);
  if ((first !== 'exit' && first !== 'exec') || !node.redirects.every(isSafe) || [...node.assignments.map(({ raw }) => raw), ...others].some((raw) => SUM_RE.test(raw))) return undefined;
  if (first === 'exit') return others.length < 2 ? { name: first, word: others[0], isBehindOthers } : undefined;
  let at = 0;
  while (/^-[cl]*a?$/.test(others[at] ?? '')) at += others[at]!.endsWith('a') ? 2 : 1;
  const word = others[at];
  return word === undefined || word.startsWith('-') ? undefined : { name: first, word, isBehindOthers };
}

/** Whether the variable is only ever given a number, or none, in that script. */
function isAlwaysNumber(raw: string, script: string): boolean {
  const name = ONE_VALUE_RE.exec(raw)?.slice(1).find((each) => each !== undefined);
  if (name === undefined || /^\d/.test(name)) return false;
  const mentions = [...script.matchAll(new RegExp(`(?<![\\w$]|\\$\\{(?=\\w+\\}))${name}(?!\\w)(=(?:\\d{1,18}|"?\\\\?\\$\\?"?)(?=[\\s;&|)"'\`]|$))?`, 'g'))];
  return mentions.length > 0 && mentions.every(([, isNumber]) => isNumber !== undefined);
}

/** Whether that is a number, or nothing, as it is written. */
export const isNumber = (raw: string | undefined): boolean => raw === undefined || NUMBER_RE.test(raw);

/** The parts of what a script does, each up to a command that can end it. */
export function partsOfScript(node: ShellNode): readonly ScriptPart[] {
  const items: ListNode['items'] = node.kind === 'list' ? node.items : [{ node }];
  const parts: ScriptPart[] = [];
  let from = 0;
  items.forEach(({ node: each, operator }, i) => {
    const before = items[i - 1]?.operator;
    const end = operator === '&' || before === '&&' || before === '||' ? undefined : endAt(each, before === ';' || before === '&');
    if (!end) return;
    parts.push({ node: { kind: 'list', items: items.slice(from, i + 1) }, end });
    from = i + 1;
  });
  if (from === 0) return [{ node }];
  if (from < items.length) parts.push({ node: { kind: 'list', items: items.slice(from) } });
  return parts;
}

/** The same script without packed contents behind its end, which can keep all of it from being read. */
export function withoutPacked(script: string, parse: (text: string) => ReturnType<typeof parseCommandASTBounded>): string {
  const packed = script.search(PACKED_RE);
  if (packed < 0) return script;
  const own = script.slice(0, script.lastIndexOf('\n', packed) + 1);
  const read = parse(own);
  if (!read.ok || read.endsOtherwise || !read.ast || GOES_ON_RE.test(own)) return script;
  const isEnd = ({ end }: ScriptPart): boolean => end !== undefined && (end.name === 'exec' ? PROGRAM_RE.test((end.word ?? '').replace(/\$(?:\w+|\{\w+\})/g, '')) : isNumber(end.word) || isAlwaysNumber(end.word ?? '', own));
  return partsOfScript(read.ast).some(isEnd) ? own : script;
}
