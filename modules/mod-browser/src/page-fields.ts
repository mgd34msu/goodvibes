/** What the user's own app has to know of the fields of a page, because it shows a list or a keyboard of its own for them. */
import type { FocusedField, PageChoice, PageRect, TextPlace } from '@goodvibes/contracts/browser-view';
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost } from './controller-host.ts';

/** The element that is written in, also in a component or in a frame that a script of the page can look into. */
const FOCUSED = `
  let el = document.activeElement, dx = 0, dy = 0;
  for (;;) {
    if (el?.shadowRoot?.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el?.localName === 'iframe' || el?.localName === 'frame') {
      let inside; try { inside = el.contentDocument?.activeElement; } catch { /* of another site */ }
      if (inside) { const r = el.getBoundingClientRect(); dx += r.left + el.clientLeft; dy += r.top + el.clientTop; el = inside; continue; }
    }
    break;
  }`;

const READ_FIELDS = (withPlaces: boolean): string => `(() => {
  ${FOCUSED}
  const PICKED = /^(?:date|time|datetime-local|month|week|color)$/;
  const NO_TEXT = /^(?:button|checkbox|radio|submit|reset|image|file|range|hidden|color|date|time|datetime-local|month|week)$/;
  const rectOf = (e, x, y) => { const r = e.getBoundingClientRect(); return { x: r.left + x, y: r.top + y, width: r.width, height: r.height }; };
  const kindOf = (e) => {
    if (e.isContentEditable || e.localName === 'textarea') return e.readOnly || e.disabled ? undefined : 'lines';
    if (e.localName !== 'input' || NO_TEXT.test(e.type) || e.readOnly || e.disabled) return undefined;
    const mode = e.inputMode;
    if (/one-time-code/.test(e.autocomplete || '')) return mode === 'numeric' || mode === 'tel' || e.type === 'number' || e.type === 'tel' ? 'pin' : 'code';
    if (mode === 'numeric') return 'number';
    if (mode === 'decimal' || mode === 'tel' || mode === 'email' || mode === 'url' || mode === 'search') return mode;
    return e.type === 'number' ? 'decimal' : /^(?:tel|email|url|search|password)$/.test(e.type) ? e.type : 'text';
  };
  const out = { hasFocus: document.hasFocus(), goesInto: el?.localName === 'iframe' || el?.localName === 'frame' };
  const kind = el ? kindOf(el) : undefined;
  if (kind) {
    const typed = el.list ? el.value.toLowerCase() : '';
    const suggestions = el.list ? [...el.list.options].map((o) => o.value || o.label).filter((o) => o && o.toLowerCase() !== typed && o.toLowerCase().includes(typed)).slice(0, 50) : [];
    out.field = { kind, ...rectOf(el, dx, dy), ...(suggestions.length > 0 ? { suggestions } : {}) };
  }
  const isList = el?.localName === 'select' && !el.multiple && !(el.size > 1);
  if (isList || (el?.localName === 'input' && PICKED.test(el.type))) {
    try { out.isOpen = el.matches(':open'); } catch { out.isOpen = false; }
    const at = rectOf(el, dx, dy);
    out.choice = isList
      ? {
        kind: 'list', ...at, chosen: el.selectedIndex,
        choices: [...el.options].flatMap((o, at) => {
          const around = o.parentElement?.localName === 'optgroup' ? o.parentElement : undefined;
          if (o.hidden || around?.hidden) return [];
          return [{ at, label: o.label || o.text, ...(o.disabled || around?.disabled ? { isOff: true } : {}), ...(around?.label ? { group: around.label } : {}) }];
        }),
      }
      : { kind: el.type, ...at, value: el.value, ...(el.min ? { min: el.min } : {}), ...(el.max ? { max: el.max } : {}), ...(el.step ? { step: el.step } : {}) };
  }
  if (${withPlaces}) {
    out.places = [];
    const look = (doc, x, y, width, height) => {
      for (const e of doc.querySelectorAll('input,textarea,[contenteditable]')) {
        const kind = kindOf(e);
        if (!kind) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.right <= 0 || r.top >= height || r.left >= width) continue;
        const seen = doc.elementFromPoint(Math.min(Math.max(r.left + r.width / 2, 0), width - 1), Math.min(Math.max(r.top + r.height / 2, 0), height - 1));
        if (seen && (seen === e || e.contains(seen) || (seen.localName === 'label' && seen.control === e))) out.places.push({ kind, ...rectOf(e, x, y) });
      }
      for (const f of doc.querySelectorAll('iframe,frame')) {
        let inside; try { inside = f.contentDocument; } catch { /* of another site */ }
        if (!inside) continue;
        const r = f.getBoundingClientRect();
        look(inside, x + r.left + f.clientLeft, y + r.top + f.clientTop, f.clientWidth, f.clientHeight);
      }
    };
    look(document, 0, 0, innerWidth, innerHeight);
  }
  return JSON.stringify(out);
})()`;

