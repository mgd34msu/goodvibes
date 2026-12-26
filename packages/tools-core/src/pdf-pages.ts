/** The pages of a PDF for a model that does not get the whole file: as many as there is room for. */
import { firstChars } from '@goodvibes/contracts';
import type { PdfPage } from '@goodvibes/documents/pdf';
import type { EncodedPicture } from '@goodvibes/documents/pictures';

/** What a picture takes in a conversation. */
export const PICTURE_TOKENS = 1_600;

const CHINESE_JAPANESE_KOREAN = /[\u1100-\u11ff\u2e80-\ud7ff\uf900-\ufaff\uff00-\uffef]/g;
const NOT_LATIN = /[^\u0000-\u024f]/g;

/** About how much of a model's window a text takes. */
export function tokensOfText(text: string): number {
  const wide = text.match(CHINESE_JAPANESE_KOREAN)?.length ?? 0;
  const other = (text.match(NOT_LATIN)?.length ?? 0) - wide;
  return Math.ceil(wide + other / 2.5 + (text.length - wide - other) / 4);
}

/** What a page takes: its text with "Page 1:" before it, and its picture. */
export const tokensOfPage = (page: PdfPage, hasPicture: boolean): number =>
  tokensOfText(page.text) + 5 + (page.isDrawn && hasPicture ? PICTURE_TOKENS : 0);

export interface PageRange {
  /** The first page is 1. */
  readonly first: number;
  readonly last?: number | undefined;
}

/** A PDF, or some pages of one as a PDF of their own. */
export interface PdfOrPart {
  readonly pages?: PageRange | undefined;
  /** How many pages the whole PDF has, when only `pages` of it are here. */
  readonly partOf?: number | undefined;
}

/** How many pages of the whole PDF come before the first one that is here. */
export const pagesBefore = ({ pages, partOf }: PdfOrPart): number => (partOf === undefined ? 0 : (pages?.first ?? 1) - 1);

/** The pages of the whole PDF, so that each has its number in there. Those that are not here are empty. */
export function pagesOfWhole(read: readonly PdfPage[], file: PdfOrPart): readonly PdfPage[] {
  if (file.partOf === undefined) return read;
  const nothing: PdfPage = { text: '', isDrawn: false };
  const before = pagesBefore(file);
  const after = Math.max(0, file.partOf - before - read.length);
  return [...new Array<PdfPage>(before).fill(nothing), ...read, ...new Array<PdfPage>(after).fill(nothing)];
}

export interface PageLimits {
  readonly maxTokens: number;
  readonly maxPages?: number | undefined;
  /** How many pages there can be a picture of. */
  readonly maxPictures: number;
  readonly tokensOf: (page: PdfPage, hasPicture: boolean) => number;
}

export interface PageChoice {
  readonly pages: readonly PdfPage[];
  readonly first: number;
  /** Up to which page there is room. */
  readonly last: number;
  /** Up to which page it should go. */
  readonly wanted: number;
  /** The pages that are to be drawn, those first that have no text. */
  readonly toDraw: readonly number[];
  /** How much of the text of the first page there is room for, when there is none for all of it. */
  readonly maxChars?: number | undefined;
}

const numbersFrom = (first: number, last: number): number[] => Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i);

/** What goes along of the pages `range`: at least the first of them. */
export function choosePages(pages: readonly PdfPage[], range: PageRange | undefined, { maxTokens, maxPages = Infinity, maxPictures, tokensOf }: PageLimits): PageChoice {
  const first = range?.first ?? 1;
  const wanted = Math.min(range?.last ?? pages.length, pages.length);
  let last = first;
  let tokens = 0;
  let drawn = 0;
  for (const number of numbersFrom(first, wanted)) {
    const page = pages[number - 1]!;
    const hasPicture = page.isDrawn && drawn < maxPictures;
    tokens += tokensOf(page, hasPicture);
    if (number > first && (tokens > maxTokens || number - first >= maxPages)) break;
    drawn += hasPicture ? 1 : 0;
    last = number;
  }
  const withSomething = numbersFrom(first, last).filter((number) => pages[number - 1]!.isDrawn);
  const hasText = (number: number): boolean => pages[number - 1]!.text !== '';
  const isTooMuch = last === first && tokensOf(pages[first - 1]!, maxPictures > 0) > maxTokens;
  return {
    pages,
    first,
    last,
    wanted,
    toDraw: isTooMuch && hasText(first)
      ? []
      : [...withSomething.filter((n) => !hasText(n)), ...withSomething.filter(hasText)].slice(0, maxPictures),
    ...(isTooMuch ? { maxChars: Math.max(400, maxTokens * 3) } : {}),
  };
}

