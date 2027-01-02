import { firstChars } from '@goodvibes/contracts';
import { doAtOnce, type Steps } from '@goodvibes/sandbox';
import type { CardDataHider, CardFieldGuard } from './secret-fill.ts';
import type { BrowserRefAction } from './url-guard.ts';

export interface BrowserControlSnapshot {
  readonly ref: string;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly selector: string;
  readonly inputType?: string | undefined;
  readonly autocomplete?: string | undefined;
  /** What it holds: of a list the chosen entries, of a field for files their names. */
  readonly value?: string | undefined;
  /** What can be chosen in a list of the browser's own. */
  readonly choices?: readonly string[] | undefined;
  /** More than one of them can be chosen. */
  readonly takesSeveral?: boolean | undefined;
  readonly states?: readonly ControlState[] | undefined;
  readonly disabled: boolean;
  readonly submits: boolean;
  readonly sensitive: boolean;
  readonly cardField: boolean;
  readonly inForm: boolean;
  /** Which form of its page or frame it belongs to. */
  readonly form?: number | undefined;
  /** The site of the frame this control is in, when that frame comes from another origin than the page. */
  readonly frame?: string | undefined;
  readonly place?: ControlPlace | undefined;
}

/** Shown in the window now, or not to be brought there by scrolling, like the entries of a closed menu. Without it: further on the page. */
export type ControlPlace = 'screen' | 'hidden';

/** As it is shown to the agent. */
export type ControlState = 'checked' | 'not checked' | 'partly checked' | 'chosen' | 'open' | 'closed' | 'read-only';

export interface BrowserPageControlSnapshot {
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly capturedAt: number;
  readonly textExcerpt: string;
  /** In the order of the page. */
  readonly controls: readonly BrowserControlSnapshot[];
  /** What the page has and what of it is missing here. */
  readonly missing?: MissingOfPage | undefined;
  /** For a purchase only: the texts of the frames that the page itself fills, which are not in `textExcerpt` then. */
  readonly frameTexts?: readonly string[] | undefined;
}

/** Characters of the text and controls that the free memory had no room for. */
export interface LeftOut {
  readonly textChars: number;
  readonly controls: number;
}

export interface MissingOfPage extends LeftOut {
  /** The sites of frames that are still loading or did not answer; empty for one whose site isn't known yet. */
  readonly frames: readonly string[];
  /** Only the beginning of the page has arrived. */
  readonly isArriving: boolean;
  /** It is a PDF, which the browser shows with a program of its own. */
  readonly isPdf?: boolean | undefined;
  /** The addresses of the PDFs that it shows in itself. */
  readonly pdfs: readonly string[];
}

export interface RawDomControl {
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly selector: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly value?: string;
  readonly choices?: readonly string[];
  readonly takesSeveral?: boolean;
  readonly states?: readonly ControlState[];
  readonly disabled?: boolean;
  readonly submits?: boolean;
  readonly inForm?: boolean;
  readonly form?: number;
  readonly frame?: string;
  readonly place?: ControlPlace;
  /** A field that nobody can see, however it is hidden. */
  readonly unseen?: boolean;
}

/** What `collectPageScript` gives back. */
export interface CollectedPage {
  readonly title?: string;
  readonly href?: string;
  readonly text?: string;
  /** The texts of the frames that belong to the same site. */
  readonly frameTexts?: readonly string[];
  /** How many characters all these texts have. */
  readonly textLength?: number;
  readonly controls?: readonly RawDomControl[];
  readonly controlCount?: number;
  /** The sites of frames that nothing has arrived for yet. */
  readonly waitingFrames?: readonly string[];
  /** More of it is still to come, also if only a picture. */
  readonly loading?: boolean;
  /** Text and controls are still to come. */
  readonly arriving?: boolean;
  readonly isPdf?: boolean;
  /** What of a long page is not here: so many parts wait in the page until they are fetched one by one (`readPage`). */
  readonly rest?: { readonly id: number; readonly parts: number };
}

/** A part of what a long page has: more controls, or more of a text, 0 for that of the page itself and the others for its frames. */
export interface PartOfPage {
  readonly controls?: readonly RawDomControl[];
  readonly of?: number;
  readonly text?: string;
}

export function leftOutOf(page: CollectedPage): LeftOut {
  const read = [page.text ?? '', ...(page.frameTexts ?? [])].reduce((sum, text) => sum + text.length, 0);
  return {
    textChars: Math.max(0, (page.textLength ?? 0) - read),
    controls: Math.max(0, (page.controlCount ?? 0) - (page.controls?.length ?? 0)),
  };
}

const SENSITIVE_AUTOCOMPLETE = /cc-number|cc-csc|cc-exp|current-password|new-password|one-time-code|card_number|card_expiry|card_cvv|card_holder|password_or_otp/i;
const SENSITIVE_NAME = /(?:^|[^a-z0-9])(card[\s_-]*number|card[\s_-]*num|card[\s_-]*pan|cc[\s_-]*(?:number|num|csc|cvv2?|cvc2?|exp(?:iry|iration|[\s_-]*(?:date|month|year))?)|pan|cvv2?|cvc2?|csc|cid|security[\s_-]*code|card[\s_-]*code|password|passwd|passcode|passphrase|otp|one[\s_-]*time[\s_-]*code|mfa[\s_-]*code|pin|ssn|token|secret|api[\s_-]*key|access[\s_-]*key|private[\s_-]*key)(?:$|[^a-z0-9])/i;

const CARD_AUTOCOMPLETE = /cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|card_number|card_expiry|card_cvv|card_holder/i;
const CARD_NAME = /(?:^|[^a-z0-9])(card[\s_-]*number|card[\s_-]*num|card[\s_-]*pan|cc[\s_-]*(?:number|num|csc|cvv2?|cvc2?|exp(?:iry|iration|[\s_-]*(?:date|month|year))?|name)|cardholder(?:[\s_-]*name)?|card[\s_-]*holder(?:[\s_-]*name)?|cvv2?|cvc2?|csc|cid|security[\s_-]*code|card[\s_-]*code|expir(?:y|ation)(?:[\s_-]*(?:date|month|year))?|exp[\s_-]*(?:date|month|year|mm|yy)|mm[\s_-]*\/[\s_-]*yy(?:yy)?)(?:$|[^a-z0-9])/i;

