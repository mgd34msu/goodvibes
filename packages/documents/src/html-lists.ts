/** What stands before the entries of lists in HTML: the numbers and letters that a browser shows, and `-` for every other sign. */
import { attribute } from './html-attribute.ts';
import { listNumber } from './list-numbers.ts';

type Mark = 'none' | 'sign' | 'number' | 'letter' | 'LETTER' | 'roman' | 'ROMAN';

/** As the attribute `type` and as the style of a list or an entry names them. */
const MARKS: ReadonlyMap<string, Mark> = new Map<string, Mark>([
  ['1', 'number'], ['a', 'letter'], ['A', 'LETTER'], ['i', 'roman'], ['I', 'ROMAN'],
  ['none', 'none'], ['disc', 'sign'], ['circle', 'sign'], ['square', 'sign'], ['decimal', 'number'],
  ['lower-alpha', 'letter'], ['lower-latin', 'letter'], ['upper-alpha', 'LETTER'], ['upper-latin', 'LETTER'],
  ['lower-roman', 'roman'], ['upper-roman', 'ROMAN'],
]);
const STYLE = /(?:^|;)\s*list-style(?:-type)?\s*:([^;]*)/gi;

function markOf(tag: string): Mark | undefined {
  const styles = [...(attribute(tag, 'style') ?? '').matchAll(STYLE)].flatMap(([, said = '']) => said.toLowerCase().split(/\s+/));
  const styled = styles.findLast((word) => word.length > 1 && MARKS.has(word));
  return MARKS.get(styled ?? attribute(tag, 'type')?.trim() ?? '');
}

/** An open list. */
export interface HtmlList {
  readonly mark: Mark;
  readonly step: 1 | -1;
  /** That of its last entry. */
  number: number;
}

function wholeNumber(tag: string, name: string): number | undefined {
  const written = /^\s*([+-]?\d+)/.exec(attribute(tag, name) ?? '')?.[1];
  return written !== undefined && Number.isSafeInteger(Number(written)) ? Number(written) : undefined;
}

/** Whether it counts down from the number of its entries. */
export const countsDownFromItsLength = (name: string, tag: string): boolean =>
  name === 'ol' && attribute(tag, 'reversed') !== undefined && wholeNumber(tag, 'start') === undefined;

/** `entries`: how many it has, which only a list needs that `countsDownFromItsLength`. */
export function openList(name: string, tag: string, entries = 1): HtmlList {
  const step = name === 'ol' && attribute(tag, 'reversed') !== undefined ? -1 : 1;
  const first = (name === 'ol' ? wholeNumber(tag, 'start') : undefined) ?? (step === -1 ? entries : 1);
  return { mark: markOf(tag) ?? (name === 'ol' ? 'number' : 'sign'), step, number: first - step };
}

/** `z` is followed by `aa` and `ab`. */
function inLetters(number: number): string {
  let said = '';
  for (let rest = number; rest > 0; rest = Math.floor((rest - 1) / 26)) said = String.fromCharCode(97 + ((rest - 1) % 26)) + said;
  return said;
}

/** As browsers do, in digits where letters can't say it. */
function numberAs(mark: Mark, number: number): string {
  if (number < 1) return String(number);
  if (mark === 'letter' || mark === 'LETTER') return mark === 'letter' ? inLetters(number) : inLetters(number).toUpperCase();
  if ((mark === 'roman' || mark === 'ROMAN') && number < 4_000) return listNumber(number, mark === 'roman' ? 'lowerRoman' : 'upperRoman');
  return String(number);
}

/** Count the next entry of the list, and say what stands before it; empty when nothing does. */
export function signOfEntry(list: HtmlList | undefined, tag: string): string {
  if (!list) return '- ';
  list.number = wholeNumber(tag, 'value') ?? list.number + list.step;
  const mark = markOf(tag) ?? list.mark;
  return mark === 'none' ? '' : mark === 'sign' ? '- ' : `${numberAs(mark, list.number)}. `;
}

/** After so many tags, something else has its turn. */
const TAGS_AT_ONCE = 256;

/** How many entries each list has that begins at `from` or behind it, by the place where it begins. */
export function* entriesOfLists(html: string, from: number): Generator<void, ReadonlyMap<number, number>> {
  const next = /<(?:!--|(\/?)(ol|ul|menu|li)(?=[\s/>]))/gi;
  const entries = new Map<number, number>();
  const open: number[] = [];
  let tags = 0;
  next.lastIndex = from;
  for (let found = next.exec(html); found; found = next.exec(html)) {
    tags += 1;
    if (tags % TAGS_AT_ONCE === 0) yield;
    const { 1: slash, 2: name, index } = found;
    if (name === undefined) {
      const end = html.indexOf('-->', index + 2);
      if (end === -1) break;
      next.lastIndex = end + 3;
    } else if (name.toLowerCase() !== 'li') {
      if (slash) open.pop();
      else {
        open.push(index);
        entries.set(index, 0);
      }
    } else if (!slash && open.length > 0) {
      const list = open.at(-1)!;
      entries.set(list, entries.get(list)! + 1);
    }
  }
  return entries;
}
