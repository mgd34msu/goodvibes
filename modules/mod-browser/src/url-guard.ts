import { assertSafePublicHttpUrl, BlockedAddressError } from '@goodvibes/sandbox';

export interface LiveNodeInspectInfo {
  readonly tag?: string | undefined;
  readonly inForm?: boolean | undefined;
  readonly submits?: boolean | undefined;
  readonly label?: string | undefined;
  readonly role?: string | undefined;
  readonly formSubmitLabel?: string | undefined;
}

export interface LiveElementInspectInfo extends LiveNodeInspectInfo {
  /** What the control is called now, where that stays the same while it is used. */
  readonly name?: string | undefined;
  /** The browser does nothing with it. */
  readonly isOff?: boolean | undefined;
  /** The page only says so of a control that it has made itself. */
  readonly isMarkedOff?: boolean | undefined;
  readonly targets?: readonly LiveNodeInspectInfo[] | undefined;
  readonly originError?: string | undefined;
}

export function parsePinnedHttpsOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

export const DESCRIBE_DOM_ACTIVATION_HELPER = `
  const cssEscapeString = (val) => {
    const s = String(val);
    let out = '';
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      if (code === 0) {
        out += '\\uFFFD';
      } else if (code <= 0x1f || code === 0x7f) {
        out += '\\\\' + code.toString(16) + ' ';
      } else if (code === 0x22 || code === 0x5c) {
        out += '\\\\' + s.charAt(i);
      } else {
        out += s.charAt(i);
      }
    }
    return out;
  };
  const cssEscapeAttr = (val) => {
    const s = String(val);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    let out = '';
    for (let i = 0; i < s.length; i += 1) {
      const code = s.charCodeAt(i);
      const ch = s.charAt(i);
      if (code === 0) {
        out += '\\uFFFD';
      } else if (code <= 0x1f || code === 0x7f) {
        out += '\\\\' + code.toString(16) + ' ';
      } else if (/^[a-zA-Z0-9_-]$/.test(ch)) {
        out += ch;
      } else {
        out += '\\\\' + ch;
      }
    }
    return out;
  };
  const resolveByIdInScope = (id, rootNode, ownerDoc) => {
    if (!id) return null;
    if (rootNode && typeof rootNode.getElementById === 'function') {
      const found = rootNode.getElementById(id);
      if (found) return found;
    }
    if (rootNode && typeof rootNode.querySelector === 'function') {
      try {
        const found = rootNode.querySelector('#' + cssEscapeAttr(id));
        if (found) return found;
      } catch {}
    }
    if (ownerDoc && typeof ownerDoc.getElementById === 'function') {
      return ownerDoc.getElementById(id);
    }
    return null;
  };
  const collectElementLabel = (el, rootNode, ownerDoc) => {
    if (!el) return '';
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
    const scope = (rootNode && (typeof rootNode.querySelector === 'function' || typeof rootNode.getElementById === 'function'))
      ? rootNode
      : ownerDoc;
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) pushPart(aria);
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy && labelledBy.trim()) {
      const refTexts = [];
      for (const id of labelledBy.trim().split(/\\s+/)) {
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
        const lbl = scope.querySelector('label[for="' + cssEscapeString(el.id) + '"]');
        if (lbl && lbl.textContent) pushPart(lbl.textContent);
      } catch {}
    }
    const parentLabel = el.closest && el.closest('label');
    if (parentLabel && parentLabel.textContent) pushPart(parentLabel.textContent);
    // What is written in a field for rich text is not what the field does.
    const isRichField = el.isContentEditable === true && !(el.parentElement && el.parentElement.isContentEditable);
    const visText = isRichField ? '' : (el.innerText || el.textContent || '');
    if (visText) pushPart(visText);
    const valAttr = el.getAttribute && el.getAttribute('value');
    if (valAttr) pushPart(valAttr);
    const selfAlt = el.getAttribute && el.getAttribute('alt');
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
      const titleAttr = el.getAttribute && el.getAttribute('title');
      if (titleAttr) pushPart(titleAttr);
      const nameAttr = el.getAttribute && el.getAttribute('name');
      if (nameAttr) pushPart(nameAttr);
    }
    return parts.join(' ').replace(/\\s+/g, ' ').trim();
  };
  const isSubmitCandidate = (el) => {
    const cTag = (el.tagName || '').toLowerCase();
    const cRawType = ((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
    const cTrimType = cRawType.trim();
    const cIdlType = typeof el.type === 'string' ? el.type.toLowerCase() : '';
    if (cTag === 'button') return cRawType !== 'button' && cRawType !== 'reset';
    if (cTag === 'input') return cTrimType === 'submit' || cTrimType === 'image' || cIdlType === 'submit' || cIdlType === 'image';
    return false;
  };
  const describeNode = (node) => {
    const tag = (node.tagName || '').toLowerCase();
    const rawType = ((node.getAttribute && node.getAttribute('type')) || '').toLowerCase();
    const trimmedType = rawType.trim();
    const idlType = typeof node.type === 'string' ? node.type.toLowerCase() : '';
    const role = ((node.getAttribute && node.getAttribute('role')) || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : '')).toLowerCase();
    const formAttr = (node.getAttribute && node.getAttribute('form')) || '';
    const rootNode = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
    const ownerDoc = (node.ownerDocument && typeof node.ownerDocument.getElementById === 'function')
      ? node.ownerDocument
      : (typeof document !== 'undefined' ? document : null);
    const formEl = node.form
      || (node.closest && node.closest('form'))
      || (formAttr ? resolveByIdInScope(formAttr, rootNode, ownerDoc) : null)
      || null;
    const inForm = Boolean(formEl || formAttr);
    // HTML Living Standard: missing, whitespace-padded, or invalid <button type> defaults to 'submit';
    // only exact 'button' and 'reset' do not submit.
    const submits = (tag === 'button' && rawType !== 'button' && rawType !== 'reset' && inForm)
      || (tag === 'input' && (trimmedType === 'submit' || trimmedType === 'image' || idlType === 'submit' || idlType === 'image'));
    const label = collectElementLabel(node, rootNode, ownerDoc);
    let formSubmitEl = null;
    if (formEl) {
      // L-1: Inspect querySelectorAll('button, input') FIRST in DOM tree order because
      // HTMLFormElement.elements omits <input type="image"> default submit buttons.
      if (typeof formEl.querySelectorAll === 'function') {
        try {
          const candidates = Array.from(formEl.querySelectorAll('button, input'));
          for (const candidate of candidates) {
            if (candidate.form && candidate.form !== formEl) continue;
            if (isSubmitCandidate(candidate)) {
              formSubmitEl = candidate;
              break;
            }
          }
        } catch {}
      }
      if (!formSubmitEl && formEl.elements && typeof formEl.elements.length === 'number') {
        const elems = Array.from(formEl.elements);
        for (const candidate of elems) {
          if (isSubmitCandidate(candidate)) {
            formSubmitEl = candidate;
            break;
          }
        }
      }
      if (!formSubmitEl && typeof formEl.querySelector === 'function') {
        try {
          formSubmitEl = formEl.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]');
        } catch {}
      }
      // A form gives its field with the name "id" in place of its own ID.
      const formId = typeof formEl.id === 'string' ? formEl.id : formEl.getAttribute && formEl.getAttribute('id');
      if (!formSubmitEl && formId) {
        const formRoot = (typeof formEl.getRootNode === 'function' ? formEl.getRootNode() : null)
          || ((formEl.ownerDocument && typeof formEl.ownerDocument.querySelectorAll === 'function') ? formEl.ownerDocument : null)
          || (typeof document !== 'undefined' ? document : null);
        const escapedId = cssEscapeString(formId);
        if (formRoot && typeof formRoot.querySelectorAll === 'function') {
          try {
            const extCandidates = Array.from(formRoot.querySelectorAll('button[form="' + escapedId + '"], input[form="' + escapedId + '"]'));
            for (const candidate of extCandidates) {
              if (isSubmitCandidate(candidate)) {
                formSubmitEl = candidate;
                break;
              }
            }
          } catch {}
        }
        if (!formSubmitEl && formRoot && typeof formRoot.querySelector === 'function') {
          try {
            formSubmitEl = formRoot.querySelector('input[type="image"][form="' + escapedId + '"], input[type="submit"][form="' + escapedId + '"], button[form="' + escapedId + '"]:not([type]), button[form="' + escapedId + '"][type="submit"]');
          } catch {}
        }
      }
    }
    const formSubmitRoot = formSubmitEl && typeof formSubmitEl.getRootNode === 'function' ? formSubmitEl.getRootNode() : rootNode;
    const formSubmitDoc = (formSubmitEl && formSubmitEl.ownerDocument) || ownerDoc;
    const formSubmitLabel = formSubmitEl ? collectElementLabel(formSubmitEl, formSubmitRoot, formSubmitDoc) : '';
    return { tag, inForm, submits, label, role, formSubmitLabel };
  };
  const isInteractiveActivationNode = (node) => {
    if (!node || (node.nodeType !== undefined && node.nodeType !== 1)) return false;
    const tag = (node.tagName || '').toLowerCase();
    if (tag === 'button' || tag === 'input') return true;
    if (tag === 'a' && node.hasAttribute && node.hasAttribute('href')) return true;
    const role = ((node.getAttribute && node.getAttribute('role')) || '').trim().toLowerCase();
    if (role === 'button' || role === 'link') return true;
    return false;
  };
  const resolveLabelControl = (labelEl, fallbackDoc) => {
    if (!labelEl) return null;
    if (labelEl.control) return labelEl.control;
    const forId = labelEl.htmlFor || (labelEl.getAttribute && labelEl.getAttribute('for')) || '';
    if (forId) {
      const lblRoot = typeof labelEl.getRootNode === 'function' ? labelEl.getRootNode() : null;
      const lblDoc = (labelEl.ownerDocument && typeof labelEl.ownerDocument.getElementById === 'function')
        ? labelEl.ownerDocument
        : fallbackDoc;
      return resolveByIdInScope(forId, lblRoot, lblDoc);
    }
    if (typeof labelEl.querySelector === 'function') {
      try {
        return labelEl.querySelector('button, input:not([type="hidden"]), select, textarea');
      } catch {}
    }
    return null;
  };
  const resolveActivationTargets = (el) => {
    const doc = (el.ownerDocument && typeof el.ownerDocument.getElementById === 'function') ? el.ownerDocument : document;
    const unique = [];
    const pushUnique = (c) => {
      if (c && c !== el && unique.indexOf(c) === -1) unique.push(c);
    };
    // Bounded composed-tree upward walk across multi-level ancestors, assignedSlot shadow slots,
    // and shadow-root hosts so nested wrappers or slotted light-DOM nodes cannot hide an enclosing
    // native <button type="submit">, interactive ancestor, or <label> control.
    const visited = [];
    let cur = el;
    for (let hop = 0; hop < 64 && cur; hop += 1) {
      if (visited.indexOf(cur) !== -1) break;
      visited.push(cur);
      if (cur !== el && isInteractiveActivationNode(cur)) {
        pushUnique(cur);
      }
      if ((cur.tagName || '').toLowerCase() === 'label') {
        pushUnique(resolveLabelControl(cur, doc));
      }
      const next = cur.assignedSlot
        || cur.parentElement
        || (cur.parentNode && cur.parentNode.host ? cur.parentNode.host : null)
        || (cur.parentNode && cur.parentNode.nodeType === 1 ? cur.parentNode : null);
      cur = next;
    }
    // Preserve compatibility with minimal mock DOM nodes that stub closest() without parentElement
    if (typeof el.closest === 'function') {
      try {
        const closestLabel = el.closest('label');
        if (closestLabel) pushUnique(resolveLabelControl(closestLabel, doc));
        const closestInteractive = el.closest('button, input, a[href], [role="button"], [role="link"]');
        if (closestInteractive) pushUnique(closestInteractive);
      } catch {}
    }
    return unique;
  };
`;