interface FieldsRead {
  readonly hasFocus: boolean;
  /** What is written in lies in a frame that this one can't look into. */
  readonly goesInto: boolean;
  readonly field?: FocusedField;
  readonly choice?: PageChoice;
  /** The browser shows its own window for `choice`, which is not in the pictures. */
  readonly isOpen?: boolean;
  readonly places?: readonly TextPlace[];
}

export interface PageFields {
  readonly field?: FocusedField | undefined;
  readonly choice?: PageChoice | undefined;
  readonly isOpen: boolean;
  readonly places: readonly TextPlace[];
  /** The session of the frame that is written in, when it has one of its own. */
  readonly focusedIn?: string | undefined;
}

const valueOf = (evalRes: Record<string, unknown>): unknown => (evalRes['result'] as { readonly value?: unknown } | undefined)?.value;

const moved = <T extends PageRect>(rect: T, x: number, y: number): T => ({ ...rect, x: rect.x + x, y: rect.y + y });

/** Where a frame with a session of its own lies in the page. */
async function placeOf(cdp: CdpSessionClient, sessions: ReadonlyMap<string, string | undefined>, cdpSessionId: string): Promise<{ readonly x: number; readonly y: number }> {
  let x = 0;
  let y = 0;
  for (let at: string | undefined = cdpSessionId; at !== undefined && sessions.has(at);) {
    const around = cdp.sessionAround(at);
    const { backendNodeId } = await cdp.sendToFrame('DOM.getFrameOwner', { frameId: sessions.get(at) }, around);
    const { model } = await cdp.sendToFrame('DOM.getBoxModel', { backendNodeId }, around);
    const [left = 0, top = 0] = (model as { readonly content?: readonly number[] } | undefined)?.content ?? [];
    x += left;
    y += top;
    at = around;
  }
  return { x, y };
}

const readIn = async (host: BrowserControllerHost, cdp: CdpSessionClient, withPlaces: boolean, cdpSessionId?: string): Promise<FieldsRead | undefined> => {
  const { evalRes } = await host.evaluateInIsolatedWorld(cdp, READ_FIELDS(withPlaces), { cdpSessionId });
  const said = valueOf(evalRes);
  return typeof said === 'string' ? JSON.parse(said) as FieldsRead : undefined;
};

/** The frames of a page that have a session of their own, with the ID of each frame. */
export function frameSessions(host: BrowserControllerHost, pageId: string): ReadonlyMap<string, string | undefined> {
  const children = [...(host.cdpTargetIds.get(pageId)?.childSessions ?? [])];
  return new Map(children.flatMap(([id, child]) => (child.type === 'iframe' && child.ready ? [[id, child.targetId] as const] : [])));
}

