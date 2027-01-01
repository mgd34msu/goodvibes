/**
 * Keeps what is open on the page, how far it is scrolled and what is typed while the page is loaded again for a new version
 * of GoodVibes, and puts it back. Keys and passwords are never written down; the new page says which ones have to be typed
 * again.
 */
import { useSyncExternalStore } from 'react';
import { hasUnkept } from './large-text-storage.ts';
import { openDialog } from './modal-stack-state.ts';
import { messageField } from './toast-placement.ts';
import { lastTypedAt } from './keypress-guard.ts';
import { fieldsBefore, holds, isField, isOpen, keepWith, lastActedAt, noteField, pageBefore, stateOf, wasOpen, writePlace, type Field } from './page-state.ts';
import { refusedEntries, type RefusedEntry } from './rejected-entries.ts';
import { isSecret, labelOf } from './field-label.ts';

/** How long the new page may still change by itself before what is not in its field again is shown beside the page. */
const LOOK_FOR_MS = 4_000;
/** What was begun by a press longer ago than this is among the calls that are shown as waiting while it runs. */
const UNTIL_SHOWN_WAITING_MS = 10_000;

/** One of several things with the same name on the page. */
interface Spot {
  readonly name: string;
  readonly at: number;
  readonly of: number;
}

interface FilledField extends Spot {
  readonly label: string;
  /** What it holds. Never written down for a key or a password. */
  readonly value?: string;
  /** What is chosen, as it is shown. Only text is put back by itself, since a choice can act at once. */
  readonly choice?: string;
}

/** By the first thing in sight, since what is above it can have other heights when it was not drawn yet. */
interface ScrolledBox extends Spot {
  /** Its number among the rows of a list, or among what else is in the box, and which row it is. */
  readonly child: number;
  readonly row?: string | undefined;
  /** How far it is below the top of the box. */
  readonly below: number;
  /** On a page, whose rows stand in its cards: the first row in sight, or the last one above what is in sight. */
  readonly inIt?: { readonly row: string | undefined; readonly below: number } | undefined;
}

interface KeptPlace {
  readonly open?: Readonly<Record<string, unknown>>;
  readonly filled?: readonly FilledField[];
  readonly scrolled?: readonly ScrolledBox[];
  readonly refused?: readonly RefusedEntry[];
}

export interface NotBack {
  readonly typed: readonly { readonly label: string; readonly text: string }[];
  /** What has to be entered again. */
  readonly again: readonly string[];
}

const before = pageBefore as KeptPlace | undefined;
/** What the page before this one held and this one doesn't yet. */
let waiting = before?.filled ?? [];
let scrolled = before?.scrolled ?? [];

/** The fields that hold something else than they did before somebody typed there, also those on a tab that isn't shown now. */
function filledFields(): readonly Field[] {
  return [...fieldsBefore].flatMap(([field, { held, page, tab }]) => {
    if (field.isConnected || (page?.isConnected && !tab?.isConnected)) return stateOf(field) === held ? [] : [field];
    fieldsBefore.delete(field);
    return [];
  });
}

/** What can't be kept: keys and passwords, and files. */
const isUnkept = (field: Field): boolean => field.type === 'file' || isSecret(field);

/** What is chosen in a field that isn't for text. */
function choiceOf(field: Field): string | undefined {
  if (field instanceof HTMLSelectElement) return field.selectedOptions[0]?.textContent?.trim() ?? '';
  return /^(?:checkbox|radio)$/.test(field.type) ? (stateOf(field) === 'true' ? 'on' : 'off') : undefined;
}

/** The page and the tab it stands on. The new page has only what is shown at first. */
const tabOf = (element: Element): string => {
  const tab = element.closest('[data-tab]');
  return tab ? `${tab.parentElement ? tabOf(tab.parentElement) : ''} ${tab.getAttribute('data-tab')}` : '';
};
/**
 * With the row and the title of the form it is in, since many are called "Name". How many there are is in brackets there, and
 * changes with a search.
 */