export type BrowserFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Blocks non-HTTP(S) schemes, embedded credentials, and loopback/private/metadata SSRF targets. */
export const assertSafeBrowserUrl = (rawUrl: string): URL => assertSafePublicHttpUrl(rawUrl);

/** The browser begins the address of its own notice so, which it shows in place of a page that it couldn't load. */
export const UNREACHED_PAGE = 'chrome-error:';

export class PageUnreachedError extends Error {
  /** `address` is what the page was to show. */
  constructor(address: string) {
    let refusal: string | undefined;
    try {
      assertSafeBrowserUrl(address);
    } catch (err) {
      if (err instanceof BlockedAddressError) refusal = err.message;
    }
    super(refusal === undefined
      ? `The page has gone to ${address}, which could not be reached, so there is nothing on it now. Open this address again later with browser_open, or another one.`
      : `The page has gone to ${address}, so there is nothing on it now. ${refusal}`);
    this.name = 'PageUnreachedError';
  }
}

export interface BrowserPageSession {
  readonly pageId: string;
  readonly sessionId?: string | undefined;
  readonly url: string;
  readonly title: string;
  /** The beginning of its text. */
  readonly textExcerpt: string;
  /** How many characters the whole text had when the page was opened. */
  readonly textLength?: number | undefined;
  /** Only its beginning had arrived when it was opened. */
  readonly wasArriving?: boolean | undefined;
  readonly backend: 'cdp' | 'fetch';
  readonly updatedAt: number;
}