const ALLOWED_CARD_INPUT_TYPES = new Set(['', 'text', 'password', 'tel', 'number']);
const CARD_EXPIRY_AUTOCOMPLETE = /cc-exp(?:-month|-year)?|card_expiry/i;
const CARD_EXPIRY_NAME = /(?:^|[^a-z0-9])(cc[\s_-]*exp(?:iry|iration|[\s_-]*(?:date|month|year))?|expir(?:y|ation)(?:[\s_-]*(?:date|month|year))?|exp[\s_-]*(?:date|month|year|mm|yy)|mm[\s_-]*\/[\s_-]*yy(?:yy)?)(?:$|[^a-z0-9])/i;
const EXPLICIT_CC_AUTOCOMPLETE = /\bcc-(?:number|csc|exp|exp-month|exp-year|name)\b/i;
const UNSAFE_CARD_META = /(?:^|[^a-z0-9])(search|query|comment|message|notes?|feedback|review|chat|memo|bio|subject|body)(?:$|[^a-z0-9])/i;

function normalizeControlMeta(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
}

function stripAncestorBodyTag(selector: string): string {
  return selector.replace(/(^|>>>|[>+~\s])body(?=\s*(?:[>+~]|\s)(?!\s*$))/gi, '$1');
}

/** The part of a selector that tells what a control is for. An ID far above it names the page or a whole section. */
function nearestParts(selector: string): string {
  if (selector.includes(' >>> ')) return selector.split(' >>> ').map(nearestParts).join(' >>> ');
  let from = selector.length;
  for (let part = 0; part < 8; part += 1) {
    from = selector.lastIndexOf(' > ', from - 1);
    if (from < 0) return selector;
  }
  return selector.slice(from + 3);
}

/** Of a list also the first choices, such as “Expiry month”. */
const saysOfItself = ({ name, choices }: RawDomControl): string =>
  normalizeControlMeta(choices ? `${name} ${firstChars(choices.join(' '), 120)}` : name);

export function isCardFieldControl(ctrl: RawDomControl): boolean {
  const tag = ctrl.tag.toLowerCase();
  if (tag !== 'input' && tag !== 'select') return false;
  if (ctrl.role.trim().toLowerCase() === 'searchbox') return false;
  const selector = nearestParts(ctrl.selector);
  const normalizedName = saysOfItself(ctrl);
  const normalizedSelector = normalizeControlMeta(selector);
  const strippedSelector = stripAncestorBodyTag(selector);
  const hasExplicitCcAutocomplete = Boolean(ctrl.autocomplete && EXPLICIT_CC_AUTOCOMPLETE.test(ctrl.autocomplete));
  if ((UNSAFE_CARD_META.test(normalizedName) || UNSAFE_CARD_META.test(normalizeControlMeta(strippedSelector))) && !hasExplicitCcAutocomplete) {
    return false;
  }
  const type = (ctrl.inputType ?? '').trim().toLowerCase();
  if (tag === 'input') {
    if (type === 'month') {
      const hasExpiryMeta = Boolean(ctrl.autocomplete && CARD_EXPIRY_AUTOCOMPLETE.test(ctrl.autocomplete))
        || CARD_EXPIRY_NAME.test(normalizedName)
        || CARD_EXPIRY_NAME.test(normalizedSelector);
      return hasExpiryMeta;
    }
    if (!ALLOWED_CARD_INPUT_TYPES.has(type)) return false;
  }
  if (ctrl.autocomplete && CARD_AUTOCOMPLETE.test(ctrl.autocomplete)) return true;
  if (CARD_NAME.test(normalizedName) || CARD_NAME.test(normalizedSelector)) return true;
  return false;
}

export function isSensitiveControl(ctrl: RawDomControl): boolean {
  const type = (ctrl.inputType ?? '').trim().toLowerCase();
  if (type === 'password') return true;
  if (ctrl.autocomplete && SENSITIVE_AUTOCOMPLETE.test(ctrl.autocomplete)) return true;
  if (SENSITIVE_NAME.test(saysOfItself(ctrl))) return true;
  if (SENSITIVE_NAME.test(normalizeControlMeta(nearestParts(ctrl.selector)))) return true;
  return false;
}

/** The types of a field that are buttons. */
const BUTTON_TYPES: readonly string[] = ['submit', 'button', 'reset', 'image'];
const WITH_CONTENT: readonly string[] = ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'];

/** What sort of control it is, in a word for the agent, such as `checkbox`, `date` or `choice`. */
export function kindOf({ tag, role, inputType = 'text', takesSeveral }: Pick<BrowserControlSnapshot, 'tag' | 'role' | 'inputType' | 'takesSeveral'>): string {
  if (tag === 'input' && role === 'input') return BUTTON_TYPES.includes(inputType) ? 'button' : inputType === 'range' ? 'slider' : inputType;
  if (takesSeveral) return 'multiple choice';
  if (tag === 'select' && role === 'combobox') return 'choice';
  if (role !== tag || tag === 'button' || tag === 'textarea') return role;
  return tag === 'summary' ? 'fold-out' : 'clickable';
}

/** Whether it holds something that is typed or chosen, which its name doesn't say. */
export function hasContent({ tag, role, inputType = 'text' }: Pick<BrowserControlSnapshot, 'tag' | 'role' | 'inputType'>): boolean {
  if (tag === 'input') return !BUTTON_TYPES.includes(inputType) && inputType !== 'checkbox' && inputType !== 'radio';
  return tag === 'select' || tag === 'textarea' || WITH_CONTENT.includes(role);
}

/**
 * Whether pressing `key` can submit a form. Enter always can, whatever
 * modifiers come with it (Control+Enter sends a chat box); Space does when the
 * focused control is one that submits (a submit button). The key is read by its
 * final segment, so the spelling of the combination does not matter.
 */
export function keyCanSubmit(key: string, controlSubmits: boolean): boolean {
  const final = (key.length > 1 && key.endsWith('+') ? '+' : key.split('+').pop() ?? key).toLowerCase();
  if (final === 'enter' || final === 'numpadenter' || final === 'return') return true;
  return controlSubmits && (final === 'space' || final === 'spacebar' || final === ' ');
}