/** The pixels of the longer side of a page. A scan has to be read from its picture alone; providers draw both down to about as much. */
const SCAN_SIDE = 1_568;
const PAGE_SIDE = 1_280;

/** The pages that are to be drawn, each as large as it has to be. */
export const pagesToDraw = ({ pages, toDraw }: PageChoice): Array<{ readonly number: number; readonly side: number }> =>
  toDraw.map((number) => ({ number, side: pages[number - 1]!.text === '' ? SCAN_SIDE : PAGE_SIDE }));

/** "page 3", "pages 1 and 2", "pages 2, 5 to 9 and 12" */
function namedPages(numbers: readonly number[]): string {
  const runs: Array<{ readonly from: number; to: number }> = [];
  for (const number of numbers) {
    const run = runs.at(-1);
    if (run?.to === number - 1) run.to = number;
    else runs.push({ from: number, to: number });
  }
  const names = runs.flatMap(({ from, to }) => (from === to ? [`${from}`] : to === from + 1 ? [`${from}`, `${to}`] : [`${from} to ${to}`]));
  const shown = names.length > 12 ? [...names.slice(0, 11), `${names.length - 11} more`] : names;
  const list = shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown.join('');
  return `${numbers.length === 1 ? 'page' : 'pages'} ${list}`;
}

const capital = (text: string): string => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

export interface PagesOfFile {
  readonly name: string;
  readonly choice: PageChoice;
  /** A PDF with only the pages chosen, for a model that reads PDFs. */
  readonly pdf?: string | undefined;
  readonly pictures: ReadonlyMap<number, EncodedPicture>;
  /** Whether the model reads pictures at all. */
  readonly hasPictures: boolean;
  /** Tells the model how it gets to pages that are not there. */
  readonly howToRead?: ((first: number, last: number) => string) | undefined;
}

/** For one with GoodVibes' own tool for reading. */
export const readWithTool = (path: string) => (first: number, last: number): string =>
  `To read them, use the read tool with the path "${path}" and pages like "${first === last ? first : `${first}-${last}`}".`;

/** The pages without the picture they should have: those the model sees nothing of, and those it has the text of. */
function without({ choice, pdf, pictures, hasPictures }: PagesOfFile): { readonly unseen: readonly number[]; readonly onlyText: readonly number[] } {
  const isMissing = (number: number): boolean => pdf === undefined && choice.pages[number - 1]!.isDrawn && !pictures.has(number);
  const missing = numbersFrom(choice.first, choice.last).filter(isMissing);
  return {
    unseen: missing.filter((number) => choice.pages[number - 1]!.text === ''),
    onlyText: hasPictures ? missing.filter((number) => choice.pages[number - 1]!.text !== '') : [],
  };
}

/** What the model is told of the pages it does not get. */
function sentencesOnPages(file: PagesOfFile): string[] {
  const { choice: { last, wanted }, hasPictures, howToRead } = file;
  const { unseen, onlyText } = without(file);
  const readAgain = (numbers: readonly number[]): string => (howToRead ? ` ${howToRead(numbers[0]!, numbers.at(-1)!)}` : '');
  const rest = numbersFrom(last + 1, wanted);
  const noPicture = [...onlyText, ...unseen].sort((a, b) => a - b);
  return [
    ...(rest.length > 0 ? [`[${capital(namedPages(rest))} did not fit in here.${readAgain(rest)}]`] : []),
    ...(hasPictures && noPicture.length > 0 ? [`[No more pictures fitted in here: ${namedPages(noPicture)} came without one.${readAgain(noPicture)}]`] : []),
    ...(!hasPictures && unseen.length > 0 ? ['[You read only text. The user can see the pages that are only pictures.]'] : []),
  ];
}

