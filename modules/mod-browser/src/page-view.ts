import { cutAt } from '@goodvibes/contracts';
import type { Steps } from '@goodvibes/sandbox';
import { hasContent, HIDDEN_VALUE, kindOf, type BrowserControlSnapshot, type BrowserPageControlSnapshot, type MissingOfPage } from './snapshot.ts';

/** Which part of a page to show. */
export interface PageView {
  /** Only controls and places of the text that contain this. */
  readonly query?: string | undefined;
  readonly offset?: number | undefined;
  readonly textOffset?: number | undefined;
}

export interface ControlsShown {
  readonly controls: readonly BrowserControlSnapshot[];
  /** Where the first of them is among those that were asked for. */
  readonly from: number;
  /** How many were asked for: all, or those that contain the query. */
  readonly of: number;
}

export interface TextShown {
  readonly text: string;
  readonly from: number;
  /** Where the text goes on, when this is not the end. */
  readonly next?: number | undefined;
  readonly length: number;
  /** How often the query is in the text. */
  readonly places?: number | undefined;
}

/** What one answer holds. The rest is reached with the offsets. */
const CONTROLS_AT_ONCE = 160;
const TEXT_AT_ONCE = 16 * 1024;
/** So much of the text around a place that was found goes along. */
const AROUND = 200;
/** So many controls or places of the text are looked at between two looks at the time. */
const LOOKED_AT_A_STEP = 1_000;

/** So much of the choices of a list stands in its line. A query finds the others. */
const CHOICES_CHARS = 300;

const PLACES = ['screen', undefined, 'hidden'] as const;