/** Name, code and number of the keys that do something other than typing a character, by their lower-case spelling. */
const NAMED_KEYS: Readonly<Record<string, readonly [key: string, code: string, keyCode: number]>> = {
  enter: ['Enter', 'Enter', 13],
  return: ['Enter', 'Enter', 13],
  numpadenter: ['Enter', 'NumpadEnter', 13],
  space: [' ', 'Space', 32],
  spacebar: [' ', 'Space', 32],
  ' ': [' ', 'Space', 32],
  tab: ['Tab', 'Tab', 9],
  escape: ['Escape', 'Escape', 27],
  esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46],
  home: ['Home', 'Home', 36],
  end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33],
  pagedown: ['PageDown', 'PageDown', 34],
  arrowup: ['ArrowUp', 'ArrowUp', 38],
  arrowdown: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39],
};

const SHIFT = 8;
const KEY_MODIFIERS: Readonly<Record<string, number>> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: SHIFT };

/** The keys that write something other than a letter, as on a US keyboard. */
const SIGN_KEYS: ReadonlyArray<readonly [alone: string, withShift: string, code: string, keyCode: number]> = [
  ...[...')!@#$%^&*('].map((sign, digit) => [String(digit), sign, `Digit${digit}`, 48 + digit] as const),
  [';', ':', 'Semicolon', 186],
  ['=', '+', 'Equal', 187],
  [',', '<', 'Comma', 188],
  ['-', '_', 'Minus', 189],
  ['.', '>', 'Period', 190],
  ['/', '?', 'Slash', 191],
  ['`', '~', 'Backquote', 192],
  ['[', '{', 'BracketLeft', 219],
  ['\\', '|', 'Backslash', 220],
  [']', '}', 'BracketRight', 221],
  ['\'', '"', 'Quote', 222],
];

/** The key for one character. One that a US keyboard doesn't have has no number: with a wrong one Chromium takes it for another key. */
function keyOf(character: string, isShifted: boolean): readonly [key: string, code: string, keyCode: number] {
  if (/^[a-z]$/i.test(character)) {
    const upper = character.toUpperCase();
    return [isShifted ? upper : character, `Key${upper}`, upper.charCodeAt(0)];
  }
  const found = SIGN_KEYS.find(([alone, withShift]) => alone === character || withShift === character);
  if (!found) return [isShifted ? character.toUpperCase() : character, '', 0];
  const [, withShift, code, keyCode] = found;
  return [isShifted ? withShift : character, code, keyCode];
}

interface KeyPress {
  readonly key: string;
  readonly code?: string;
  readonly windowsVirtualKeyCode?: number;
  readonly modifiers: number;
  readonly text?: string;
  readonly unmodifiedText?: string;
}

/** What Chromium needs to press this key as a person would, e.g. `Enter`, `a` or `Control+Enter`. */
export function keyPressEvent(spelling: string): KeyPress {
  const isPlus = spelling.length > 1 && spelling.endsWith('+');
  const parts = isPlus ? spelling.slice(0, -1).split('+') : spelling.split('+');
  const last = isPlus || spelling === '+' ? '+' : parts.pop() ?? spelling;
  const named = parts.reduce((sum, name) => sum | (KEY_MODIFIERS[name.trim().toLowerCase()] ?? 0), 0);
  const functionKey = /^f([1-9]|1[0-2])$/i.exec(last)?.[1];
  const [key, code, keyCode] = NAMED_KEYS[last.toLowerCase()]
    ?? (functionKey ? [`F${functionKey}`, `F${functionKey}`, 111 + Number(functionKey)] : last.length === 1 ? keyOf(last, (named & SHIFT) !== 0) : [last, '', 0]);
  // A capital letter, and a sign such as "%", are written with Shift held.
  const modifiers = named === 0 && (/^[A-Z]$/.test(key) || SIGN_KEYS.some(([, withShift]) => withShift === key)) ? SHIFT : named;
  const text = key === 'Enter' ? '\r' : key.length === 1 ? key : undefined;
  return {
    key,
    ...(code ? { code } : {}),
    ...(keyCode ? { windowsVirtualKeyCode: keyCode } : {}),
    modifiers,
    ...(text !== undefined && (modifiers & ~SHIFT) === 0 ? { text, unmodifiedText: text } : {}),
  };
}

export const noControl = (pageId: string, ref: string): string =>
  `No control on page "${pageId}" has the ref "${ref}" now. The page may have changed: take a new snapshot (browser_snapshot) and use the ref from it.`;

/**
 * Determine whether an action on a snapshot control can trigger an outward form submission
 * (clicking a submit button or pressing a form-submitting key inside a form field / submit control).
 */
export function isFormSubmittingAction(
  ctrl: BrowserControlSnapshot,
  action: BrowserRefAction,
  key?: string,
): boolean {
  if (action === 'click' && ctrl.submits) return true;
  if (action === 'press' && key !== undefined) {
    if (ctrl.submits && keyCanSubmit(key, true)) return true;
    if (ctrl.inForm && keyCanSubmit(key, false)) return true;
  }
  return false;
}

/**
 * `ownFrameDocument(el)`: what a frame shows when it is part of the page itself: from the same origin, or without an address,
 * as an editor makes one for its text. Null for one of another site, and for one that nothing has arrived for yet.
 */
const OWN_FRAME_HELPER = `function ownFrameDocument(el) {
  try {
    if (!el.tagName || !/^i?frame$/i.test(el.tagName) || !el.contentWindow || typeof location === 'undefined') return null;
    const doc = el.contentDocument;
    if (!doc) return null;
    if (el.contentWindow.location.origin === location.origin) return doc;
    return doc.URL === 'about:srcdoc' || (doc.URL === 'about:blank' && !/^https?:/.test(el.src)) ? doc : null;
  } catch {
    return null;
  }
}`;

/**
 * Shadow- and same-origin-`<iframe>`-piercing selector resolver snippet evaluated inside CDP.
 * Splits on `>>>` boundaries and traverses either `el.shadowRoot` or a same-origin `<iframe>`'s
 * `contentDocument` at each hop; NEVER falls back to outer/light DOM when `>>>` is present.
 */
export const QUERY_SELECTOR_DEEP_HELPER = `${OWN_FRAME_HELPER}
function querySelectorDeep(root, selector) {
  if (!root || typeof selector !== 'string' || !selector.trim()) return null;
  if (selector.indexOf('>>>') === -1) {
    return typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
  }
  const segments = selector.split('>>>').map((s) => s.trim());
  if (segments.length < 2 || segments.some((s) => !s)) return null;
  let currentRoot = root;
  let found = null;
  for (let i = 0; i < segments.length; i += 1) {
    if (!currentRoot || typeof currentRoot.querySelector !== 'function') return null;
    found = currentRoot.querySelector(segments[i]);
    if (!found) return null;
    if (i < segments.length - 1) {
      if (found.shadowRoot) {
        currentRoot = found.shadowRoot;
      } else {
        const nextDoc = ownFrameDocument(found);
        if (!nextDoc) return null;
        currentRoot = nextDoc;
      }
    }
  }
  return found;
}`;

