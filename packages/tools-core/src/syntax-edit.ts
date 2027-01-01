import { firstChars } from '@goodvibes/contracts';
import type { AstGrepNodeLike } from './code-scopes.ts';

/**
 * The new text of an edit by syntax: the replacement with the code that its placeholders stand for. What the match has at its end
 * without the target naming it stays, such as a semicolon, a comment or an `else`.
 */

type Parse = (source: string) => AstGrepNodeLike;

/** `$NAME` stands for one part of the code and `$$$NAME` for several. What `$$$` alone or a name with `_` in front stands for isn't kept. */
const PLACEHOLDER_RE = /\$\$\$(?:([A-Z_][A-Z0-9_]*)(?!\w)|(?![\w{]))|\$([A-Z_][A-Z0-9_]*)(?!\w)/g;

const placeholdersIn = (text: string): ReadonlySet<string> => new Set([...text.matchAll(PLACEHOLDER_RE)].map(([whole]) => whole));

/** The placeholders of the new text that the target keeps nothing for. One that is in the file itself is text and stays as it is written. */
export function unknownPlaceholders(content: string, nodes: readonly AstGrepNodeLike[], find: string, template: string): string[] {
  const inTarget = placeholdersIn(find);
  const kept = new Set([...inTarget].map((whole) => whole.replace(/^\$+/, '')).filter((name) => name !== '' && !name.startsWith('_')));
  const unknown = [...placeholdersIn(template)].filter((whole) => !kept.has(whole.replace(/^\$+/, '')));
  if (unknown.length === 0) return unknown;
  const inFile = placeholdersIn(content);
  return unknown.filter((whole) => !inFile.has(whole) || (inTarget.has(whole) && !nodes.some((node) => placeholdersIn(node.text()).has(whole))));
}

/** The target with a name for every placeholder that has none, so that it can be told what each of them stands for. */
export function withEveryName(target: string, parse: Parse): string {
  if (!/\$_|\$\$\$(?![A-Z])/.test(target)) return target;
  let name = 'UNNAMED';
  while (target.includes(name)) name += '_';
  const places = new Map(parse(target).findAll({ rule: { regex: '^\\$(?:_[A-Z0-9_]*|\\$\\$(?:_[A-Z0-9_]*)?)$' } }).map((one) => [one.range().start.index, one.text()]));
  let named = '';
  let at = 0;
  for (const [index, whole] of [...places].sort(([a], [b]) => a - b)) {
    named += `${target.slice(at, index)}${whole.startsWith('$$$') ? '$$$' : '$'}${name}${index}`;
    at = index + whole.length;
  }
  return named + target.slice(at);
}

/** What a placeholder stands for. */
interface Part {
  readonly start: number;
  readonly end: number;
  /** Where its code ends. Behind that it has only comments. */
  readonly codeEnd: number;
  readonly isList: boolean;
  /** Whether a comma has to come before the next one of a list. */
  readonly takesComma: boolean;
}

/** Where the code of a part ends. The parser takes a comment behind it for a piece of it, however deep: the one in `() => {} // why` belongs to the braces. */
function codeEndOf(content: string, part: AstGrepNodeLike): number {
  let node = part;
  for (;;) {
    const end = node.range().end.index;
    const children = node.children();
    const last = children.findLast((child) => child.kind() !== 'comment');
    // Some of a number with its unit is in no piece of its own.
    if (!last || (last === children.at(-1) && content.slice(last.range().end.index, end).trim() !== '')) return end;
    node = last;
  }
}

function partsOf(content: string, match: AstGrepNodeLike, target: string): ReadonlyMap<string, Part> {
  const parts = new Map<string, Part>();
  for (const [, many, one] of target.matchAll(PLACEHOLDER_RE)) {
    const name = many ?? one;
    if (name === undefined) continue;
    const single = many === undefined ? match.getMatch(name) : null;
    let nodes = many === undefined ? (single ? [single] : []) : match.getMultipleMatches(name);
    // With a comment behind a block, its closing brace is given as the last one of the list in it.
    const closing = nodes.findIndex((node) => /^[)\]}]$/.test(String(node.kind())));
    if (closing >= 0) nodes = nodes.slice(0, closing);
    const [first, final] = [nodes[0], nodes.at(-1)];
    if (!first || !final) continue;
    const last = nodes.findLast((node) => node.kind() !== 'comment');
    const start = first.range().start.index;
    parts.set(name, { start, end: final.range().end.index, codeEnd: last ? codeEndOf(content, last) : start, isList: many !== undefined, takesComma: last !== undefined && last.kind() !== ',' });
  }
  return parts;
}