/** What only says where a password is kept: `op://…`, `vault://…`, `env:…`, `file:…`. A password can have such signs further on. */
export const UNRESOLVED_BROWSER_SECRET_REF_RE = /^(?:(?:Bearer|Basic|Token)\s+)?(?:[a-z][a-z0-9+.-]*:\/\/|(?:env|file):)/i;

/**
 * Evaluate a CDP `Fetch.requestPaused` URL against the browser SSRF/metadata network guard.
 * Allows `about:blank`, `about:srcdoc`, `data:`, and `blob:` browser-internal loads; blocks all other non-HTTP(S)
 * schemes (`file:`, `ftp:`, etc.) and validates every HTTP(S)/WS(S) URL against `resolveUrl`.
 */
export async function evaluateCdpInterceptedRequest(
  rawUrl: string,
  resolveUrl: (url: string) => Promise<URL>,
): Promise<{
  readonly allowed: boolean;
  readonly reason?: string | undefined;
  /** It is an address that no page may use, and not one that merely can't be found. */
  readonly isRefused?: boolean | undefined;
}> {
  const trimmed = rawUrl.trim();
  if (trimmed === 'about:blank' || trimmed === 'about:srcdoc' || trimmed.startsWith('data:')) {
    return { allowed: true };
  }
  if (trimmed.startsWith('blob:')) {
    const inner = trimmed.slice('blob:'.length);
    if (inner && inner !== 'null' && !inner.startsWith('null/')) {
      try {
        const innerParsed = new URL(inner);
        if (innerParsed.protocol !== 'http:' && innerParsed.protocol !== 'https:') {
          return { allowed: false, reason: `Blocked blob: origin scheme: ${innerParsed.protocol}` };
        }
        await resolveUrl(`${innerParsed.origin}/`);
      } catch (err) {
        return { allowed: false, reason: err instanceof Error ? err.message : 'Blocked restricted blob: origin' };
      }
    }
    return { allowed: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: 'Malformed request URL' };
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'Blocked CDP request with embedded URL credentials' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return { allowed: false, reason: `Blocked CDP request scheme: ${parsed.protocol}` };
  }
  const httpEquivalent = parsed.protocol === 'ws:'
    ? `http://${parsed.host}${parsed.pathname}${parsed.search}`
    : parsed.protocol === 'wss:'
      ? `https://${parsed.host}${parsed.pathname}${parsed.search}`
      : trimmed;
  try {
    await resolveUrl(httpEquivalent);
    return { allowed: true };
  } catch (err) {
    return {
      allowed: false,
      isRefused: err instanceof BlockedAddressError,
      reason: err instanceof Error ? err.message : 'Blocked by browser network guard',
    };
  }
}

export const BROWSER_REF_ACTIONS = ['click', 'type', 'paste', 'select', 'press', 'scroll'] as const;
export type BrowserRefAction = (typeof BROWSER_REF_ACTIONS)[number];

export interface BrowserRefActionInput {
  readonly ref: string;
  readonly action: BrowserRefAction;
  readonly text?: string | undefined;
  readonly value?: string | undefined;
  readonly key?: string | undefined;
  readonly deltaY?: number | undefined;
}

export interface BrowserFailureRemediationResult {
  readonly evaluatedBy: 'system-one' | 'heuristic';
  readonly remediation: 'wait_and_resnapshot' | 'scroll_into_view' | 'ask_owner' | 'abort';
  readonly reason: string;
}

export const MAX_REDIRECTS = 5;

export interface BrowserTaintLedgerPort {
  recordRead(sessionId: string, surface: string, origin: string, text: string): unknown;
}