export type PagePart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'picture'; readonly mimeType: string; readonly dataBase64: string }
  | { readonly type: 'pdf'; readonly name: string; readonly dataBase64: string };

/** The pages as the model gets them: a PDF, one text, or texts and pictures in turn. */
export function partsOfPages(file: PagesOfFile): PagePart[] {
  const { name, choice, pdf, pictures } = file;
  const { pages, first, last, maxChars = Infinity } = choice;
  const which = first === last ? `${first}` : `${first}-${last}`;
  if (pdf !== undefined) {
    const counted = first === 1 ? '' : first === last ? ', which is page 1 in it' : ', which are numbered from 1 in it';
    const what = `"${name}" has ${pages.length} pages. The PDF here holds only its ${namedPages(numbersFrom(first, last))}${counted}.`;
    return [
      { type: 'text', text: [`[${what}]`, ...sentencesOnPages(file)].join('\n') },
      { type: 'pdf', name: `${name.replace(/\.pdf$/i, '')} (${which}).pdf`, dataBase64: pdf },
    ];
  }
  const parts: PagePart[] = [];
  let text = `<attachment name="${name}" pages="${which} of ${pages.length}">`;
  for (const number of numbersFrom(first, last)) {
    const page = pages[number - 1]!;
    const picture = pictures.get(number);
    const shown = page.text.length > maxChars ? `${firstChars(page.text, maxChars)}\n[The rest of the page does not fit in here.]` : page.text;
    text += `\nPage ${number}:${shown ? `\n${shown}` : picture ? '' : page.isDrawn ? ' [only a picture, without text]' : ' [empty]'}\n`;
    if (picture) {
      parts.push({ type: 'text', text }, { type: 'picture', ...picture });
      text = '';
    }
  }
  parts.push({ type: 'text', text: [`${text}</attachment>`, ...sentencesOnPages(file)].join('\n') });
  return parts;
}

const verb = (numbers: readonly number[], one: string, more: string): string => (numbers.length === 1 ? one : more);

/** What the user is told of pages that are nothing to a model that reads only text. */
export function noteOnScans(file: PagesOfFile): string | undefined {
  const { unseen } = without(file);
  if (file.hasPictures || unseen.length === 0) return undefined;
  return `${capital(namedPages(unseen))} of "${file.name}" ${verb(unseen, 'is only a scan or a picture', 'are only scans or pictures')}. This model reads only text and does not see ${verb(unseen, 'it', 'them')}.`;
}

/** What the user is told of pages the model did not get, or not whole. */
export function notesOnPages(file: PagesOfFile): string[] {
  const { name, choice: { pages, last, wanted, maxChars }, hasPictures } = file;
  const { unseen, onlyText } = without(file);
  const scans = noteOnScans(file);
  return [
    ...(last < wanted ? [`"${name}" went to the model up to page ${last} of ${pages.length}, as more does not fit. The agent can read the rest.`] : []),
    ...(maxChars === undefined ? [] : [`Page ${last} of "${name}" is too long for the model, which got only its beginning.`]),
    ...(hasPictures && unseen.length > 0
      ? [`${capital(namedPages(unseen))} of "${name}" ${verb(unseen, 'is', 'are')} only ${verb(unseen, 'a picture', 'pictures')} and did not go to the model, as no more pictures fit in. The agent can read ${verb(unseen, 'it', 'them')} next.`]
      : []),
    ...(scans === undefined ? [] : [scans]),
    ...(onlyText.length === 0 ? [] : [`${capital(namedPages(onlyText))} of "${name}" went to the model only as text, as no more pictures fit in.`]),
  ];
}
