import { redactLocalText } from '@goodvibes/redaction';
import type { CardFieldGuard } from './secret-fill.ts';

export interface BrowserControlSnapshot {
  readonly ref: string;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly selector: string;
  readonly inputType?: string | undefined;
  readonly autocomplete?: string | undefined;
  readonly value?: string | undefined;
  readonly disabled: boolean;
  readonly checked?: boolean | undefined;
  readonly submits: boolean;
  readonly sensitive: boolean;
  readonly cardField: boolean;
  readonly inForm: boolean;
  /** The site of the frame this control is in, when that frame comes from another origin than the page. */
  readonly frame?: string | undefined;
}

export interface BrowserPageControlSnapshot {
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly capturedAt: number;
  readonly textExcerpt: string;
  readonly controls: readonly BrowserControlSnapshot[];
}

export interface RawDomControl {
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly selector: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly value?: string;
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly submits?: boolean;
  readonly inForm?: boolean;
  readonly frame?: string;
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

export function isCardFieldControl(ctrl: RawDomControl): boolean {
  const tag = ctrl.tag.toLowerCase();
  if (tag !== 'input' && tag !== 'select') return false;
  if (ctrl.role.trim().toLowerCase() === 'searchbox') return false;
  const normalizedName = normalizeControlMeta(ctrl.name);
  const normalizedSelector = normalizeControlMeta(ctrl.selector);
  const strippedSelector = stripAncestorBodyTag(ctrl.selector);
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
  if (SENSITIVE_NAME.test(normalizeControlMeta(ctrl.name))) return true;
  if (SENSITIVE_NAME.test(normalizeControlMeta(ctrl.selector))) return true;
  return false;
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

const KEY_MODIFIERS: Readonly<Record<string, number>> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

/** What Chromium needs to press this key as a person would, e.g. `Enter`, `a` or `Control+Enter`. */
export function keyPressEvent(spelling: string): Record<string, string | number> {
  const isPlus = spelling.length > 1 && spelling.endsWith('+');
  const parts = isPlus ? spelling.slice(0, -1).split('+') : spelling.split('+');
  const last = isPlus || spelling === '+' ? '+' : parts.pop() ?? spelling;
  const modifiers = parts.reduce((sum, name) => sum | (KEY_MODIFIERS[name.trim().toLowerCase()] ?? 0), 0);
  const [key, code, keyCode] = NAMED_KEYS[last.toLowerCase()]
    ?? [last, /^[a-z]$/i.test(last) ? `Key${last.toUpperCase()}` : '', last.length === 1 ? last.toUpperCase().charCodeAt(0) : 0];
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  return {
    key,
    ...(code ? { code } : {}),
    ...(keyCode ? { windowsVirtualKeyCode: keyCode } : {}),
    modifiers,
    ...(text !== undefined && (modifiers & ~8) === 0 ? { text, unmodifiedText: text } : {}),
  };
}

/**
 * Determine whether an action on a snapshot control can trigger an outward form submission
 * (clicking a submit button or pressing a form-submitting key inside a form field / submit control).
 */
export function isFormSubmittingAction(
  ctrl: BrowserControlSnapshot,
  action: 'click' | 'type' | 'select' | 'press' | 'scroll',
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
 * Shadow- and same-origin-`<iframe>`-piercing selector resolver snippet evaluated inside CDP.
 * Splits on `>>>` boundaries and traverses either `el.shadowRoot` or a same-origin `<iframe>`'s
 * `contentDocument` at each hop; NEVER falls back to outer/light DOM when `>>>` is present.
 */
export const QUERY_SELECTOR_DEEP_HELPER = `function querySelectorDeep(root, selector) {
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
        let nextDoc = null;
        try {
          if (
            found.tagName
            && found.tagName.toLowerCase() === 'iframe'
            && found.contentDocument
            && found.contentWindow
            && typeof location !== 'undefined'
            && found.contentWindow.location.origin === location.origin
          ) {
            nextDoc = found.contentDocument;
          }
        } catch {
          nextDoc = null;
        }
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
  const frames = typeof doc.querySelectorAll === 'function' ? doc.querySelectorAll('iframe') : [];
  for (const f of frames) {
    try {
      if (f.contentDocument && f.contentWindow && typeof location !== 'undefined' && f.contentWindow.location.origin === location.origin) {
        el = findElInDoc(f.contentDocument, sel, depth + 1);
        if (el) return el;
      }
    } catch { /* cross-origin iframe refused */ }
  }
  return null;
}
function findEl(sel) {
  return findElInDoc(document, sel, 0);
}`;

/**
 * Self-contained DOM + open-shadow-DOM interactive control collector evaluated inside CDP.
 * Assigns deterministic unique CSS selectors (scoping nested open shadow roots with ` >>> `)
 * and detects form membership and submit controls.
 */
export const COLLECT_CONTROLS_CDP_SCRIPT = `(() => {
  const MAX_CONTROLS = 160;
  const results = [];
  const frameTexts = [];
  const visited = new Set();

  function cssEscapeIdent(val) {
    const s = String(val);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    if (s === '-') return '\\\\-';
    return s
      .replace(/([^a-zA-Z0-9_-])/g, '\\\\$1')
      .replace(/^(\\d)/, (_, d) => '\\\\3' + d + ' ')
      .replace(/^-(\\d)/, (_, d) => '-\\\\3' + d + ' ');
  }

  function hasCollisionInScope(sel, target, scope) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return false;
    try {
      const probe = scope.querySelectorAll('__gv_probe_nonexistent__');
      if (!probe || probe.length > 0) return false;
      const matches = scope.querySelectorAll(sel);
      if (!matches || matches.length === 0) return false;
      return matches.length > 1 || matches[0] !== target;
    } catch {
      return false;
    }
  }

  function uniqueSelectorInRoot(el) {
    const scope = (typeof el.getRootNode === 'function' ? el.getRootNode() : null) || el.ownerDocument || document;
    if (el.id) {
      const idSel = '#' + cssEscapeIdent(el.id);
      if (!hasCollisionInScope(idSel, el, scope)) return idSel;
    }
    const parts = [];
    let cur = el;
    const MAX_ASCENT_DEPTH = 128;
    while (cur && cur.nodeType === 1 && parts.length < MAX_ASCENT_DEPTH) {
      if (cur.id) {
        const anchored = ['#' + cssEscapeIdent(cur.id)].concat(parts).join(' > ');
        if (!hasCollisionInScope(anchored, el, scope)) {
          return anchored;
        }
      }
      let part = cur.tagName.toLowerCase();
      const parentEl = cur.parentElement;
      const siblingContainer = parentEl || (cur.parentNode && cur.parentNode.children ? cur.parentNode : null);
      if (siblingContainer) {
        const siblings = Array.from(siblingContainer.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
        }
      }
      parts.unshift(part);
      if (parts.length >= 8) {
        const candidate = parts.join(' > ');
        if (!hasCollisionInScope(candidate, el, scope)) {
          return candidate;
        }
      }
      cur = parentEl;
    }
    return parts.join(' > ');
  }

  function uniqueSelector(el, hostSelectors) {
    const localSel = uniqueSelectorInRoot(el);
    if (!hostSelectors || hostSelectors.length === 0) return localSel;
    return hostSelectors.concat([localSel]).join(' >>> ');
  }

  function resolveByIdInScope(id, root, ownerDoc) {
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

  function accessibleName(el, root) {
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
        const refEl = resolveByIdInScope(id, scope, ownerDoc);
        if (refEl) {
          const refTxt = (refEl.innerText || refEl.textContent || '').replace(/\\s+/g, ' ').trim();
          if (refTxt) refTexts.push(refTxt);
        }
      }
      if (refTexts.length > 0) pushPart(refTexts.join(' '));
    }

    if (el.id && scope && typeof scope.querySelector === 'function') {
      try {
        const lbl = scope.querySelector('label[for="' + cssEscapeIdent(el.id) + '"]');
        if (lbl && lbl.textContent) pushPart(lbl.textContent);
      } catch {}
    }
    const parentLabel = el.closest && el.closest('label');
    if (parentLabel && parentLabel.textContent) pushPart(parentLabel.textContent);

    const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (txt) pushPart(txt.slice(0, 120));

    const tag = (el.tagName || '').toLowerCase();
    const inputType = ((el.getAttribute && el.getAttribute('type')) || '').trim().toLowerCase();
    if (tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image')) {
      const val = el.getAttribute('value');
      if (val) pushPart(val.slice(0, 120));
    }

    const selfAlt = el.getAttribute('alt');
    if (selfAlt) pushPart(selfAlt);

    if (typeof el.querySelectorAll === 'function') {
      try {
        const imgs = el.querySelectorAll('img[alt], input[type="image"][alt]');
        for (const img of imgs) {
          const imgAlt = img.getAttribute && img.getAttribute('alt');
          if (imgAlt) pushPart(imgAlt);
        }
      } catch {}
    }

    if (parts.length === 0) {
      const ph = el.getAttribute('placeholder');
      if (ph) pushPart(ph);
      const title = el.getAttribute('title');
      if (title) pushPart(title);
      const nameAttr = el.getAttribute('name');
      if (nameAttr) pushPart(nameAttr);
    }

    return parts.join(' ').slice(0, 160);
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return true;
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') {
      const rawInputType = ((el.getAttribute && el.getAttribute('type')) || el.type || '').trim().toLowerCase();
      return tag !== 'input' || rawInputType !== 'hidden';
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    return ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'menuitem', 'tab', 'switch'].includes(role);
  }

  function walk(root, hostSelectors, frameDepth) {
    if (!root || results.length >= MAX_CONTROLS || frameDepth > 4) return;
    const nodes = root.querySelectorAll('*');
    for (const el of nodes) {
      if (results.length >= MAX_CONTROLS) break;
      if (visited.has(el)) continue;
      visited.add(el);
      if (el.shadowRoot) {
        walk(el.shadowRoot, hostSelectors.concat([uniqueSelectorInRoot(el)]), frameDepth);
      }
      if (el.tagName && el.tagName.toLowerCase() === 'iframe') {
        try {
          if (
            el.contentDocument
            && !visited.has(el.contentDocument)
            && el.contentWindow
            && el.contentWindow.location.origin === location.origin
          ) {
            visited.add(el.contentDocument);
            const frameText = el.contentDocument.body ? el.contentDocument.body.innerText : '';
            if (frameText) frameTexts.push(frameText.slice(0, 8192));
            walk(el.contentDocument, hostSelectors.concat([uniqueSelectorInRoot(el)]), frameDepth + 1);
          }
        } catch { /* cross-origin iframe skipped */ }
      }
      if (!isInteractive(el)) continue;
      const tag = el.tagName.toLowerCase();
      const rawType = (el.getAttribute('type') || '').toLowerCase();
      const trimmedType = rawType.trim();
      const idlType = typeof el.type === 'string' ? el.type.toLowerCase() : '';
      const inputType = tag === 'input' ? (trimmedType || 'text') : undefined;
      const role = (el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : tag)).toLowerCase();
      const inForm = Boolean(el.form || (el.closest && el.closest('form')) || (el.getAttribute && el.getAttribute('form')));
      // HTML Living Standard: missing, whitespace-padded, or invalid <button type> defaults to 'submit';
      // only exact 'button' and 'reset' do not submit.
      const submits = (tag === 'button' && rawType !== 'button' && rawType !== 'reset' && inForm)
        || (tag === 'input' && (trimmedType === 'submit' || trimmedType === 'image' || idlType === 'submit' || idlType === 'image'));
      results.push({
        tag,
        role,
        name: accessibleName(el, root).slice(0, 160),
        selector: uniqueSelector(el, hostSelectors),
        inputType,
        autocomplete: el.getAttribute('autocomplete') || undefined,
        value: typeof el.value === 'string' ? el.value.slice(0, 160) : undefined,
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        checked: typeof el.checked === 'boolean' ? el.checked : undefined,
        submits,
        inForm,
      });
    }
  }

  visited.add(document);
  walk(document, [], 0);
  return JSON.stringify({
    title: document.title || '',
    href: location.href || '',
    text: (document.body ? document.body.innerText : '').slice(0, 17408),
    frameTexts: frameTexts.slice(0, 12),
    controls: results,
  });
})()`;

/**
 * Build a scrubbed, ref-indexed `BrowserPageControlSnapshot` from raw DOM control records.
 * Applies both `redactLocalText` and `CardFieldGuard.redact`, and blanks values of sensitive controls.
 */
export function buildControlSnapshot(params: {
  readonly pageId: string;
  readonly sessionId?: string | undefined;
  readonly url: string;
  readonly title: string;
  readonly textExcerpt: string;
  readonly rawControls: readonly RawDomControl[];
  readonly guard: CardFieldGuard;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly secretContained?: boolean | undefined;
  readonly extraSensitiveSelectors?: ReadonlySet<string> | undefined;
}): BrowserPageControlSnapshot {
  const scrub = (raw: string): string =>
    params.guard.redact(redactLocalText(raw, params.extraSecrets), params.sessionId, params.pageId);

  const controls: BrowserControlSnapshot[] = params.rawControls.map((raw, idx) => {
    const cardField = isCardFieldControl(raw);
    const sensitive = isSensitiveControl(raw)
      || cardField
      || Boolean(params.extraSensitiveSelectors?.has(raw.selector));
    const redactValue = sensitive || Boolean(params.secretContained);
    const safeName = scrub(raw.name || '');
    const scrubbedTagRaw = scrub(raw.tag);
    const safeTag = scrubbedTagRaw !== raw.tag ? scrubbedTagRaw : scrub(raw.tag.toLowerCase());
    const scrubbedRoleRaw = scrub(raw.role);
    const safeRole = scrubbedRoleRaw !== raw.role ? scrubbedRoleRaw : scrub(raw.role.toLowerCase());
    const safeSelector = scrub(raw.selector);
    const safeInputType = raw.inputType ? scrub(raw.inputType) : undefined;
    const safeAutocomplete = raw.autocomplete ? scrub(raw.autocomplete) : undefined;
    const safeVal = redactValue
      ? (raw.value ? '[REDACTED_SENSITIVE_INPUT]' : (sensitive ? '' : (raw.value !== undefined ? '' : undefined)))
      : (raw.value !== undefined ? scrub(raw.value) : undefined);
    return {
      ref: `e${idx + 1}`,
      tag: safeTag,
      role: safeRole,
      name: safeName,
      selector: safeSelector,
      ...(safeInputType ? { inputType: safeInputType } : {}),
      ...(safeAutocomplete ? { autocomplete: safeAutocomplete } : {}),
      ...(safeVal !== undefined ? { value: safeVal } : {}),
      disabled: Boolean(raw.disabled),
      ...(raw.checked !== undefined ? { checked: raw.checked } : {}),
      submits: Boolean(raw.submits),
      sensitive,
      cardField,
      inForm: Boolean(raw.inForm),
      ...(raw.frame !== undefined ? { frame: scrub(raw.frame) } : {}),
    };
  });

  return {
    pageId: params.pageId,
    url: scrub(params.url),
    title: scrub(params.title || 'Untitled page').slice(0, 200),
    capturedAt: Date.now(),
    textExcerpt: scrub(params.textExcerpt).slice(0, 16_384),
    controls,
  };
}