/**
 * Shadow-piercing + same-origin `<iframe>`-traversing element resolver snippet evaluated inside CDP.
 * Searches `document` first via `querySelectorDeep`. When `sel` contains `>>>`, resolution is strictly
 * anchored to the specified shadow/iframe hops (never recursing into arbitrary child frames).
 * For unscoped direct selectors without `>>>`, recurses into same-origin `<iframe>` documents up to depth 4.
 */
export const FIND_ELEMENT_DEEP_HELPER = `${QUERY_SELECTOR_DEEP_HELPER}
function findElInDoc(doc, sel, depth) {
  if (!doc || depth > 4) return null;
  let el = querySelectorDeep(doc, sel);
  if (el) return el;
  if (typeof sel !== 'string' || sel.indexOf('>>>') !== -1) return null;
  const frames = typeof doc.querySelectorAll === 'function' ? [...doc.querySelectorAll('iframe'), ...doc.querySelectorAll('frame')] : [];
  for (const f of frames) {
    el = findElInDoc(ownFrameDocument(f), sel, depth + 1);
    if (el) return el;
  }
  return null;
}
function findEl(sel) {
  return findElInDoc(document, sel, 0);
}`;

/** `isRichField(el)`: whether this is a field for rich text, such as that of a mail, and not something in one. */
const RICH_FIELD_HELPER = `function isRichField(el) {
    return el.isContentEditable === true && !(el.parentElement && el.parentElement.isContentEditable);
  }`;

/** `richFieldOf(el)`: the field for rich text that an element is in, with all that can be written in it. */
export const RICH_FIELD_OF_HELPER = `${RICH_FIELD_HELPER}
  function richFieldOf(el) {
    let field = el;
    while (!isRichField(field)) field = field.parentElement;
    // A whole document that can be written in, as in a frame of an editor.
    return field === field.ownerDocument.documentElement && field.ownerDocument.body ? field.ownerDocument.body : field;
  }`;

/** `nameOf(el, root, labelFor)`: what a control is called. `labelFor` finds the label that names an ID in a document or shadow root. */
const NAME_HELPER = `${RICH_FIELD_HELPER}

  function cssEscapeIdent(val) {
    const s = String(val);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    if (s === '-') return '\\\\-';
    return s
      .replace(/([^a-zA-Z0-9_-])/g, '\\\\$1')
      .replace(/^(\\d)/, (_, d) => '\\\\3' + d + ' ')
      .replace(/^-(\\d)/, (_, d) => '-\\\\3' + d + ' ');
  }

  function firstWithId(id, root, ownerDoc) {
    if (!id) return null;
    if (root && typeof root.getElementById === 'function') {
      const found = root.getElementById(id);
      if (found) return found;
    }
    if (root && typeof root.querySelector === 'function') {
      try {
        const found = root.querySelector('#' + cssEscapeIdent(id));
        if (found) return found;
      } catch {}
    }
    if (ownerDoc && typeof ownerDoc.getElementById === 'function') {
      return ownerDoc.getElementById(id);
    }
    return null;
  }

  /** The text of a label without what the fields in it hold. */
  function labelText(label) {
    if (!label.childNodes) return label.textContent;
    let text = '';
    const add = (node) => {
      if (node.nodeType === 3) text += node.data;
      else if (!/^(?:select|textarea)$/i.test(node.nodeName) && !(node.nodeType === 1 && isRichField(node))) node.childNodes.forEach(add);
    };
    label.childNodes.forEach(add);
    return text;
  }

  function nameOf(el, root, labelFor) {
    const parts = [];
    const pushPart = (raw) => {
      if (typeof raw !== 'string') return;
      const clean = raw.replace(/\\s+/g, ' ').trim();
      if (!clean) return;
      const lower = clean.toLowerCase();
      if (!parts.some((p) => p.toLowerCase() === lower || p.toLowerCase().includes(lower))) {
        parts.push(clean);
      }
    };
    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    const scope = (rootNode && (typeof rootNode.querySelector === 'function' || typeof rootNode.getElementById === 'function'))
      ? rootNode
      : (root && typeof root.querySelector === 'function' ? root : document);
    const ownerDoc = el.ownerDocument || document;

    const aria = el.getAttribute('aria-label');
    if (aria) pushPart(aria);

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy && labelledBy.trim()) {
      const ids = labelledBy.trim().split(/\\s+/);
      const refTexts = [];
      for (const id of ids) {
        const refEl = firstWithId(id, scope, ownerDoc);
        if (refEl) {
          const refTxt = (refEl.innerText || refEl.textContent || '').replace(/\\s+/g, ' ').trim();
          if (refTxt) refTexts.push(refTxt);
        }
      }
      if (refTexts.length > 0) pushPart(refTexts.join(' '));
    }

    if (el.id && scope && typeof scope.querySelector === 'function') {
      try {
        const lbl = labelFor(el.id, scope);
        if (lbl) pushPart(labelText(lbl));
      } catch {}
    }
    const parentLabel = el.closest && el.closest('label');
    if (parentLabel) pushPart(labelText(parentLabel));

    // What is written in a field is not its name, and neither are the choices of a list.
    const tag = (el.tagName || '').toLowerCase();
    const isRich = isRichField(el);
    const isEmpty = isRich || tag === 'select' || tag === 'textarea' || el.firstChild === null;
    const txt = isEmpty ? '' : (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (txt) pushPart(txt.slice(0, 120));

    const inputType = ((el.getAttribute && el.getAttribute('type')) || '').trim().toLowerCase();
    if (tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image')) {
      const val = el.getAttribute('value');
      if (val) pushPart(val.slice(0, 120));
    }

    const selfAlt = el.getAttribute('alt');
    if (selfAlt) pushPart(selfAlt);

    if (!isEmpty && el.firstElementChild !== null && typeof el.querySelectorAll === 'function') {
      try {
        const imgs = el.querySelectorAll('img[alt], input[type="image"][alt]');
        for (const img of imgs) {
          const imgAlt = img.getAttribute && img.getAttribute('alt');
          if (imgAlt) pushPart(imgAlt);
        }
      } catch {}
    }

    if (parts.length === 0) {
      const ph = el.getAttribute('placeholder') || (isRich && (el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder')));
      if (ph) pushPart(ph);
      // A list without a label often says it in a first entry that stands for no choice, such as “Choose a country”.
      const first = tag === 'select' && el.options ? el.options[0] : undefined;
      if (first && !first.value) pushPart(first.text);
      const title = el.getAttribute('title');
      if (title) pushPart(title);
      const nameAttr = el.getAttribute('name');
      if (nameAttr) pushPart(nameAttr);
    }

    return parts.join(' ').slice(0, 160);
  }`;