/** Finds the words in any case, with any spaces and line ends between them. */
function finderOf(query: string): RegExp {
  const words = query.trim().split(/\s+/).map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'));
  return new RegExp(words.join('\\s+'), 'giu');
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** What is in a field or chosen in a list. Of a password or a card only whether there is something. */
function contentOf(each: BrowserControlSnapshot): string {
  const { value, sensitive } = each;
  if (value === undefined || !hasContent(each)) return '';
  if (!value) return ' (empty)';
  return sensitive || value === HIDDEN_VALUE ? ' (filled in)' : `: “${oneLine(value)}”`;
}

/** The choices of a list as far as they fit in, those that were looked for first. */
function choicesOf({ choices = [] }: BrowserControlSnapshot, finder: RegExp | undefined): string {
  if (choices.length === 0) return '';
  const found = finder ? choices.filter((each) => each.search(finder) >= 0) : [];
  const shown: string[] = [];
  let chars = 0;
  for (const each of found.length > 0 ? found : choices) {
    chars += each.length + 2;
    if (shown.length > 0 && chars > CHOICES_CHARS) break;
    shown.push(each);
  }
  const more = choices.length - shown.length;
  return `; choices: ${shown.join(', ')}${more > 0 ? ` and ${count(more)} more, which a query finds` : ''}`;
}

/** The controls that the window shows come first, then the rest of the page, then what is hidden until something opens it. */
function* showControls(controls: readonly BrowserControlSnapshot[], view: PageView): Steps<ControlsShown> {
  const finder = view.query === undefined ? undefined : finderOf(view.query);
  const wanted: BrowserControlSnapshot[] = [];
  const isWanted = (each: BrowserControlSnapshot): boolean => !finder
    || [each.name || each.selector, each.role, kindOf(each), contentOf(each), each.frame ?? '', ...each.choices ?? []].some((text) => text.search(finder) >= 0);
  for (const place of PLACES) {
    for (const [i, each] of controls.entries()) {
      if (i % LOOKED_AT_A_STEP === 0) yield;
      if (each.place === place && isWanted(each)) wanted.push(each);
    }
  }
  const from = view.offset ?? 0;
  return { controls: wanted.slice(from, from + CONTROLS_AT_ONCE), from, of: wanted.length };
}

/** Ends a piece of text at a line or at least between two words. */
function endOfPart(text: string, end: number, earliest: number): number {
  if (end >= text.length) return text.length;
  for (const gap of ['\n', ' ']) {
    const at = text.lastIndexOf(gap, end - 1) + 1;
    if (at > earliest) return at;
  }
  return cutAt(text, end);
}

function* placesIn(text: string, finder: RegExp, from: number): Steps<TextShown> {
  let shown = '';
  let places = 0;
  let next: number | undefined;
  let open: { readonly start: number; readonly at: number; end: number } | undefined;
  const close = (): void => {
    if (open) shown += `[at ${open.at}] ${text.slice(open.start, open.end).trim()}\n`;
    open = undefined;
  };
  for (const { index, 0: found } of text.matchAll(finder)) {
    places += 1;
    // A single letter can be in it millions of times.
    if (places % LOOKED_AT_A_STEP === 0) yield;
    if (index < from || next !== undefined) continue;
    const end = cutAt(text, Math.min(text.length, index + found.length + AROUND));
    if (open && index - AROUND <= open.end) {
      open.end = end;
    } else {
      close();
      open = { start: cutAt(text, index - AROUND), at: index, end };
    }
    if (shown.length + open.end - open.start <= TEXT_AT_ONCE) continue;
    next = index + found.length;
  }
  close();
  return { text: shown.trim(), from, ...(next !== undefined ? { next } : {}), length: text.length, places };
}

/** The part of a page's text that begins there. */
export function showText(text: string, textOffset = 0): TextShown {
  const from = Math.min(textOffset, text.length);
  const end = endOfPart(text, from + TEXT_AT_ONCE, from + TEXT_AT_ONCE / 2);
  return { text: text.slice(from, end), from, ...(end < text.length ? { next: end } : {}), length: text.length };
}

const count = (n: number): string => n.toLocaleString('en-US');

const HEADINGS = { screen: 'On the screen now:', page: 'Further on the page:', hidden: 'Hidden, such as in a closed menu:' };

function describeControls({ controls, from, of }: ControlsShown, total: number, query: string | undefined): string {
  const lines: string[] = [];
  let heading = '';
  const hasPlaces = controls.some(({ place }) => place !== undefined);
  const finder = query === undefined ? undefined : finderOf(query);
  for (const each of controls) {
    const its = HEADINGS[each.place ?? 'page'];
    if (hasPlaces && its !== heading) lines.push(heading = its);
    const kind = [
      kindOf(each),
      ...(each.submits ? ['submit'] : []),
      ...(each.sensitive ? ['sensitive'] : []),
      ...each.states ?? [],
      ...(each.disabled ? ['disabled'] : []),
    ].join(', ');
    lines.push(`${each.ref} [${kind}] ${each.name || each.selector}${contentOf(each)}${choicesOf(each, finder)}${each.frame ? ` (in the frame from ${each.frame})` : ''}`);
  }
  const end = from + controls.length;
  const which = [
    count(of),
    ...(query === undefined ? [] : [`of ${count(total)} contain “${query}”`]),
    ...(controls.length > 0 && controls.length < of ? [`, here from ${count(from + 1)} to ${count(end)}`] : []),
    ...(end < of ? [`; go on with offset ${end}`] : []),
  ].join(' ').replaceAll(' ,', ',').replaceAll(' ;', ';');
  return `Controls (${which}):\n${lines.join('\n') || (from > 0 && of > 0 ? `(none from offset ${from} on)` : '(none)')}`;
}

function describeText({ text, from, next, length, places }: TextShown, query: string | undefined): string {
  const goOn = next === undefined ? '' : `; go on with textOffset ${next}`;
  const which = places !== undefined
    ? `“${query}” is in it ${count(places)} ${places === 1 ? 'time' : 'times'}${goOn}`
    : `characters ${count(from)} to ${count(from + text.length)} of ${count(length)}${goOn}`;
  const isWhole = places === undefined && from === 0 && next === undefined;
  return `Text${isWhole ? '' : ` (${which})`}:\n${text.trim() || '(none)'}`;
}

export const STILL_ARRIVING = 'The page is still loading, and only its beginning is here. Take a new snapshot for the rest.';

function describeMissing({ textChars, controls, frames, isArriving, isPdf, pdfs }: MissingOfPage): string {
  const leftOut = [
    ...(textChars > 0 ? [`${count(textChars)} more characters of its text`] : []),
    ...(controls > 0 ? [`${count(controls)} more controls`] : []),
  ];
  return [
    ...(isArriving ? [STILL_ARRIVING] : []),
    ...(isPdf ? ['This is a PDF that the browser shows to the user, and nothing of it can be read here. browser_open with its address gives you the file.'] : []),
    ...pdfs.map((url) => (/^https?:/i.test(url)
      ? `The page shows a PDF, and nothing of it can be read here. browser_open with its address gives you the file: ${url}`
      : 'The page shows a PDF that it has made itself, and nothing of it can be read here.')),
    ...(leftOut.length > 0 ? [`The page is too large for the free memory of this computer. Missing here: ${leftOut.join(' and ')}.`] : []),
    ...[...new Set(frames)].map((site) => {
      const many = frames.filter((each) => each === site).length;
      const from = site && ` from ${site}`;
      return many === 1
        ? `${site ? 'The' : 'A'} frame${from} is still loading or doesn't answer, so it is missing here.`
        : `${many} frames${from} are still loading or don't answer, so they are missing here.`;
    }),
  ].map((line) => `\n${line}`).join('');
}

/** Stands for the text of a page into which GoodVibes has filled a secret. */
export const HIDDEN_TEXT = '[REDACTED_LIVE_SECRET_PAGE]';

/** A part of a page in words for the agent. */
export interface PageInWords {
  readonly output: string;
  readonly detail: string;
}

/** Puts that part into words. With only one of the two offsets, only that list or text is shown. */
export function* describePage(snap: BrowserPageControlSnapshot, view: PageView): Steps<PageInWords> {
  const { textExcerpt } = snap;
  const isHidden = textExcerpt === HIDDEN_TEXT;
  const controls = view.offset !== undefined || view.textOffset === undefined ? yield* showControls(snap.controls, view) : undefined;
  const text = !isHidden && view.textOffset === undefined && view.offset !== undefined ? undefined
    : isHidden || view.query === undefined ? showText(textExcerpt, isHidden ? 0 : view.textOffset)
      : yield* placesIn(textExcerpt, finderOf(view.query), Math.min(view.textOffset ?? 0, textExcerpt.length));
  return {
    output: [
      ...(controls ? [describeControls(controls, snap.controls.length, view.query)] : []),
      ...(text ? [describeText(text, view.query)] : []),
    ].join('\n\n') + (snap.missing ? describeMissing(snap.missing) : ''),
    detail: controls ? `${count(controls.of)} controls` : `${count(textExcerpt.length)} characters`,
  };
}