/** `withPlaces` also gives where text can be written, for a phone. */
export async function readFields(host: BrowserControllerHost, pageId: string, withPlaces: boolean): Promise<PageFields> {
  const { cdp } = host.requireCdp(pageId);
  const page = await readIn(host, cdp, withPlaces);
  if (!page) return { isOpen: false, places: [] };
  if (!page.goesInto && !withPlaces) return { ...page, isOpen: page.isOpen === true, places: [] };
  const sessions = frameSessions(host, pageId);
  const frames = await Promise.all([...sessions.keys()].map(async (id) => {
    try {
      const read = await readIn(host, cdp, withPlaces, id);
      const at = read && (read.field || read.choice || read.places?.length) ? await placeOf(cdp, sessions, id) : undefined;
      return read && at ? [{ id, read, at }] : [];
    } catch {
      return []; // It has gone, or it still loads.
    }
  }));
  const all = frames.flat();
  const focused = page.goesInto ? all.find(({ read }) => read.hasFocus && !read.goesInto && (read.field || read.choice)) : undefined;
  const { field, choice, isOpen = false } = focused?.read ?? page;
  const { x, y } = focused?.at ?? { x: 0, y: 0 };
  return {
    field: field && moved(field, x, y),
    choice: choice && moved(choice, x, y),
    isOpen,
    places: [...page.places ?? [], ...all.flatMap(({ read, at }) => (read.places ?? []).map((place) => moved(place, at.x, at.y)))],
    focusedIn: focused?.id,
  };
}

const inFocused = async (host: BrowserControllerHost, pageId: string, focusedIn: string | undefined, script: string, isAction = false): Promise<unknown> => {
  const { cdp } = host.requireCdp(pageId);
  const cdpSessionId = focusedIn !== undefined && frameSessions(host, pageId).has(focusedIn) ? focusedIn : undefined;
  const { evalRes } = await host.evaluateInIsolatedWorld(cdp, `(() => { ${FOCUSED} ${script} })()`, { cdpSessionId, action: isAction });
  return valueOf(evalRes);
};

/** Puts in what the user has chosen, and tells the page of it as the browser would. */
export async function putIn(host: BrowserControllerHost, pageId: string, focusedIn: string | undefined, value: string | number): Promise<void> {
  await inFocused(host, pageId, focusedIn, `
    if (!el) return 'missing';
    const chosen = ${JSON.stringify(value)};
    if (el.localName === 'select') { if (el.selectedIndex === chosen) return 'ok'; el.selectedIndex = chosen; } else { if (el.value === chosen) return 'ok'; el.value = chosen; }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';`, true);
}

/** Tells the page of a paste. True when it has taken the text itself, as a code of which each digit has a field of its own. */
export async function tellOfPaste(host: BrowserControllerHost, pageId: string, focusedIn: string | undefined, text: string, html: string | undefined): Promise<boolean> {
  return await inFocused(host, pageId, focusedIn, `
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', ${JSON.stringify(text)});
    const html = ${JSON.stringify(html ?? '')};
    if (html) clipboardData.setData('text/html', html);
    const at = el ?? document.body;
    if (!at.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true }))) return true;
    return Boolean(html) && at.isContentEditable && at.ownerDocument.execCommand('insertHTML', false, html);`, true) === true;
}

/** The text that is marked. Nothing for a password, as in a browser. */
export async function markedText(host: BrowserControllerHost, pageId: string, focusedIn: string | undefined): Promise<string> {
  const said = await inFocused(host, pageId, focusedIn, `
    if (el?.localName === 'textarea' || (el?.localName === 'input' && el.type !== 'password')) {
      try { if (el.selectionEnd > el.selectionStart) return el.value.slice(el.selectionStart, el.selectionEnd); } catch { /* a field without a selection */ }
    }
    const root = el?.getRootNode();
    return String((root?.getSelection ? root.getSelection() : el?.ownerDocument.getSelection()) ?? document.getSelection() ?? '');`);
  return typeof said === 'string' ? said : '';
}

/** After the page got smaller, as when the keyboard of a phone opens, the field may be out of sight. */
export async function showFocused(host: BrowserControllerHost, pageId: string, focusedIn: string | undefined): Promise<void> {
  await inFocused(host, pageId, focusedIn, `
    if (el && el !== document.body) el.scrollIntoViewIfNeeded?.(true);
    return 'ok';`);
}