/**
 * `nameNow(el)`: what the control is called now, to compare with the snapshot. Undefined for a field whose own text is what is
 * typed into it: that changes while it stays the same control.
 */
export const NAME_NOW_HELPER = `${NAME_HELPER}
  function nameNow(el) {
    if (el.isContentEditable) return undefined;
    return nameOf(el, el.ownerDocument, (id, scope) => scope.querySelector('label[for="' + cssEscapeIdent(id) + '"]'));
  }`;

/** `isSwitchedOff(el)`: whether the browser does nothing with a click or a text here, also when only a group of fields around it is disabled. */
export const SWITCHED_OFF_HELPER = `function isSwitchedOff(el) {
    for (let each = el; each; each = each.parentElement) {
      if (!/^(?:button|input|select|textarea)$/i.test(each.tagName || '')) continue;
      return Boolean(each.disabled) || (typeof each.matches === 'function' && each.matches(':disabled'));
    }
    return false;
  }`;

/**
 * `isSeen(el)`: whether a person can see an element, on the screen or by scrolling to it. Not seen is what is see-through,
 * smaller than a letter, cut off by what is around it, or left of or above the page, where scripts put fields to trap robots.
 */
export const SEEN_HELPER = `function isSeen(el) {
    const LEAST = 4;
    const win = el.ownerDocument.defaultView;
    if (!win || win.innerWidth < LEAST || win.innerHeight < LEAST) return false;
    if (!el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) return false;
    const own = win.getComputedStyle(el);
    if (own.clip !== 'auto' || own.clipPath !== 'none') return false;
    const doc = el.ownerDocument;
    const root = doc.documentElement;
    const spanX = (box) => [box.left, box.right];
    const spanY = (box) => [box.top, box.bottom];
    /** What of a stretch is left inside another one. In something that scrolls it can be brought to any place. */
    const within = (span, around, overflow) => {
      if (overflow === 'visible' || span[1] - span[0] < LEAST) return span;
      return overflow === 'auto' || overflow === 'scroll' ? around : [Math.max(span[0], around[0]), Math.min(span[1], around[1])];
    };
    let x = spanX(el.getBoundingClientRect());
    let y = spanY(el.getBoundingClientRect());
    let opacity = 1;
    for (let each = el; each; each = each.parentElement || (each.parentNode && each.parentNode.host) || null) {
      const style = win.getComputedStyle(each);
      opacity *= Number(style.opacity);
      if (each === el || each === doc.body || each === root) continue;
      const around = each.getBoundingClientRect();
      x = within(x, spanX(around), style.overflowX);
      y = within(y, spanY(around), style.overflowY);
    }
    if (opacity < 0.1) return false;
    // The page itself: what lies before its beginning can't be scrolled to, and nothing can when it doesn't scroll.
    const page = [root, doc.body].filter(Boolean).map((each) => win.getComputedStyle(each));
    const isFixed = (axis) => page.some((style) => style[axis] === 'hidden' || style[axis] === 'clip');
    const from = page[0].direction === 'rtl' ? win.innerWidth - root.scrollWidth - win.scrollX : -win.scrollX;
    x = within(x, isFixed('overflowX') ? [0, win.innerWidth] : [from, from + root.scrollWidth], 'hidden');
    y = within(y, isFixed('overflowY') ? [0, win.innerHeight] : [-win.scrollY, root.scrollHeight - win.scrollY], 'hidden');
    if (x[1] - x[0] < LEAST || y[1] - y[0] < LEAST) return false;
    return win === window || !win.frameElement || isSeen(win.frameElement);
  }`;

/** So much of a page goes over at once, which takes a few milliseconds. */
const PART_CHARS = 1024 * 1024;

/**
 * Self-contained DOM + open-shadow-DOM interactive control collector evaluated inside CDP: every control and the whole text.
 * Assigns deterministic unique CSS selectors (scoping nested open shadow roots with ` >>> `)
 * and detects form membership and submit controls. A page with more than `maxChars` characters is cut there, and the counts tell.
 * What of a long page doesn't fit into one part waits in the page (`rest`).
 * Without `withUnaddressed` it leaves out frames that have no address of their own, such as those of advertisements in a shop.
 */