/** The target with the code that its placeholders stand for: all that it names of the match. A list without anything in it has no comma of its own there. */
function codeNamed(content: string, target: string, parts: ReadonlyMap<string, Part>): { readonly text: string; readonly ends: readonly { readonly name: string; readonly at: number }[] } {
  const ends: { name: string; at: number }[] = [];
  let text = '';
  let at = 0;
  for (const { 0: whole, 1: many, 2: one, index } of target.matchAll(PLACEHOLDER_RE)) {
    text += target.slice(at, index);
    at = index + whole.length;
    const name = many ?? one;
    const part = name === undefined ? undefined : parts.get(name);
    if (part && name !== undefined) {
      text += content.slice(part.start, part.end);
      ends.push({ name, at: text.length });
    } else if (many === undefined) {
      text += whole;
    } else {
      const comma = /^\s*,/.exec(target.slice(at));
      if (comma) at += comma[0].length;
      else if (text.trimEnd().endsWith(',')) text = text.trimEnd().slice(0, -1);
    }
  }
  return { text: text + target.slice(at), ends };
}

interface LeftOut {
  /** Where the code ends that the target names. */
  readonly codeEnd: number;
  /** How the statement goes on behind that, such as with an `else`. */
  readonly rest: string;
  readonly isElse: boolean;
  /** The semicolon and the comments at the end of the match. */
  readonly ending: string;
  readonly hasSemicolon: boolean;
  /** Comments further inside, with the placeholder before them. */
  readonly comments: readonly { readonly text: string; readonly after: string | undefined }[];
  /** Words further inside, such as `async`. */
  readonly words: readonly string[];
}

const isInWord = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_$]/u.test(char);
const isCode = (node: AstGrepNodeLike): boolean => node.kind() !== 'comment' && node.kind() !== ';';

/** What the match has and the target doesn't name. The parser passes over that at the end of a statement, also of one inside the match. */
function leftOutOf(content: string, match: AstGrepNodeLike, target: string, parts: ReadonlyMap<string, Part>): LeftOut {
  const matchEnd = match.range().end.index;
  const named = codeNamed(content, target, parts);
  const text = named.text.trimEnd();
  const leftOut: { readonly node: AstGrepNodeLike; readonly at: number }[] = [];
  let at = 0;
  let codeEnd = match.range().start.index;
  const visit = (node: AstGrepNodeLike): void => {
    const { start, end } = node.range();
    const own = content.slice(start.index, end.index).trim();
    if (own === '') return;
    while (at < text.length && text[at]!.trim() === '') at += 1;
    if (text.startsWith(own, at) && !(isInWord(own.at(-1)) && isInWord(text[at + own.length]))) {
      at += own.length;
      codeEnd = end.index;
      return;
    }
    const children = node.children();
    if (children.length === 0) leftOut.push({ node, at });
    else for (const child of children) visit(child);
  };
  visit(match);
  // The code can't be followed by the target, so nothing is known about the rest of it.
  if (at < text.length) return { codeEnd: matchEnd, rest: '', isElse: false, ending: '', hasSemicolon: false, comments: [], words: [] };
  const last = named.ends.at(-1);
  const lastPart = last?.at === text.length ? parts.get(last.name) : undefined;
  if (lastPart && !lastPart.isList && lastPart.end === codeEnd) codeEnd = lastPart.codeEnd;
  const atEnd = leftOut.filter((one) => one.at === text.length).map(({ node }) => node);
  const restEnd = atEnd.findLast(isCode)?.range().end.index ?? codeEnd;
  // What is left out inside, together where nothing of the target stands between.
  const inside = new Map<number, AstGrepNodeLike[]>();
  for (const one of leftOut.slice(0, leftOut.length - atEnd.length)) {
    const together = inside.get(one.at);
    if (together) together.push(one.node);
    else inside.set(one.at, [one.node]);
  }
  const comments: { text: string; after: string | undefined }[] = [];
  const words: string[] = [];
  for (const [place, nodes] of inside) {
    const [from, to] = [nodes.findIndex(isCode), nodes.findLastIndex(isCode)];
    const code = from < 0 ? '' : content.slice(nodes[from]!.range().start.index, nodes[to]!.range().end.index);
    if (/[\p{L}\p{N}_$?*]/u.test(code)) words.push(code);
    const after = named.ends.findLast((end) => end.at <= place)?.name;
    for (const [i, node] of nodes.entries()) if (node.kind() === 'comment' && (from < 0 || i < from || i > to)) comments.push({ text: node.text(), after });
  }
  return {
    codeEnd,
    rest: content.slice(codeEnd, restEnd),
    isElse: atEnd.find(isCode)?.kind() === 'else',
    ending: content.slice(restEnd, matchEnd),
    hasSemicolon: atEnd.at(-1)?.kind() === ';',
    comments,
    words,
  };
}