const nameOf = (field: Field): string => [
  tabOf(field), rowOf(field.closest('[data-row]')), field.closest('.gv-card')?.querySelector('strong, h2, h3, h4')?.textContent?.replace(/ ?\([^)]*\)|\d+/g, ''),
  field.localName, field.type, labelOf(field),
].join(' ');
const boxName = (box: Element): string => [tabOf(box), box.localName, box.className].join(' ');

function spotOf<E extends Element>(element: E, all: readonly E[], name: (element: E) => string): Spot {
  const same = all.filter((one) => name(one) === name(element));
  return { name: name(element), at: same.indexOf(element), of: same.length };
}

/** The element at a spot, once there are as many with its name as there were. */
function atSpot<E extends Element>(spot: Spot, all: readonly E[], name: (element: E) => string): E | undefined {
  const same = all.filter((one) => name(one) === spot.name);
  return same.length === spot.of ? same[spot.at] : undefined;
}

const fieldsIn = (root: Node): readonly Field[] =>
  (root instanceof Element || root instanceof Document ? [...root.querySelectorAll<Field>('input, textarea, select')] : []);
const rowOf = (element: Element | null): string | undefined => (element instanceof HTMLElement ? element.dataset['row'] : undefined);
/** What stands in a box. A tab has no place of its own, what is on it has, and the new page lacks those that aren't open. */
const partsOf = (box: Element): readonly Element[] => [...box.children].flatMap((part) => {
  if (!(part instanceof HTMLElement && part.matches('.gv-tab-content'))) return [part];
  return part.style.display === 'none' ? [] : partsOf(part);
});
/** The rows of a long list stand in parts, which can be other ones on the new page. */
const rowsOf = (box: Element): readonly Element[] => {
  const rows = box.matches('.gv-long-list') ? box.querySelectorAll('[data-row]') : [];
  return rows.length > 0 ? [...rows] : partsOf(box);
};
/** The rows in a part of a page that move with the page, so none of a list that scrolls by itself. */
const rowsWithin = (part: Element, box: Element): readonly Element[] => [...part.querySelectorAll('[data-row]')].filter((row) => {
  const list = row.closest('.gv-long-list');
  return (!list || !box.contains(list)) && row.getClientRects().length > 0;
});
/** The chat keeps its place by itself. */
const allBoxes = (): readonly Element[] => [...document.querySelectorAll('div, main, section:not(.gv-chat-scroll), aside, nav, ul')];

function keepPlace(): boolean | Promise<boolean> {
  const boxes = allBoxes();
  const filled = filledFields().filter((field) => !fieldsBefore.get(field)?.isKept || isUnkept(field)).map((field): FilledField => {
    const choice = choiceOf(field);
    return {
      ...spotOf(field, fieldsIn(field.getRootNode()), nameOf),
      label: labelOf(field),
      ...(isUnkept(field) ? {} : { value: stateOf(field), ...(choice === undefined ? {} : { choice }) }),
    };
  });
  const typed = { filled: [...waiting, ...filled], refused: refusedEntries() };
  const isKept = writePlace(JSON.stringify({
    // With what wasn't back on the page from the one before
    open: Object.fromEntries([...wasOpen, ...[...isOpen].map(([name, ask]) => [name, ask()] as const)]),
    ...typed,
    scrolled: boxes.filter((box) => box.scrollTop > 0).flatMap((box): ScrolledBox[] => {
      const top = box.getBoundingClientRect().top;
      const rows = rowsOf(box);
      const isBelow = (element: Element): boolean => element.getBoundingClientRect().bottom > top + 1;
      const below = (element: Element): number => element.getBoundingClientRect().top - top;
      // The rows of a part that was never drawn reach out of it, unseen
      const child = rows.findIndex((one) => isBelow(one.closest('.gv-list-part') ?? one) && isBelow(one));
      const first = rows[child];
      if (!first) return [];
      const inIt = rowOf(first) === undefined ? rowsWithin(first, box) : [];
      const row = inIt.find(isBelow) ?? inIt.at(-1);
      return [{
        ...spotOf(box, boxes, boxName), child, row: rowOf(first), below: below(first), ...(row ? { inIt: { row: rowOf(row), below: below(row) } } : {}),
      }];
    }),
  } satisfies KeptPlace));
  // What is only open and scrolled isn't worth holding up the new version
  return isKept || typed.filled.length + typed.refused.length === 0;
}