export const collectPageScript = (maxChars: number, withUnaddressed = true): string => `(() => {
  const MAX_CHARS = ${maxChars};
  const IS_FRAME = typeof window !== 'undefined' && window.top !== window;
  const results = [];
  const frameTexts = [];
  const waitingFrames = [];
  const visited = new Set();
  const forms = new Map();
  let controlCount = 0;
  let controlChars = 0;

  ${OWN_FRAME_HELPER}

  ${NAME_HELPER}

  ${SEEN_HELPER}

  ${SWITCHED_OFF_HELPER}

  const answering = new Map();
  /** Whether questions with a selector get a real answer here. */
  function answersSelectors(scope) {
    let answers = answering.get(scope);
    if (answers === undefined) {
      try {
        const probe = scope.querySelectorAll('__gv_probe_nonexistent__');
        answers = Boolean(probe) && probe.length === 0;
      } catch {
        answers = false;
      }
      answering.set(scope, answers);
    }
    return answers;
  }

  function isAnotherOne(sel, target, scope) {
    if (!scope || typeof scope.querySelectorAll !== 'function' || !answersSelectors(scope)) return false;
    try {
      const matches = scope.querySelectorAll(sel);
      return matches.length > 1 || (matches.length === 1 && matches[0] !== target);
    } catch {
      return false;
    }
  }

  // A form gives its field with the name "id" or "children" in place of its own ID and of what is in it.
  const idOf = (el) => (typeof el.id === 'string' ? el.id : el.getAttribute('id'));
  const childrenIn = (el) => (el.tagName === 'FORM' && typeof Element === 'function'
    ? Object.getOwnPropertyDescriptor(Element.prototype, 'children').get.call(el)
    : el.children);

  // Each element is looked at once for all the controls in it, so that a page with thousands of them is read quickly.
  // Which one of its kind an element is in the one around it, or 0 for the only one.
  const siblingNumbers = new Map();
  function selectorPart(el) {
    const tag = el.tagName.toLowerCase();
    const container = el.parentElement || (el.parentNode && el.parentNode.children ? el.parentNode : null);
    if (!container) return tag;
    const children = childrenIn(container);
    if (children.length > 1 && !siblingNumbers.has(el)) {
      const first = new Map();
      const count = new Map();
      for (const child of children) {
        const number = (count.get(child.tagName) || 0) + 1;
        count.set(child.tagName, number);
        if (number === 1) first.set(child.tagName, child);
        if (number === 2) siblingNumbers.set(first.get(child.tagName), 1);
        siblingNumbers.set(child, number === 1 ? 0 : number);
      }
    }
    const part = siblingNumbers.get(el) ? tag + ':nth-of-type(' + siblingNumbers.get(el) + ')' : tag;
    // At the top of a shadow root, where nothing above it can be named.
    return !el.parentElement && container.nodeType === 11 && container.host ? part + ':not(* > *)' : part;
  }

  const localSelectors = new Map();
  function uniqueSelectorInRoot(el) {
    const scope = (typeof el.getRootNode === 'function' ? el.getRootNode() : null) || el.ownerDocument || document;
    const below = [];
    let selector = '';
    for (let cur = el; cur; cur = cur.parentElement) {
      const known = localSelectors.get(cur);
      const id = known === undefined ? idOf(cur) : undefined;
      const byId = id ? '#' + cssEscapeIdent(id) : undefined;
      if (known !== undefined || (byId !== undefined && !isAnotherOne(byId, cur, scope))) {
        selector = known !== undefined ? known : byId;
        localSelectors.set(cur, selector);
        break;
      }
      below.push(cur);
    }
    for (const each of below.reverse()) {
      selector = selector ? selector + ' > ' + selectorPart(each) : selectorPart(each);
      localSelectors.set(each, selector);
    }
    return selector;
  }

  function uniqueSelector(el, hostSelectors) {
    const localSel = uniqueSelectorInRoot(el);
    if (!hostSelectors || hostSelectors.length === 0) return localSel;
    return hostSelectors.concat([localSel]).join(' >>> ');
  }

  const labels = new Map();
  function labelFor(id, scope) {
    if (!answersSelectors(scope)) return scope.querySelector('label[for="' + cssEscapeIdent(id) + '"]');
    let known = labels.get(scope);
    if (!known) {
      known = new Map();
      for (const label of scope.querySelectorAll('label[for]')) {
        const target = label.getAttribute('for');
        if (!known.has(target)) known.set(target, label);
      }
      labels.set(scope, known);
    }
    return known.get(id);
  }

  const ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'tab', 'switch', 'slider', 'spinbutton',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem',
  ]);
  const NO_CONTROLS = new Set(['html', 'body', 'iframe', 'frame']);
  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return true;
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') {
      const rawInputType = ((el.getAttribute && el.getAttribute('type')) || el.type || '').trim().toLowerCase();
      return tag !== 'input' || rawInputType !== 'hidden';
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (ROLES.has(role) || tag === 'summary' || isRichField(el)) return true;
    // What the page itself has made clickable, or has put where the Tab key goes.
    return !NO_CONTROLS.has(tag) && (el.getAttribute('onclick') != null || Number.parseInt(el.getAttribute('tabindex'), 10) >= 0);
  }

  function statesOf(el, inputType, role) {
    const said = (name) => el.getAttribute('aria-' + name);
    const states = [];
    const isTicked = inputType === 'checkbox' || inputType === 'radio' ? (el.indeterminate ? 'mixed' : String(el.checked))
      : /^(?:checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(role) ? said('checked') || 'false' : undefined;
    if (isTicked !== undefined) states.push(isTicked === 'true' ? 'checked' : isTicked === 'mixed' ? 'partly checked' : 'not checked');
    if (said('selected') === 'true') states.push('chosen');
    const isOpen = el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS' ? String(el.parentElement.open) : said('expanded');
    if (isOpen === 'true' || isOpen === 'false') states.push(isOpen === 'true' ? 'open' : 'closed');
    if (el.readOnly && !/^(?:checkbox|radio|range|color|file|button|submit|reset|image)$/.test(inputType)) states.push('read-only');
    return states.length > 0 ? states : undefined;
  }

  const oneLine = (text) => String(text || '').replace(/\\s+/g, ' ').trim();

  function contentOf(el, inputType, isRich) {
    if (el.selectedOptions) return Array.from(el.selectedOptions, (each) => oneLine(each.label)).join(', ');
    if (inputType === 'file' && el.files) return Array.from(el.files, (each) => each.name).join(', ');
    if (typeof el.value === 'string') return el.value;
    return isRich ? el.innerText.trim() : el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow') || undefined;
  }

  /** The beginning of it, and never half a character at the end. */
  const beginning = (text) => (text !== undefined && text.length > 160 ? text.slice(0, 160).replace(/[\\uD800-\\uDBFF]$/, '') + '…' : text);

  function choicesOf(el) {
    return Array.from(el.options || [])
      .filter((each) => !each.disabled && !each.hidden && !(each.parentElement && each.parentElement !== el && each.parentElement.disabled))
      .map((each) => oneLine(each.label || each.text).slice(0, 160))
      .filter(Boolean);
  }

  const folded = new Map();
  /** Whether something around the element is folded to nothing, like a menu that is not open. */
  function isFoldedAway(el, win) {
    const passed = [];
    let answer = false;
    const above = (each) => each.parentElement || (each.parentNode && each.parentNode.host) || null;
    for (let around = above(el); around; around = above(around)) {
      const known = folded.get(around);
      if (known !== undefined) {
        answer = known;
        break;
      }
      passed.push(around);
      const box = around.getBoundingClientRect();
      if ((box.width < 1 || box.height < 1) && win.getComputedStyle(around).overflow !== 'visible') {
        answer = true;
        break;
      }
    }
    for (const around of passed) folded.set(around, answer);
    return answer;
  }

  /** 'screen' for what the window shows now, 'hidden' for what no scrolling brings there, nothing for the rest of the page. */
  function placeOf(el, view) {
    if (view.hidden) return 'hidden';
    if (typeof el.checkVisibility !== 'function') return undefined;
    if (!el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) return 'hidden';
    const box = el.getBoundingClientRect();
    if (box.bottom + view.win.scrollY <= 0 || (view.leftToRight && box.right + view.win.scrollX <= 0) || isFoldedAway(el, view.win)) return 'hidden';
    const isInWindow = box.width > 0 && box.height > 0
      && box.bottom > view.top && box.top < view.bottom && box.right > view.left && box.left < view.right;
    return isInWindow ? 'screen' : undefined;
  }

  function viewOf(doc, win, part) {
    const root = doc.documentElement;
    return { ...part, win, leftToRight: !root || win.getComputedStyle(root).direction !== 'rtl' };
  }

  /** The part of a frame that shows, measured in the frame. */
  function viewInFrame(frame, view) {
    if (typeof frame.checkVisibility !== 'function') return view;
    const box = frame.getBoundingClientRect();
    return viewOf(frame.contentDocument, frame.contentWindow, {
      hidden: placeOf(frame, view) === 'hidden' || box.width < 1 || box.height < 1,
      left: Math.max(0, view.left - box.left),
      top: Math.max(0, view.top - box.top),
      right: Math.min(box.width, view.right - box.left),
      bottom: Math.min(box.height, view.bottom - box.top),
    });
  }

  /** What a shadow root shows. It is not in the text of the elements around it. */
  function textInShadow(root) {
    return Array.from(root.childNodes || [])
      .map((node) => (node.nodeType === 3 ? node.data : typeof node.checkVisibility === 'function' && node.checkVisibility() ? node.innerText : ''))
      .map((text) => (text || '').trim())
      .filter(Boolean)
      .join('\\n');
  }

  const sizeOf = ({ name, selector, value = '', choices = [] }) =>
    choices.reduce((sum, each) => sum + each.length + 3, name.length + selector.length + value.length + 200);

  function walk(root, hostSelectors, view, shadowTexts) {
    if (!root) return;
    const nodes = root.querySelectorAll('*');
    for (const el of nodes) {
      if (el.shadowRoot) {
        const shadowText = view.hidden ? '' : textInShadow(el.shadowRoot);
        if (shadowText) shadowTexts.push(shadowText);
        walk(el.shadowRoot, hostSelectors.concat([uniqueSelectorInRoot(el)]), view, shadowTexts);
      }
      if (el.tagName && /^i?frame$/i.test(el.tagName)) {
        try {
          const own = ownFrameDocument(el);
          // What has an address in a frame without one is read by itself, like the frames of other sites.
          const isTaken = own && (/^about:/.test(own.URL) ? ${withUnaddressed} : !/^about:/.test(el.ownerDocument && el.ownerDocument.URL));
          if (isTaken && !visited.has(own)) {
            visited.add(own);
            const inside = viewInFrame(el, view);
            const texts = [own.body && !inside.hidden ? own.body.innerText : ''];
            const place = frameTexts.push('') - 1;
            const before = controlCount;
            walk(own, hostSelectors.concat([uniqueSelectorInRoot(el)]), inside, texts);
            frameTexts[place] = texts.filter(Boolean).join('\\n\\n');
            if (own.readyState !== 'complete' && !frameTexts[place] && controlCount === before) waitingFrames.push(location.hostname);
          } else if (/^https?:/.test(el.src) && el.contentDocument && el.contentDocument.URL === 'about:blank') {
            // Until something has arrived for it, the frame holds an empty document of this page.
            waitingFrames.push(new URL(el.src).hostname);
          }
        } catch { /* cross-origin iframe skipped */ }
      }
      if (!isInteractive(el) || el.__gv_isAdded) continue;
      controlCount += 1;
      if (controlChars > MAX_CHARS) continue;
      const tag = el.tagName.toLowerCase();
      const rawType = (el.getAttribute('type') || '').toLowerCase();
      const trimmedType = rawType.trim();
      const idlType = typeof el.type === 'string' ? el.type.toLowerCase() : '';
      const inputType = tag === 'input' ? (trimmedType || 'text') : undefined;
      const isRich = isRichField(el);
      const role = (el.getAttribute('role') || (isRich ? 'textbox' : tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : tag)).toLowerCase();
      const form = el.form || (el.closest && el.closest('form')) || undefined;
      if (form && !forms.has(form)) forms.set(form, forms.size + 1);
      const inForm = Boolean(form || (el.getAttribute && el.getAttribute('form')));
      // HTML Living Standard: missing, whitespace-padded, or invalid <button type> defaults to 'submit';
      // only exact 'button' and 'reset' do not submit.
      const submits = (tag === 'button' && rawType !== 'button' && rawType !== 'reset' && inForm)
        || (tag === 'input' && (trimmedType === 'submit' || trimmedType === 'image' || idlType === 'submit' || idlType === 'image'));
      const control = {
        tag,
        role,
        name: nameOf(el, root, labelFor),
        selector: uniqueSelector(el, hostSelectors),
        inputType,
        autocomplete: (el.__gv_autocomplete ?? el.getAttribute('autocomplete')) || undefined,
        value: beginning(contentOf(el, inputType, isRich)),
        choices: tag === 'select' ? choicesOf(el) : undefined,
        takesSeveral: (tag === 'select' && el.multiple) || undefined,
        states: statesOf(el, inputType, role),
        disabled: isSwitchedOff(el) || el.getAttribute('aria-disabled') === 'true',
        submits,
        inForm,
        form: form && forms.get(form),
        place: placeOf(el, view),
        unseen: IS_FRAME && (tag === 'input' || tag === 'select') && !isSeen(el) ? true : undefined,
      };
      controlChars += sizeOf(control);
      results.push(control);
    }
  }

  visited.add(document);
  const pageTexts = [document.body ? document.body.innerText || '' : ''];
  walk(document, [], typeof getComputedStyle === 'function'
    ? viewOf(document, window, {
      hidden: window.top !== window && (innerWidth < 1 || innerHeight < 1),
      left: 0, top: 0, right: innerWidth, bottom: innerHeight,
    })
    : { hidden: false }, pageTexts);
  const texts = [pageTexts.filter(Boolean).join('\\n\\n'), ...frameTexts.filter(Boolean)];
  let room = MAX_CHARS;
  const fitting = texts.map((text) => {
    // Without the first half of an emoji at its end.
    const part = text.length > room ? text.slice(0, room).replace(/[\\uD800-\\uDBFF]$/, '') : text;
    room -= part.length;
    return part;
  }).filter((text, i) => i === 0 || text);
  // A long page is handed over in parts: the service stands still while it takes over a message, so none is long.
  const PART_CHARS = ${PART_CHARS};
  const rest = [];
  fitting.forEach((text, of) => {
    for (let at = PART_CHARS; at < text.length; at += PART_CHARS) rest.push({ of, text: text.slice(at, at + PART_CHARS) });
  });
  const batches = [];
  let batchChars = PART_CHARS;
  for (const control of results) {
    if (batchChars >= PART_CHARS) {
      batches.push([]);
      batchChars = 0;
    }
    batches[batches.length - 1].push(control);
    batchChars += sizeOf(control);
  }
  for (const controls of batches.slice(1)) rest.push({ controls });
  let id;
  if (rest.length > 0) {
    id = globalThis.__gv_reading = (globalThis.__gv_reading || 0) + 1;
    globalThis['__gv_rest_' + id] = rest.map((part) => JSON.stringify(part));
  }
  const [text, ...inFrames] = fitting.map((each) => each.slice(0, PART_CHARS));
  return JSON.stringify({
    title: document.title || '',
    href: location.href || '',
    text,
    frameTexts: inFrames,
    textLength: texts.reduce((sum, each) => sum + each.length, 0),
    controls: batches[0] || [],
    controlCount,
    waitingFrames,
    loading: document.readyState !== 'complete',
    arriving: document.readyState === 'loading',
    isPdf: document.contentType === 'application/pdf',
    rest: id === undefined ? undefined : { id, parts: rest.length },
  });
})()`;