/** Whether comments end with a `//` one, which takes in whatever comes behind it on its line. */
function isLineOpen(comments: string): boolean {
  for (let at = 0; at < comments.length;) {
    if (comments[at]!.trim() === '') {
      at += 1;
      continue;
    }
    const isToLineEnd = comments.startsWith('//', at);
    if (!isToLineEnd && !comments.startsWith('/*', at)) return false;
    const end = isToLineEnd ? comments.indexOf('\n', at) : comments.indexOf('*/', at + 2);
    if (end < 0) return isToLineEnd;
    at = end + (isToLineEnd ? 1 : 2);
  }
  return false;
}

/** What has to stand on the line of the code before it. */
const SAME_LINE_RE = /^\s*(?:(?:as|satisfies|is|extends)(?![\p{L}\p{N}_$])|=>|\+\+|--|!(?!=)|\[\s*\])/u;

/** The comment in front of `rest`, which stays code: the line ends behind the comment, or it is written as one that ends by itself. */
function closed(comment: string, rest: string, isInLine: boolean): string {
  if (!isLineOpen(comment) || /^[^\S\n]*(?:\n|\/\/|$)/.test(rest)) return comment;
  const [, space = '', words] = /^(\s*)\/\/([^\n]*)$/.exec(comment) ?? [];
  if (words === undefined || !(isInLine || SAME_LINE_RE.test(rest))) return `${comment}\n`;
  return `${space}/*${words.trimEnd().replaceAll('*/', '* /')} */`;
}

/** How much of a text can't be read as code. What the parser puts in for something missing is empty. */
const mistakesIn = (root: AstGrepNodeLike): number => root.findAll({ rule: { any: [{ kind: 'ERROR' }, { regex: '^$' }] } }).length;

/** Lets the statement that stands there now go on as the one in the file does, or tells that it can't. */
function withRest(text: string, { rest, isElse }: LeftOut, kind: unknown, parse: Parse): string | undefined {
  const root = parse(text);
  const statements = root.children().filter((child) => child.kind() !== 'comment');
  const statement = statements.find((child) => child.kind() === kind) ?? (statements.length === 1 ? statements[0] : undefined);
  if (!statement) return undefined;
  const end = codeEndOf(text, statement);
  // Before an `else` the semicolon belongs to the statement in front of it.
  const at = isElse ? end : text.slice(0, end).replace(/\s*;$/, '').length;
  const longer = `${text.slice(0, at)}${rest}${text.slice(at)}`;
  const mistakes = mistakesIn(parse(longer));
  return mistakes > 0 && mistakes > mistakesIn(root) ? undefined : longer;
}

