/** The pages of a PDF, as the service draws and reads them: fetched as they are looked at, and kept while they are near. */
import type { PdfWords } from '@goodvibes/documents/pdf';
import { isPasskeyMissing } from './sequential-passkey.ts';
import type { AskAboutPdf } from './pdf-viewer-state.ts';

export type { PdfWords };

/**
 * As wide as a page is while its words are placed on it; the shown page makes it larger or smaller. A large plan is as wide
 * as it has points: on less, small letters would be under one pixel, which a browser doesn't make.
 */
export const wordsWidthOf = (points: number): number => Math.max(1_000, Math.round(points));
/** The words that are looked at come soon, all others in fewer requests. */
const PAGES_IN_VIEW = 4;
const PAGES_AT_ONCE = 50;
/** The service draws two at a time. */
const MAX_RUNNING = 2;
/** So many pages before and after the ones in view keep their pictures. */
const KEPT_AROUND = 12;
/** A picture made for a little more room is still sharp. */
const MAX_SHRINKING = 1.5;
/** A picture that takes longer makes room for others once nobody looks at its page any more. Most are there much sooner. */
const SLOW_MS = 1_000;

export interface Part {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A picture of a page that is `width` pixels wide, or of a part of it. */
export interface PageWant {
  readonly page: number;
  readonly width: number;
  /** What is in view, and what to draw around it as well. */
  readonly part?: { readonly inView: Part; readonly drawn: Part } | undefined;
}

export interface PagePicture {
  readonly url: string;
  readonly width: number;
  readonly part?: Part | undefined;
}

const holds = (whole: Part, part: Part): boolean =>
  part.x >= whole.x && part.y >= whole.y && part.x + part.width <= whole.x + whole.width && part.y + part.height <= whole.y + whole.height;

/** Whether a picture that is so wide, or of this part of the page, is sharp and shows what is in view. */
const fits = (want: PageWant, width: number, part: Part | undefined): boolean => (want.part
  ? part !== undefined && width === want.width && holds(part, want.part.inView)
  : width >= want.width && width <= want.width * MAX_SHRINKING);

const nameOf = ({ page, part }: PageWant): string => `page ${page}${part ? ' part' : ''}`;

const problemOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What the service is asked for at the moment. */
interface Run {
  readonly since: number;
  readonly stop: AbortController;
  /** The picture that is drawn. */
  readonly want?: PageWant | undefined;
}

/** What is known of a file, whoever looks at it. */
export interface ReadPdf {
  /** How wide and high each page is, in points; missing until it is known. */
  sizes?: ReadonlyArray<readonly [number, number]> | undefined;
  readonly words: Map<number, readonly PdfWords[]>;
}

export class PdfPages {
  /** Why it cannot be shown at all. */
  problem: string | undefined;
  readonly pictures = new Map<number, PagePicture>();
  /** What is in view of a page that is too large to be drawn as a whole. */
  readonly parts = new Map<number, PagePicture>();
  /** Why a page cannot be drawn. */
  readonly problems = new Map<number, string>();
  /** The passkey is needed for whatever is asked. */
  waits = false;
  /** Counts the changes, for those who show them. */
  version = 0;

  private wanted: readonly PageWant[] = [];
  private inView: readonly [number, number] = [1, 1];
  /** Pages whose words could not be read. */
  private readonly unreadable = new Set<number>();
  private readonly running = new Map<string, Run>();
  private nextLook: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();
  private ask: AskAboutPdf | undefined;
  /** Whom to ask for what somebody pressed for, until all that is in view is there. */
  private pressed: AskAboutPdf | undefined;

  constructor(readonly read: ReadPdf) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly getVersion = (): number => this.version;

  /** Whom to ask; nobody while there is no connection. What failed is tried again. */
  connect(ask: AskAboutPdf | undefined): void {
    this.ask = ask;
    if (!ask) return;
    this.problem = undefined;
    this.problems.clear();
    this.unreadable.clear();
    this.waits = false;
    this.changed();
    this.next();
  }

  /** It is shown no longer: the service does nothing more for it. */
  close(): void {
    this.ask = undefined;
    clearTimeout(this.nextLook);
    for (const { stop } of this.running.values()) stop.abort();
  }

  /** Somebody pressed to see what is in view. */
  press(ask: AskAboutPdf): void {
    this.pressed = ask;
    this.next();
  }