/** Takes the next part of a long page out of it. */
export const nextPartScript = (id: number): string => `(() => {
  const rest = globalThis.__gv_rest_${id};
  const part = rest.shift();
  if (rest.length === 0) delete globalThis.__gv_rest_${id};
  return part;
})()`;

/** Lets go of the parts that nobody will fetch any more. */
export const dropPartsScript = (id: number): string => `delete globalThis.__gv_rest_${id}`;

/**
 * Build a ref-indexed `BrowserPageControlSnapshot` from raw DOM control records. Hides stored keys and
 * card data that GoodVibes itself filled into the page, and nothing else.
 */
export const buildControlSnapshot = (page: PageAsRead): BrowserPageControlSnapshot => doAtOnce(snapshotInSteps(page));

export interface PageAsRead {
  readonly pageId: string;
  readonly sessionId?: string | undefined;
  readonly url: string;
  readonly title: string;
  readonly textExcerpt: string;
  readonly rawControls: readonly RawDomControl[];
  /** The ref of each control. Without them the controls are counted. */
  readonly refs?: readonly string[] | undefined;
  readonly guard: CardFieldGuard;
  readonly secretContained?: boolean | undefined;
  readonly extraSensitiveSelectors?: ReadonlySet<string> | undefined;
  readonly missing?: MissingOfPage | undefined;
}