/** Puts the ending at what stands there now: a semicolon at the code, unless that takes none, such as a block, and comments behind everything. */
function withEnding(text: string, { ending, hasSemicolon }: LeftOut, rest: string, parse: Parse): string {
  if (ending === '') return text;
  const last = parse(text).children().findLast((child) => child.kind() !== 'comment');
  const end = last ? codeEndOf(text, last) : 0;
  let [comments, shown] = [ending, text];
  if (hasSemicolon) {
    comments = ending.slice(0, -1).trimEnd();
    if (end > 0) {
      const body = text.slice(0, end).replace(/\s*;$/, '');
      const ended = parse(`${body};`).children().at(-1);
      if (ended?.kind() !== 'empty_statement' && ended?.text() !== ';') return `${body}${ending}${text.slice(end)}`;
      shown = `${body}${text.slice(end)}`;
    }
  }
  if (comments === '') return shown;
  const words = shown.trimEnd();
  const space = shown.slice(words.length);
  const isBehindComment = isLineOpen(text.slice(end).trimEnd()) && !comments.trimStart().startsWith('//');
  return `${words}${isBehindComment ? '\n' : ''}${closed(comments, space + rest, true)}${space}`;
}

/** Where code is only text, or where a comment would be text. */
const TEXT_KINDS: ReadonlySet<unknown> = new Set(['comment', 'string', 'string_fragment', 'template_string', 'template_literal_type', 'escape_sequence', 'regex_pattern', 'jsx_text', 'jsx_element', 'jsx_fragment']);

interface Piece {
  text: string;
  readonly kind: 'code' | 'comment' | 'comment at the end';
}

export interface NewText {
  readonly text: string;
  /** Code that the target didn't name and that stands behind the new text now. */
  readonly kept: string;
  /** Code that the target didn't name and that has no place in the new text. */
  readonly gone: readonly string[];
}

/** What the agent has to know about new texts for places where the target names only some of the code. */
export function aboutUnnamedCode(texts: readonly NewText[]): string[] {
  const all = (parts: readonly string[]): string => [...new Set(parts)].map((part) => `\`${part}\``).join(', ');
  const [kept, gone] = [all(texts.flatMap((one) => one.kept || [])), all(texts.flatMap((one) => one.gone))];
  return [
    // That is in the file, so its beginning is enough. What is gone is told in full.
    ...(kept ? [`The code goes on behind what the target names. This was kept behind the new text: ${firstChars(kept, 300)}${kept.length > 300 ? ' …' : ''}`] : []),
    ...(gone ? [`The code had more in it than the target names. This is gone from the file now, so put it back if it is still needed: ${gone}`] : []),
  ];
}