  /** What is looked at, the most wanted first. */
  want(wanted: readonly PageWant[], inView: readonly [number, number]): void {
    if (this.wanted.length > 0 && (inView[0] !== this.inView[0] || inView[1] !== this.inView[1])) this.pressed = undefined;
    this.wanted = wanted;
    this.inView = inView;
    for (const page of this.pictures.keys()) {
      if (page < inView[0] - KEPT_AROUND || page > inView[1] + KEPT_AROUND) this.pictures.delete(page);
    }
    for (const page of this.parts.keys()) if (page < inView[0] || page > inView[1]) this.parts.delete(page);
    this.next();
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  private isThere(want: PageWant): boolean {
    const { page, part } = want;
    if (this.problems.has(page)) return true;
    const kept = (part ? this.parts : this.pictures).get(page);
    return kept !== undefined && fits(want, kept.width, kept.part);
  }

  /** Ends the slow pictures that nobody waits for any more. */
  private makeRoom(): void {
    clearTimeout(this.nextLook);
    let soonest = Infinity;
    for (const [name, { since, stop, want }] of this.running) {
      if (!want || this.wanted.some((one) => nameOf(one) === name && fits(one, want.width, want.part?.drawn))) continue;
      const left = since + SLOW_MS - performance.now();
      if (left <= 0) stop.abort();
      else soonest = Math.min(soonest, left);
    }
    if (soonest < Infinity) this.nextLook = setTimeout(() => this.next(), soonest);
  }

  private next(): void {
    if (!this.ask || this.problem !== undefined) return;
    // Where the passkey is needed, only what somebody pressed for is asked.
    if (this.waits && !this.pressed) return;
    const count = this.read.sizes?.length;
    if (count === undefined) {
      this.run('sizes', async (ask, signal) => {
        this.read.sizes = (await ask<{ pages: ReadonlyArray<readonly [number, number]> }>({}, signal)).pages;
      }, (problem) => { this.problem = problem; }, true);
      return;
    }
    const isInView = ({ page }: PageWant): boolean => page >= this.inView[0] && page <= this.inView[1];
    const seen = this.wanted.filter(isInView);
    if (seen.length > 0 && seen.every((want) => this.isThere(want))) this.pressed = undefined;
    this.draw(seen, true);
    if (this.waits) return;
    this.fetchWords(this.inView[0], this.inView[1], count, PAGES_IN_VIEW);
    this.draw(this.wanted.filter((want) => !isInView(want)));
    // The words of all pages are fetched, so that the browser finds them.
    if (![...this.running.values()].some(({ want }) => want)) this.fetchWords(1, count, count, PAGES_AT_ONCE);
  }

  private draw(wants: readonly PageWant[], isPressedFor = false): void {
    for (const want of wants) {
      if (this.isThere(want)) continue;
      const { page, width, part } = want;
      if (this.running.has(nameOf(want)) || this.running.size >= MAX_RUNNING) {
        this.makeRoom();
        if (this.running.size >= MAX_RUNNING) return;
        continue;
      }
      this.run(nameOf(want), async (ask, signal) => {
        const { mimeType, dataBase64 } = await ask<{ mimeType: string; dataBase64: string }>({
          draw: { page, width, ...(part ? { part: part.drawn } : {}) },
        }, signal);
        const url = `data:${mimeType};base64,${dataBase64}`;
        if (part) this.parts.set(page, { url, width, part: part.drawn });
        else this.pictures.set(page, { url, width });
      }, (problem) => { this.problems.set(page, problem); }, isPressedFor, want);
    }
  }

  /** The words of the first pages among these that are still missing. */
  private fetchWords(from: number, to: number, count: number, atOnce: number): void {
    const { words: known } = this.read;
    if (this.running.size >= MAX_RUNNING || this.running.has('words')) return;
    const isMissing = (page: number): boolean => !known.has(page) && !this.unreadable.has(page);
    let first = Math.max(from, 1);
    while (first <= to && !isMissing(first)) first += 1;
    if (first > Math.min(to, count)) return;
    let last = first;
    const most = Math.min(count, first + atOnce - 1);
    while (last < most && isMissing(last + 1)) last += 1;
    this.run('words', async (ask, signal) => {
      const { pages } = await ask<{ pages: ReadonlyArray<readonly PdfWords[]> }>({ words: { first, last } }, signal);
      for (const [i, words] of pages.entries()) known.set(first + i, words);
      if (pages.length === 0) known.set(first, []);
    }, () => {
      // The pages are shown without them.
      for (let page = first; page <= last; page += 1) this.unreadable.add(page);
    });
  }

  private run(
    name: string,
    work: (ask: AskAboutPdf, signal: AbortSignal) => Promise<void>,
    failed: (problem: string) => void,
    isPressedFor = false,
    want?: PageWant,
  ): void {
    const { ask } = this;
    if (!ask || this.running.has(name)) return;
    const stop = new AbortController();
    this.running.set(name, { since: performance.now(), stop, want });
    const pressed = isPressedFor ? this.pressed : undefined;
    work(pressed ?? ask, stop.signal).then(() => {
      // The passkey counts for the whole file, so the rest is asked for as well.
      if (pressed) this.waits = false;
    }).catch((err: unknown) => {
      // What failed because the connection ended is asked for again.
      if (stop.signal.aborted || this.ask !== ask) return;
      if (isPasskeyMissing(err)) {
        this.waits = true;
        if (pressed === this.pressed) this.pressed = undefined;
      } else {
        failed(problemOf(err));
      }
    }).finally(() => {
      this.running.delete(name);
      this.changed();
      this.next();
    });
  }
}

/** Where the pages stand below each other, in pixels. */
export interface PageLayout {
  readonly widths: readonly number[];
  readonly heights: readonly number[];
  readonly tops: readonly number[];
  readonly height: number;
}

/** Between two pages, and around them. */
export const PAGE_GAP = 10;
const PIXELS_PER_POINT = 96 / 72;

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

/** The steps in which the pages become larger, until the widest is four times as large as on paper: a large plan is small at 100 %. */
export function zoomsFor(sizes: ReadonlyArray<readonly [number, number]>, room: number): readonly number[] {
  const widest = sizes.reduce((most, [width]) => Math.max(most, width * PIXELS_PER_POINT), 0);
  const largest = Math.max(4, 4 * widest / Math.max(1, room - 2 * PAGE_GAP));
  const zooms = [...ZOOMS];
  for (let from = 4; from < largest; from *= 2) zooms.push(from * 1.5, from * 2);
  return zooms.filter((zoom) => zoom <= largest);
}

/** At 100 % a page is as large as on paper, or as wide as there is room for it. */
export function layoutOf(sizes: ReadonlyArray<readonly [number, number]>, room: number, zoom: number): PageLayout {
  const widths: number[] = [];
  const heights: number[] = [];
  const tops: number[] = [];
  let top = PAGE_GAP;
  for (const [width, height] of sizes) {
    const shown = Math.max(1, Math.round(Math.min(room - 2 * PAGE_GAP, width * PIXELS_PER_POINT) * zoom));
    widths.push(shown);
    heights.push(Math.max(1, Math.round(shown * height / width)));
    tops.push(top);
    top += heights.at(-1)! + PAGE_GAP;
  }
  return { widths, heights, tops, height: top };
}

/** The page at this height, counted from 1: the last that begins above it. */
export function pageAt({ tops }: PageLayout, y: number): number {
  let low = 0;
  let high = tops.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (tops[middle]! <= y) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

/** So many pixels are drawn of a whole page at most; of a larger one, what is in view is drawn as well. */
const WHOLE_PAGE_PIXELS = 4_000_000;

/** What to draw of a page for the screen, when `inView` of it can be seen, in pixels of the page as it is laid out. */
export function wantsFor(page: number, width: number, height: number, density: number, inView: Part | undefined): PageWant[] {
  const sharp = Math.max(1, Math.round(width * density));
  const most = Math.floor(Math.sqrt(WHOLE_PAGE_PIXELS * width / height));
  if (sharp <= most) return [{ page, width: sharp }];
  const whole: PageWant = { page, width: Math.max(1, most) };
  if (!inView || inView.width <= 0 || inView.height <= 0) return [whole];
  const scale = sharp / width;
  const sharpHeight = Math.max(1, Math.round(height * scale));
  const within = (from: number, to: number, end: number): readonly [number, number] => {
    const start = Math.min(end - 1, Math.max(0, Math.floor(from)));
    return [start, Math.max(1, Math.min(end, Math.ceil(to)) - start)];
  };
  const partOf = (margin: number): Part => {
    const [x, partWidth] = within((inView.x - inView.width * margin) * scale, (inView.x + inView.width * (1 + margin)) * scale, sharp);
    const [y, partHeight] = within((inView.y - inView.height * margin) * scale, (inView.y + inView.height * (1 + margin)) * scale, sharpHeight);
    return { x, y, width: partWidth, height: partHeight };
  };
  return [whole, { page, width: sharp, part: { inView: partOf(0), drawn: partOf(0.25) } }];
}

/** The letters of an ordinary font take so much of the height of their row. */
const FONT_OF_ROW = 0.87;
const MEASURED_FONT = 100;
let measuring: CanvasRenderingContext2D | null | undefined;

function widthOf(text: string): number {
  if (measuring === undefined) {
    measuring = document.createElement('canvas').getContext('2d');
    if (measuring) measuring.font = `${MEASURED_FONT}px sans-serif`;
  }
  return measuring ? measuring.measureText(text).width : text.length * MEASURED_FONT / 2;
}

/** Puts the words where they stand on a page that is so wide, unseen, to be selected, copied and found. */
export function placeWords(layer: HTMLElement, words: readonly PdfWords[], width: number): void {
  const placed = document.createDocumentFragment();
  const scale = width / 10_000;
  for (const [text, x, y, length, height, degrees, isLineEnd] of words) {
    const span = document.createElement('span');
    span.textContent = isLineEnd ? `${text}\n` : text;
    span.dir = 'auto';
    const font = Math.max(1, height * scale * FONT_OF_ROW);
    const usual = widthOf(text.trimEnd()) * font / MEASURED_FONT;
    const { style } = span;
    style.left = `${x * scale}px`;
    style.top = `${y * scale}px`;
    style.fontSize = `${font}px`;
    style.lineHeight = `${height * scale}px`;
    style.transform = `${degrees ? `rotate(${degrees}deg) ` : ''}scaleX(${usual > 0 ? length * scale / usual : 1})`;
    placed.append(span);
  }
  layer.replaceChildren(placed);
}

interface Point {
  readonly x: number;
  readonly y: number;
}

const within = (value: number, from: number, to: number): number => Math.max(from + 1, Math.min(to - 1, value));

const nearestIn = ({ left, right, top, bottom }: DOMRect, { x, y }: Point): Point => ({ x: within(x, left, right), y: within(y, top, bottom) });

const isWord = (target: Element | null): target is HTMLElement => target?.parentElement?.className === 'gv-pdf-words';

/** The place in the text that the browser shows at a point. */
function textAt({ x, y }: Point): readonly [Node, number] | undefined {
  if ('caretPositionFromPoint' in document) {
    const place = document.caretPositionFromPoint(x, y);
    return place ? [place.offsetNode, place.offset] : undefined;
  }
  const range = (document as Document).caretRangeFromPoint(x, y);
  return range ? [range.startContainer, range.startOffset] : undefined;
}

/**
 * Selects from the empty places of the pages in `box`. Only the words can be selected there, as the browser would
 * select up to what comes at an empty place in the document, which can be far away. So it starts nothing there itself.
 */
export function selectFromEmptyPlaces(box: HTMLElement): () => void {
  let from: { readonly pressed: Point; readonly text?: readonly [Node, number] | undefined } | undefined;
  const isEmptyPlace = (target: EventTarget | null): boolean =>
    target instanceof Element && box.contains(target) && target.closest('.gv-pdf-page') !== null && !isWord(target);
  const pressed = ({ target, button, shiftKey, pointerType, clientX: x, clientY: y }: PointerEvent): void => {
    from = undefined;
    if (button !== 0 || shiftKey || pointerType !== 'mouse' || !isEmptyPlace(target)) return;
    document.getSelection()?.removeAllRanges();
    from = { pressed: { x, y } };
  };
  const moved = ({ buttons, clientX: x, clientY: y }: PointerEvent): void => {
    if (!from) return;
    if ((buttons & 1) === 0) {
      from = undefined;
      return;
    }
    const seen = box.getBoundingClientRect();
    box.scrollBy(0, Math.min(0, y - seen.top) + Math.max(0, y - seen.bottom));
    const point = nearestIn(seen, { x, y });
    const word = document.elementFromPoint(point.x, point.y);
    if (!isWord(word)) return;
    const start = from.text ?? textAt(nearestIn(word.getBoundingClientRect(), from.pressed));
    const end = textAt(point);
    from = { ...from, text: start };
    if (start && end) document.getSelection()?.setBaseAndExtent(...start, ...end);
  };
  const tapped = ({ target }: MouseEvent): void => {
    if (matchMedia('(pointer: coarse)').matches && isEmptyPlace(target)) document.getSelection()?.removeAllRanges();
  };
  window.addEventListener('pointerdown', pressed, true);
  window.addEventListener('pointermove', moved);
  box.addEventListener('click', tapped);
  return () => {
    window.removeEventListener('pointerdown', pressed, true);
    window.removeEventListener('pointermove', moved);
    box.removeEventListener('click', tapped);
  };
}