/** What is open whose contents the page doesn't know: the pages of apps, plugins and dev servers, and terminals. */
export const openPanels = (): readonly Element[] => [...document.querySelectorAll('.xterm, iframe:not(body > iframe)')];

/** Whether nothing else is typed, open or running on the page that would be disturbed if it were loaded again now. */
export function isPageAtRest(): boolean {
  const box = messageField();
  // What is chosen in one that opens a panel isn't typed. The panel is looked at by itself. What is kept and chosen, or out of
  // sight, as the message begun in the chat behind another page, is there again afterwards.
  return filledFields().every((field) => field.matches('[data-opens-panel]')
    || (fieldsBefore.get(field)?.isKept && (field instanceof HTMLSelectElement || field.getClientRects().length === 0)))
    && !hasUnkept()
    && !(isField(box) && box.value)
    && ![...holds.values()].some((isBusy) => isBusy())
    && !openDialog()
    // Unseen, and there only until it is known whether a preview can be reached at an address
    && !document.querySelector('body > iframe')
    && ![...document.querySelectorAll('audio, video')].some((media) => media instanceof HTMLMediaElement && !media.paused)
    && !globalThis.speechSynthesis?.speaking
    && document.getSelection()?.isCollapsed !== false
    && performance.now() - lastActedAt() > UNTIL_SHOWN_WAITING_MS;
}

const NOTHING: NotBack = { typed: [], again: [] };
let shown = NOTHING;
const listeners = new Set<() => void>();

