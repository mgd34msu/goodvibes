/**
 * Files that a person has named in a message with an `@`. Their names are no Markdown: `@__init__.py` has no bold word in it.
 * A sign that nobody writes stands for each while the text is read, and is taken out again before it is drawn.
 */
import { mentionPlaces } from '@goodvibes/contracts/mentions';

/** The last of the characters that are free for private use. No font has icons there. */
const FIRST_SIGN = 0x100000;
const SIGNS = /([\u{100000}-\u{10FFFD}])/u;

interface TreeNode {
  [field: string]: unknown;
  children?: TreeNode[];
}

export interface WithoutNames {
  readonly text: string;
  /** Puts the names back into what was read, as a plugin of the Markdown reader. */
  readonly putBack: () => (tree: TreeNode) => void;
}

/** A text without the names of the files in it, or undefined when there are none. `known` are the files that went with it. */
export function withoutNames(text: string, known: ReadonlySet<string>): WithoutNames | undefined {
  const places = mentionPlaces(text, known);
  if (places.length === 0) return undefined;
  const names = new Map<string, string>();
  let code = FIRST_SIGN;
  let end = 0;
  const pieces = places.map((place) => {
    let sign = String.fromCodePoint(code);
    while (text.includes(sign)) sign = String.fromCodePoint(code += 1);
    code += 1;
    names.set(sign, text.slice(place.start, place.end));
    const piece = `${text.slice(end, place.start)}${sign}`;
    end = place.end;
    return piece;
  });

  const written = (value: string): string => value.split(SIGNS).map((piece) => names.get(piece) ?? piece).join('');
  const inText = (node: TreeNode): TreeNode[] => {
    if (node['type'] !== 'text' || typeof node['value'] !== 'string' || !SIGNS.test(node['value'])) return [node];
    return node['value'].split(SIGNS).filter(Boolean).map((piece) => {
      const name = names.get(piece);
      // A name can have several spaces in a row.
      return { type: 'text', value: name ?? piece, ...(name === undefined ? {} : { data: { hName: 'span', hProperties: { style: 'white-space: pre-wrap' } } }) };
    });
  };
  const visit = (node: TreeNode): void => {
    if (node.children) node.children = node.children.flatMap(inText);
    for (const [field, value] of Object.entries(node)) if (typeof value === 'string') node[field] = written(value);
    for (const child of node.children ?? []) visit(child);
  };
  return { text: `${pieces.join('')}${text.slice(end)}`, putBack: () => visit };
}