/** Tells the new text for each match of the target. */
export function newTextBySyntax(target: string, template: string, parse: Parse): (content: string, match: AstGrepNodeLike) => NewText {
  const lists = new Set([...target.matchAll(PLACEHOLDER_RE)].map(([, many]) => many));
  const placeholders = [...template.matchAll(PLACEHOLDER_RE)];
  let templateRoot: AstGrepNodeLike | undefined;
  const isInText = (at: number): boolean => {
    let node: AstGrepNodeLike | undefined = templateRoot ??= parse(template);
    let kind: unknown;
    while (node) {
      kind = node.kind();
      node = node.children().find((child) => child.range().start.index <= at && at < child.range().end.index);
    }
    return TEXT_KINDS.has(kind);
  };
  /** Where a comment can stand behind what the template has at `from`: at the end of that line, or of everything. */
  const commentPlace = (from: number): number => {
    let at = template.indexOf('\n', from);
    while (at >= 0 && isInText(at)) at = template.indexOf('\n', at + 1);
    if (at < 0) return template.trimEnd().length;
    return template[at - 1] === '\r' ? at - 1 : at;
  };

  return (content, match) => {
    const parts = partsOf(content, match, target);
    const leftOut = leftOutOf(content, match, target, parts);
    // Between tags, a comment at the end would be shown on the page.
    const isInJsx = leftOut.comments.length > 0 && /^jsx_(?:element|fragment)$/.test(String(match.parent()?.kind()));
    const pieces: Piece[] = [];
    const waiting: { readonly at: number; readonly text: string }[] = [];
    let at = 0;
    const addTemplate = (to: number): void => {
      for (let next = waiting[0]; next && next.at <= to; next = waiting[0]) {
        waiting.shift();
        const place = Math.max(at, next.at);
        pieces.push({ text: template.slice(at, place), kind: 'code' }, { text: next.text, kind: 'comment at the end' });
        at = place;
      }
      pieces.push({ text: template.slice(at, to), kind: 'code' });
      at = to;
    };
    // What was put in is never looked through for placeholders again.
    for (const [i, { 0: whole, 1: many, 2: one, index }] of placeholders.entries()) {
      addTemplate(index);
      at = index + whole.length;
      const name = many ?? one;
      const part = name === undefined ? undefined : parts.get(name);
      if (name === undefined || (!part && !lists.has(name))) {
        pieces.push({ text: whole, kind: 'code' });
        continue;
      }
      const [separator = '', space = '', sign = ''] = /^(\s*)([,;])/.exec(template.slice(at)) ?? [];
      if (!part) {
        // Between the parts of a list there is one comma, wherever a placeholder for several stands in it.
        if (sign === ',') at += separator.length + (/^\s*/.exec(template.slice(at + separator.length))?.[0].length ?? 0);
        else dropLastComma(pieces);
        continue;
      }
      const end = part.isList ? part.end : Math.max(part.codeEnd, Math.min(part.end, leftOut.codeEnd));
      const behind = content.slice(part.codeEnd, end);
      // In a line comment the comma would be lost, and so would what comes next.
      const isOpen = isLineOpen(behind) && !isInText(index);
      const isSignTaken = sign === ',' ? part.isList || isOpen : sign === ';' && isOpen;
      if (isSignTaken) at += space.length + sign.length;
      const isSignPut = isSignTaken && (sign === ';' || !part.isList || part.takesComma);
      pieces.push({ text: `${content.slice(part.start, isOpen ? part.codeEnd : end)}${isSignPut ? sign : ''}`, kind: 'code' });
      if (isOpen) pieces.push({ text: behind, kind: 'comment' });
      if (placeholders.findLastIndex((other) => (other[1] ?? other[2]) === name) !== i) continue;
      for (const { text } of leftOut.comments.filter(({ after }) => after === name)) {
        if (isInJsx) pieces.push({ text: ` ${text}`, kind: 'comment' });
        else waiting.push({ at: commentPlace(at), text: ` ${text}` });
      }
    }
    for (const { text, after } of leftOut.comments) {
      if (after !== undefined && placeholders.some((other) => (other[1] ?? other[2]) === after)) continue;
      waiting.push({ at: template.trimEnd().length, text: isInJsx ? `{${closed(text, '}', true)}}` : ` ${text}` });
    }
    addTemplate(template.length);

    const rest = content.slice(match.range().end.index);
    let text = '';
    for (const { text: own, kind } of pieces.reverse()) {
      text = `${kind === 'code' ? own : closed(own, text.trim() === '' ? text + rest : text, kind === 'comment at the end')}${text}`;
    }
    const longer = leftOut.rest === '' ? undefined : withRest(text, leftOut, match.kind(), parse);
    return {
      text: withEnding(longer ?? text, leftOut, rest, parse),
      kept: longer === undefined ? '' : leftOut.rest.trim(),
      gone: longer === undefined && leftOut.rest !== '' ? [...leftOut.words, leftOut.rest.trim()] : leftOut.words,
    };
  };
}

/** The comma before a list without anything in it, also when a comment stands behind that comma. */
function dropLastComma(pieces: Piece[]): void {
  const index = pieces.findLastIndex(({ kind, text }) => kind === 'code' && text.trim() !== '');
  const before = pieces[index]?.text.trimEnd();
  if (!before?.endsWith(',')) return;
  pieces[index]!.text = before.slice(0, -1);
  for (const piece of pieces.slice(index + 1)) if (piece.kind === 'code') piece.text = '';
}