/** Stands for what a field holds while there is a secret on the page. */
export const HIDDEN_VALUE = '[REDACTED_SENSITIVE_INPUT]';

/** So many controls are worked through between two looks at the time. */
export const CONTROLS_A_STEP = 64;

/** The same, as work in small steps. */
export function* snapshotInSteps(params: PageAsRead): Steps<BrowserPageControlSnapshot> {
  const cardDataNow = (): CardDataHider => params.guard.hider(params.sessionId, params.pageId);
  let hider = cardDataNow();
  const scrub = (raw: string): string => hider.hide(raw);

  const shown = (raw: RawDomControl, idx: number): BrowserControlSnapshot => {
    const cardField = isCardFieldControl(raw);
    const filledSecret = Boolean(params.extraSensitiveSelectors?.has(raw.selector));
    const sensitive = isSensitiveControl(raw) || cardField || filledSecret;
    const redactValue = filledSecret || Boolean(params.secretContained);
    const safeName = scrub(raw.name || '');
    const scrubbedTagRaw = scrub(raw.tag);
    const safeTag = scrubbedTagRaw !== raw.tag ? scrubbedTagRaw : scrub(raw.tag.toLowerCase());
    const scrubbedRoleRaw = scrub(raw.role);
    const safeRole = scrubbedRoleRaw !== raw.role ? scrubbedRoleRaw : scrub(raw.role.toLowerCase());
    const safeSelector = scrub(raw.selector);
    const safeInputType = raw.inputType ? scrub(raw.inputType) : undefined;
    const safeAutocomplete = raw.autocomplete ? scrub(raw.autocomplete) : undefined;
    const safeVal = redactValue
      ? (raw.value ? HIDDEN_VALUE : (filledSecret || raw.value !== undefined ? '' : undefined))
      : (raw.value !== undefined ? scrub(raw.value) : undefined);
    return {
      ref: params.refs?.[idx] ?? `e${idx + 1}`,
      tag: safeTag,
      role: safeRole,
      name: safeName,
      selector: safeSelector,
      ...(safeInputType ? { inputType: safeInputType } : {}),
      ...(safeAutocomplete ? { autocomplete: safeAutocomplete } : {}),
      ...(safeVal !== undefined ? { value: safeVal } : {}),
      disabled: Boolean(raw.disabled),
      // No choice has a line break in it.
      ...(raw.choices ? { choices: raw.choices.length > 0 ? scrub(raw.choices.join('\n')).split('\n') : [] } : {}),
      ...(raw.takesSeveral ? { takesSeveral: true } : {}),
      ...(raw.states ? { states: raw.states } : {}),
      submits: Boolean(raw.submits),
      sensitive,
      cardField,
      inForm: Boolean(raw.inForm),
      ...(raw.form !== undefined ? { form: raw.form } : {}),
      ...(raw.frame !== undefined ? { frame: scrub(raw.frame) } : {}),
      ...(raw.unseen && cardField ? { place: 'hidden' } : raw.place !== undefined ? { place: raw.place } : {}),
    };
  };
  const controls: BrowserControlSnapshot[] = [];
  for (const raw of params.rawControls) {
    controls.push(shown(raw, controls.length));
    if (controls.length % CONTROLS_A_STEP !== 0) continue;
    yield;
    // A card can be stored in between.
    hider = cardDataNow();
  }
  const textExcerpt = yield* hider.hideInSteps(params.textExcerpt);

  return {
    pageId: params.pageId,
    url: scrub(params.url),
    title: firstChars(scrub(params.title || 'Untitled page'), 200),
    capturedAt: Date.now(),
    textExcerpt,
    controls,
    ...(params.missing ? { missing: params.missing } : {}),
  };
}