function show(): void {
  void writePlace(waiting.length === 0 ? '' : JSON.stringify({ filled: waiting } satisfies KeptPlace));
  shown = {
    typed: waiting.flatMap(({ label, value, choice = value }) => (choice ? [{ label, text: choice }] : [])),
    again: [...new Set(waiting.flatMap(({ label, value }) => (value === undefined ? [label] : [])))],
  };
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** What was typed on the page before this one and is not back in its field. */
export const useNotBack = (): NotBack => useSyncExternalStore(subscribe, () => shown, () => NOTHING);

export function dismissNotBack(): void {
  waiting = [];
  show();
}

keepWith({ keep: keepPlace, forget: dismissNotBack });

function type(field: Field, text: string): void {
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  // React notices a change only when the value is set past its own setter.
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, text);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

/** What was put into a field here and when, and whether a button beside it was pressed since. */
const putHere = new Map<Field, { readonly value: string; readonly at: number; isPressed: boolean }>();
const notePressed = ({ target }: Event): void => {
  const button = target instanceof Element ? target.closest('button') : null;
  const form = button?.closest('form, .gv-card, [role="dialog"]') ?? button?.parentElement;
  for (const [field, put] of putHere) if (form?.contains(field)) put.isPressed = true;
};

/** Whether a field holds again what it did, or did until somebody went on. Text is put back, unless somebody has typed something else there since. */
function isBack({ value, choice, ...spot }: FilledField, fields: readonly Field[]): boolean {
  const field = value === undefined ? undefined : atSpot(spot, fields, nameOf);
  // What is typed into one field can have others drawn anew. The new ones are found the next time.
  if (!field?.isConnected || value === undefined) return false;
  const put = putHere.get(field);
  const isPut = put?.value === value;
  if (stateOf(field) !== value) {
    // It was back, and somebody has gone on from there: typed something else, or sent it
    if (isPut && (lastTypedAt(field) > put.at || (put.isPressed && stateOf(field) === ''))) return true;
    if (choice !== undefined || field.disabled) return false;
    if (fieldsBefore.has(field) && !isPut) return false;
    noteField(field, stateOf(field));
    type(field, value);
  } else {
    noteField(field, '');
    if (isPut) return true;
  }
  putHere.set(field, { value, at: performance.now(), isPressed: false });
  return field.isConnected && stateOf(field) === value;
}

let hasBegun = false;

/**
 * The page is connected, so that its parts read what they show: what was typed goes back into them. Until they have read
 * it, they can still put something else there.
 */
export function bringBack(): void {
  if (hasBegun || !before) return;
  hasBegun = true;
  let isRead = false;
  let endsAt = performance.now() + LOOK_FOR_MS;
  let isScrolling = false;
  const boxOf = new Map<ScrolledBox, Element>();
  const rowsSeen = new Map<Element, number>();
  /** The first thing that was in sight, once its box is there and has it. */
  const firstOf = (spot: ScrolledBox): Element | undefined => {
    const box = boxOf.get(spot);
    return box?.isConnected ? firstInSight(rowsOf(box), spot) : undefined;
  };
  /** Until everything is read and drawn, what is above can still change. Then the boxes are scrolled again, unless somebody does something. */
  const scrollBack = (): void => {
    if (lastActedAt() > 0) scrolled = [];
    // What is still being read is waited for however long that takes, and nothing is done meanwhile.
    else if (performance.now() > endsAt) scrolled = scrolled.filter((spot) => !firstOf(spot));
    isScrolling = scrolled.length > 0 && performance.now() <= endsAt;
    if (!isScrolling) return;
    for (const spot of scrolled) {
      const box = boxOf.get(spot);
      if (!box?.isConnected) continue;
      const first = firstOf(spot);
      if (first) {
        // What is above a row can be higher or gone by now. As long as the row isn't there, its card says where the page was.
        const row = spot.inIt && [...rowsWithin(first, box), ...rowsWithin(box, box)].find((one) => rowOf(one) === spot.inIt?.row);
        const by = (row ?? first).getBoundingClientRect().top - box.getBoundingClientRect().top - (row && spot.inIt ? spot.inIt : spot).below;
        if (Math.abs(by) >= 1) box.scrollTop += by;
      } else if (box.scrollHeight - box.clientHeight - box.scrollTop >= 1) {
        // At its end a list reads its next rows. How far down that is only shows once those before it are drawn.
        box.scrollTop = box.scrollHeight;
      }
    }
    requestAnimationFrame(scrollBack);
  };
  const lookForBoxes = (): void => {
    if (scrolled.length === 0) return;
    if (scrolled.some((spot) => !boxOf.get(spot)?.isConnected)) {
      const boxes = allBoxes();
      for (const spot of scrolled) {
        const box = atSpot(spot, boxes, boxName);
        if (box) boxOf.set(spot, box);
      }
    }
    for (const box of boxOf.values()) {
      const count = rowsOf(box).length + rowsWithin(box, box).length;
      if (rowsSeen.get(box) === count) continue;
      rowsSeen.set(box, count);
      endsAt = performance.now() + LOOK_FOR_MS;
    }
    if (!isScrolling) scrollBack();
  };
  const putBack = (): void => {
    if (waiting.length > 0) {
      const fields = fieldsIn(document);
      const left = waiting.filter((one) => !isBack(one, fields));
      if (isRead && left.length !== waiting.length) {
        waiting = left;
        show();
      }
    }
    lookForBoxes();
    if (!isRead || waiting.length > 0 || scrolled.length > 0) return;
    changes.disconnect();
    document.removeEventListener('click', notePressed, true);
  };
  const changes = new MutationObserver(putBack);
  const end = (): void => {
    const left = endsAt - performance.now();
    if (left > 0) {
      setTimeout(end, left);
      return;
    }
    isRead = true;
    putBack();
    show();
  };
  changes.observe(document.body, { childList: true, subtree: true });
  document.addEventListener('click', notePressed, true);
  putBack();
  setTimeout(end, LOOK_FOR_MS);
}

/** So many more rows than there were above it, and it isn't in the list any more. */
const ROWS_ADDED = 20;

/** What was the first thing in sight of a box. Missing as long as its list isn't read that far. */
function firstInSight(rows: readonly Element[], { child, row }: ScrolledBox): Element | undefined {
  const at = rows[child];
  if (row === undefined || (at && rowOf(at) === row)) return at;
  return rows.find((other) => rowOf(other) === row) ?? (rows.length > child + ROWS_ADDED ? at : undefined);
}
