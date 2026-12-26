import { unrefTimer } from '@goodvibes/contracts';
import { classifyCredentialScope } from '@goodvibes/policy';
import {
  isPublicSuffix,
  isRestrictedHost,
  registrableDomain,
} from '@goodvibes/sandbox';
import { stripInvisibleFormatChars } from './order-submission.ts';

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
    const visText = (el.innerText || el.textContent || '');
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
      if (!formSubmitEl && formEl.id) {
        const formRoot = (typeof formEl.getRootNode === 'function' ? formEl.getRootNode() : null)
          || ((formEl.ownerDocument && typeof formEl.ownerDocument.querySelectorAll === 'function') ? formEl.ownerDocument : null)
          || (typeof document !== 'undefined' ? document : null);
        const escapedId = cssEscapeString(formEl.id);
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

/** Network guard lifted from v3: blocks non-HTTP(S) schemes, embedded credentials, and loopback/private/metadata SSRF targets. */
export function assertSafeBrowserUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked unsafe browser URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refused URL with embedded credentials');
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Blocked restricted metadata/internal host: ${parsed.hostname}`);
  }
  return parsed;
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
  readonly backend: 'cdp' | 'fetch';
  readonly updatedAt: number;
}

// Reject ALL unresolved external URI schemes (op://, secret://, goodvibes://, vault://, aws-sm://, gcp-sm://, etc.)
// as well as env: and file: secret references, whether anchored or embedded after whitespace/delimiters.
export const UNRESOLVED_BROWSER_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-z][a-z0-9+.-]*:\/\/|(?:env|file):)/i;

export function buildPageNetworkGuardScript(params: { readonly blockWebSockets: boolean; readonly guardTag: string }): string {
  return `(() => {
  // Capture all JS intrinsics into immutable local closures BEFORE any page script executes
  // so monkey-patching global Reflect/Object/DOMException/Promise/WeakSet can never leak native hooks.
  const _SymbolFor = Symbol.for;
  const _defineProperty = Object.defineProperty;
  const _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const _getPrototypeOf = Object.getPrototypeOf;
  const _isExtensible = Object.isExtensible;
  const _reflectApply = Reflect.apply;
  const _WeakSet = WeakSet;
  const _weakSetHas = WeakSet.prototype.has;
  const _weakSetAdd = WeakSet.prototype.add;
  const _DOMException = typeof DOMException === 'function' ? DOMException : null;
  const _Error = Error;
  const _PromiseReject = Promise.reject.bind(Promise);
  const _winLengthDesc = (typeof Window === 'function' && Window.prototype ? _getOwnPropertyDescriptor(Window.prototype, 'length') : null)
    || _getOwnPropertyDescriptor(globalThis, 'length');
  const _origWindowLengthGet = _winLengthDesc && typeof _winLengthDesc.get === 'function' ? _winLengthDesc.get : null;
  const _origDocQsa = typeof Document === 'function' && Document.prototype && typeof Document.prototype.querySelectorAll === 'function'
    ? Document.prototype.querySelectorAll
    : null;
  const _origIframeCwGet = typeof HTMLIFrameElement === 'function' && HTMLIFrameElement.prototype
    ? (_getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow')?.get ?? null)
    : null;
  const _origFrameCwGet = typeof HTMLFrameElement === 'function' && HTMLFrameElement.prototype
    ? (_getOwnPropertyDescriptor(HTMLFrameElement.prototype, 'contentWindow')?.get ?? null)
    : null;
  const _origObjectCwGet = typeof HTMLObjectElement === 'function' && HTMLObjectElement.prototype
    ? (_getOwnPropertyDescriptor(HTMLObjectElement.prototype, 'contentWindow')?.get ?? null)
    : null;
  const GUARD_TAG = _SymbolFor(${JSON.stringify(params.guardTag)});
  const BLOCK_WS = ${JSON.stringify(params.blockWebSockets)};
  const sealedRealms = new _WeakSet();

  const makeSecurityError = (msg) => {
    if (_DOMException) return new _DOMException(msg, 'SecurityError');
    return new _Error(msg);
  };

  const makeBlockedCtor = (apiName) => {
    const Blocked = function BlockedNetworkApi() {
      throw makeSecurityError(apiName + ' connections are blocked by browser SSRF network guard');
    };
    if (apiName === 'WebSocket') {
      Blocked.CONNECTING = 0;
      Blocked.OPEN = 1;
      Blocked.CLOSING = 2;
      Blocked.CLOSED = 3;
    }
    _defineProperty(Blocked, GUARD_TAG, { value: true, writable: false, configurable: false });
    return Blocked;
  };

  const defineSealedProperty = (target, prop, value, onlyIfPresent) => {
    const existing = target[prop];
    if (existing && existing[GUARD_TAG] === true) return;
    if (onlyIfPresent && !(prop in target) && !_isExtensible(target)) return;
    _defineProperty(target, prop, {
      value,
      writable: false,
      configurable: false,
    });
    if (target[prop] !== value) {
      throw new _Error('Failed to seal ' + prop + ' under browser SSRF network guard');
    }
  };

  const isSameOriginAccessible = (win) => {
    try {
      void win.document;
      return true;
    } catch {
      return false;
    }
  };

  const getFrameHostWindow = (el) => {
    if (!el) return null;
    try {
      const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
      if (tag === 'iframe' && _origIframeCwGet) return _reflectApply(_origIframeCwGet, el, []);
      if (tag === 'frame' && _origFrameCwGet) return _reflectApply(_origFrameCwGet, el, []);
      if (tag === 'object' && _origObjectCwGet) return _reflectApply(_origObjectCwGet, el, []);
    } catch { /* cross-realm prototype mismatch; fall back below */ }
    try {
      return el.contentWindow || null;
    } catch {
      return null;
    }
  };

  const sealFrames = (realm, visited) => {
    if (!realm || (typeof realm !== 'object' && typeof realm !== 'function')) return;
    const seen = visited || new _WeakSet();
    if (_reflectApply(_weakSetHas, seen, [realm])) return;
    _reflectApply(_weakSetAdd, seen, [realm]);
    // H-2: Read frame count via captured native Window length getter (immune to window.length = 0),
    // probe indexed realm[i] slots directly beyond len, AND scan DOM iframe/frame/object hosts.
    let len = 0;
    if (_origWindowLengthGet) {
      try {
        const nativeLen = _reflectApply(_origWindowLengthGet, realm, []);
        if (typeof nativeLen === 'number' && nativeLen > 0) len = nativeLen;
      } catch { /* fall back to realm.length on synthetic realms */ }
    }
    if (len === 0) {
      try {
        len = typeof realm.length === 'number' && realm.length > 0 ? realm.length : 0;
      } catch {
        len = 0;
      }
    }
    const maxProbe = 4096;
    for (let i = 0; i < maxProbe; i += 1) {
      let childWin = null;
      try {
        childWin = realm[i];
      } catch {
        childWin = null;
      }
      if (!childWin) {
        if (i >= len) break;
        continue;
      }
      try {
        if (childWin !== realm && isSameOriginAccessible(childWin)) {
          sealRealm(childWin, seen);
        }
      } catch { /* cross-origin child frame skipped */ }
    }
    try {
      const doc = realm.document;
      if (doc) {
        let hostNodes = null;
        if (_origDocQsa) {
          try {
            hostNodes = _reflectApply(_origDocQsa, doc, ['iframe, frame, object']);
          } catch { /* cross-realm doc fallback below */ }
        }
        if (!hostNodes && typeof doc.querySelectorAll === 'function') {
          hostNodes = doc.querySelectorAll('iframe, frame, object');
        }
        if (hostNodes && typeof hostNodes.length === 'number') {
          for (let j = 0; j < hostNodes.length && j < maxProbe; j += 1) {
            try {
              const hostWin = getFrameHostWindow(hostNodes[j]);
              if (hostWin && hostWin !== realm && isSameOriginAccessible(hostWin)) {
                sealRealm(hostWin, seen);
              }
            } catch { /* cross-origin child frame skipped */ }
          }
        }
      }
    } catch { /* ignore cross-origin document */ }
  };

  const sealReceiverAndResultRealms = (receiver, res, realm) => {
    try {
      const ownerWin = (receiver && receiver.ownerDocument && receiver.ownerDocument.defaultView)
        || (receiver && receiver.defaultView)
        || (receiver && receiver.startContainer && receiver.startContainer.ownerDocument && receiver.startContainer.ownerDocument.defaultView)
        || null;
      if (ownerWin && ownerWin !== realm && isSameOriginAccessible(ownerWin)) {
        sealRealm(ownerWin);
      }
    } catch { /* ignore cross-origin receiver */ }
    try {
      const resWin = (res && res.defaultView)
        || (res && res.contentWindow)
        || (res && res.ownerDocument && res.ownerDocument.defaultView)
        || null;
      if (resWin && resWin !== realm && isSameOriginAccessible(resWin)) {
        sealRealm(resWin);
      }
    } catch { /* ignore cross-origin result */ }
    sealFrames(realm);
  };

  const sealFrameHostPrototype = (proto) => {
    if (!proto) return;
    const cwDesc = _getOwnPropertyDescriptor(proto, 'contentWindow');
    if (cwDesc && typeof cwDesc.get === 'function' && cwDesc.get[GUARD_TAG] !== true) {
      const origCwGet = cwDesc.get;
      const guardedCwGet = function contentWindow() {
        const win = _reflectApply(origCwGet, this, []);
        if (win && isSameOriginAccessible(win)) {
          sealRealm(win);
        }
        return win;
      };
      _defineProperty(guardedCwGet, GUARD_TAG, { value: true, writable: false, configurable: false });
      _defineProperty(proto, 'contentWindow', {
        get: guardedCwGet,
        configurable: false,
      });
    }
    const cdDesc = _getOwnPropertyDescriptor(proto, 'contentDocument');
    if (cdDesc && typeof cdDesc.get === 'function' && cdDesc.get[GUARD_TAG] !== true) {
      const origCdGet = cdDesc.get;
      const guardedCdGet = function contentDocument() {
        const doc = _reflectApply(origCdGet, this, []);
        const win = doc && doc.defaultView;
        if (win && isSameOriginAccessible(win)) {
          sealRealm(win);
        }
        return doc;
      };
      _defineProperty(guardedCdGet, GUARD_TAG, { value: true, writable: false, configurable: false });
      _defineProperty(proto, 'contentDocument', {
        get: guardedCdGet,
        configurable: false,
      });
    }
  };

  const wrapDomMutationMethod = (proto, prop, realm) => {
    if (!proto) return;
    const desc = _getOwnPropertyDescriptor(proto, prop);
    if (!desc || desc.configurable === false || typeof desc.value !== 'function' || desc.value[GUARD_TAG] === true) return;
    const origFn = desc.value;
    const wrapped = function guardedDomMutation() {
      const res = _reflectApply(origFn, this, arguments);
      sealReceiverAndResultRealms(this, res, realm);
      return res;
    };
    _defineProperty(wrapped, GUARD_TAG, { value: true, writable: false, configurable: false });
    _defineProperty(proto, prop, {
      value: wrapped,
      writable: false,
      configurable: false,
    });
  };

  const wrapDomHtmlSetter = (proto, prop, realm) => {
    if (!proto) return;
    const desc = _getOwnPropertyDescriptor(proto, prop);
    if (!desc || desc.configurable === false || typeof desc.set !== 'function' || desc.set[GUARD_TAG] === true) return;
    const origGet = desc.get;
    const origSet = desc.set;
    const guardedSet = function guardedHtmlSetter(val) {
      const res = _reflectApply(origSet, this, [val]);
      sealReceiverAndResultRealms(this, res, realm);
      return res;
    };
    _defineProperty(guardedSet, GUARD_TAG, { value: true, writable: false, configurable: false });
    _defineProperty(proto, prop, {
      get: origGet,
      set: guardedSet,
      configurable: false,
    });
  };

  const sealShadowRootPrototype = (srProto, realm) => {
    if (!srProto) return;
    wrapDomHtmlSetter(srProto, 'innerHTML', realm);
    wrapDomMutationMethod(srProto, 'setHTMLUnsafe', realm);
    wrapDomMutationMethod(srProto, 'setHTML', realm);
    wrapDomMutationMethod(srProto, 'append', realm);
    wrapDomMutationMethod(srProto, 'prepend', realm);
    wrapDomMutationMethod(srProto, 'replaceChildren', realm);
  };

  const sealRealm = (realm, visited) => {
    if (!realm || (typeof realm !== 'object' && typeof realm !== 'function')) return;
    const seen = visited || new _WeakSet();
    if (!_reflectApply(_weakSetHas, sealedRealms, [realm])) {
      if (BLOCK_WS) {
        defineSealedProperty(realm, 'WebSocket', makeBlockedCtor('WebSocket'), false);
        defineSealedProperty(realm, 'WebSocketStream', makeBlockedCtor('WebSocketStream'), false);
      }
      defineSealedProperty(realm, 'WebTransport', makeBlockedCtor('WebTransport'), true);
      const blockedRtc = makeBlockedCtor('RTCPeerConnection');
      defineSealedProperty(realm, 'RTCPeerConnection', blockedRtc, true);
      defineSealedProperty(realm, 'webkitRTCPeerConnection', blockedRtc, true);
      defineSealedProperty(realm, 'mozRTCPeerConnection', blockedRtc, true);

      // Block persistent Service Worker registrations from surviving browser.close()
      const blockedSwRegister = function register() {
        return _PromiseReject(makeSecurityError('ServiceWorker registration is blocked by browser SSRF network guard'));
      };
      _defineProperty(blockedSwRegister, GUARD_TAG, { value: true, writable: false, configurable: false });
      try {
        if (typeof realm.ServiceWorkerContainer === 'function' && realm.ServiceWorkerContainer.prototype) {
          const swProto = realm.ServiceWorkerContainer.prototype;
          const swDesc = _getOwnPropertyDescriptor(swProto, 'register');
          if (!swDesc || swDesc.configurable !== false) {
            defineSealedProperty(swProto, 'register', blockedSwRegister, false);
          }
        }
        if (realm.navigator && realm.navigator.serviceWorker && typeof realm.navigator.serviceWorker === 'object') {
          const swObj = realm.navigator.serviceWorker;
          const swOwnDesc = _getOwnPropertyDescriptor(swObj, 'register');
          if (!swOwnDesc || swOwnDesc.configurable !== false) {
            defineSealedProperty(swObj, 'register', blockedSwRegister, false);
          }
        }
      } catch { /* ignore non-configurable serviceWorker in synthetic realms */ }

      if (typeof realm.open === 'function' && realm.open[GUARD_TAG] !== true) {
        const origOpen = realm.open;
        const guardedOpen = function open() {
          const popup = _reflectApply(origOpen, this, arguments);
          if (popup && isSameOriginAccessible(popup)) {
            try {
              sealRealm(popup);
            } catch (err) {
              try { popup.close(); } catch {}
              throw err;
            }
          }
          return popup;
        };
        _defineProperty(guardedOpen, GUARD_TAG, { value: true, writable: false, configurable: false });
        _defineProperty(realm, 'open', {
          value: guardedOpen,
          writable: false,
          configurable: false,
        });
      }

      if (typeof realm.HTMLIFrameElement === 'function' && realm.HTMLIFrameElement.prototype) {
        sealFrameHostPrototype(realm.HTMLIFrameElement.prototype);
      }
      if (typeof realm.HTMLFrameElement === 'function' && realm.HTMLFrameElement.prototype) {
        sealFrameHostPrototype(realm.HTMLFrameElement.prototype);
      }
      if (typeof realm.HTMLObjectElement === 'function' && realm.HTMLObjectElement.prototype) {
        sealFrameHostPrototype(realm.HTMLObjectElement.prototype);
      }

      // Hook DOM insertion, creation, parsing, ShadowRoot, Range, and HTML mutation APIs so
      // synchronously created about:blank iframes/objects accessed via window[i] or window.frames[i]
      // are ALWAYS sealed before page JS can inspect them.
      if (typeof realm.Node === 'function' && realm.Node.prototype) {
        wrapDomMutationMethod(realm.Node.prototype, 'appendChild', realm);
        wrapDomMutationMethod(realm.Node.prototype, 'insertBefore', realm);
        wrapDomMutationMethod(realm.Node.prototype, 'replaceChild', realm);
      }
      if (typeof realm.Element === 'function' && realm.Element.prototype) {
        wrapDomMutationMethod(realm.Element.prototype, 'append', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'prepend', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'after', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'before', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'replaceWith', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'replaceChildren', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'insertAdjacentElement', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'insertAdjacentHTML', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'setHTMLUnsafe', realm);
        wrapDomMutationMethod(realm.Element.prototype, 'setHTML', realm);
        wrapDomHtmlSetter(realm.Element.prototype, 'innerHTML', realm);
        wrapDomHtmlSetter(realm.Element.prototype, 'outerHTML', realm);
        const attachShadowDesc = _getOwnPropertyDescriptor(realm.Element.prototype, 'attachShadow');
        if (
          attachShadowDesc
          && attachShadowDesc.configurable !== false
          && typeof attachShadowDesc.value === 'function'
          && attachShadowDesc.value[GUARD_TAG] !== true
        ) {
          const origAttachShadow = attachShadowDesc.value;
          const guardedAttachShadow = function attachShadow() {
            const sr = _reflectApply(origAttachShadow, this, arguments);
            if (sr) {
              try {
                const srProto = _getPrototypeOf(sr);
                if (srProto) sealShadowRootPrototype(srProto, realm);
              } catch { /* ignore */ }
            }
            sealReceiverAndResultRealms(this, sr, realm);
            return sr;
          };
          _defineProperty(guardedAttachShadow, GUARD_TAG, { value: true, writable: false, configurable: false });
          _defineProperty(realm.Element.prototype, 'attachShadow', {
            value: guardedAttachShadow,
            writable: false,
            configurable: false,
          });
        }
      }
      if (typeof realm.ShadowRoot === 'function' && realm.ShadowRoot.prototype) {
        sealShadowRootPrototype(realm.ShadowRoot.prototype, realm);
      }
      if (typeof realm.DocumentFragment === 'function' && realm.DocumentFragment.prototype) {
        wrapDomMutationMethod(realm.DocumentFragment.prototype, 'append', realm);
        wrapDomMutationMethod(realm.DocumentFragment.prototype, 'prepend', realm);
        wrapDomMutationMethod(realm.DocumentFragment.prototype, 'replaceChildren', realm);
      }
      if (typeof realm.Document === 'function' && realm.Document.prototype) {
        wrapDomMutationMethod(realm.Document.prototype, 'write', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'writeln', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'append', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'prepend', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'replaceChildren', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'createElement', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'createElementNS', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'adoptNode', realm);
        wrapDomMutationMethod(realm.Document.prototype, 'importNode', realm);
        wrapDomMutationMethod(realm.Document, 'parseHTMLUnsafe', realm);
      }
      if (typeof realm.Range === 'function' && realm.Range.prototype) {
        wrapDomMutationMethod(realm.Range.prototype, 'insertNode', realm);
        wrapDomMutationMethod(realm.Range.prototype, 'createContextualFragment', realm);
        wrapDomMutationMethod(realm.Range.prototype, 'surroundContents', realm);
      }
      if (typeof realm.DOMParser === 'function' && realm.DOMParser.prototype) {
        wrapDomMutationMethod(realm.DOMParser.prototype, 'parseFromString', realm);
      }
      if (typeof realm.CharacterData === 'function' && realm.CharacterData.prototype) {
        wrapDomMutationMethod(realm.CharacterData.prototype, 'after', realm);
        wrapDomMutationMethod(realm.CharacterData.prototype, 'before', realm);
        wrapDomMutationMethod(realm.CharacterData.prototype, 'replaceWith', realm);
      }
      if (typeof realm.DocumentType === 'function' && realm.DocumentType.prototype) {
        wrapDomMutationMethod(realm.DocumentType.prototype, 'after', realm);
        wrapDomMutationMethod(realm.DocumentType.prototype, 'before', realm);
        wrapDomMutationMethod(realm.DocumentType.prototype, 'replaceWith', realm);
      }
      try {
        const framesDesc = _getOwnPropertyDescriptor(realm, 'frames');
        if (framesDesc && framesDesc.configurable !== false && typeof framesDesc.get === 'function' && framesDesc.get[GUARD_TAG] !== true) {
          const origFramesGet = framesDesc.get;
          const guardedFramesGet = function frames() {
            sealFrames(realm);
            return _reflectApply(origFramesGet, this, []);
          };
          _defineProperty(guardedFramesGet, GUARD_TAG, { value: true, writable: false, configurable: false });
          _defineProperty(realm, 'frames', {
            get: guardedFramesGet,
            configurable: false,
          });
        }
      } catch { /* ignore non-configurable window.frames */ }
      try {
        const lengthDesc = _getOwnPropertyDescriptor(realm, 'length')
          || (realm.Window && realm.Window.prototype ? _getOwnPropertyDescriptor(realm.Window.prototype, 'length') : null);
        if (lengthDesc && lengthDesc.configurable !== false && typeof lengthDesc.get === 'function' && lengthDesc.get[GUARD_TAG] !== true) {
          const origLenGet = lengthDesc.get;
          const sealedLenGet = function length() {
            return _reflectApply(origLenGet, this, []);
          };
          _defineProperty(sealedLenGet, GUARD_TAG, { value: true, writable: false, configurable: false });
          _defineProperty(realm, 'length', {
            get: sealedLenGet,
            enumerable: lengthDesc.enumerable !== false,
            configurable: false,
          });
        }
      } catch { /* ignore non-configurable window.length */ }

      _reflectApply(_weakSetAdd, sealedRealms, [realm]);
    }

    sealFrames(realm, seen);
  };

  sealRealm(globalThis);
})()`;
}

/**
 * Strict secret-key policy for generic `browser.secretFill`:
 * Blocks all internal vault namespaces (payment cards, email/calendar accounts, MCP tokens,
 * relay E2EE identity, OTEL auth headers, daemon-needed credentials, external `op://` refs,
 * and provider/cloud/bot API keys).
 */
export function isAllowedBrowserSecretKey(rawKey: string): boolean {
  let stripped = rawKey.trim();
  const URI_PREFIXES = ['goodvibes://secrets/goodvibes/', 'goodvibes://secrets/', 'secret://'] as const;
  let changed = true;
  while (changed) {
    changed = false;
    const lower = stripped.toLowerCase();
    for (const prefix of URI_PREFIXES) {
      if (lower.startsWith(prefix)) {
        stripped = stripped.slice(prefix.length).trim();
        changed = true;
        break;
      }
    }
  }
  if (!stripped) return false;
  // Refuse external secret references (e.g. `op://Vault/Item/field`, `env:...`, `file:...`) or any remaining URI scheme
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(stripped) || stripped.includes('://') || /^(?:env|file):/i.test(stripped)) return false;
  const normalized = stripped.toLowerCase();
  if (
    classifyCredentialScope(stripped)?.scope === 'daemon-needed'
    || classifyCredentialScope(stripped.toUpperCase())?.scope === 'daemon-needed'
    || classifyCredentialScope(normalized)?.scope === 'daemon-needed'
  ) {
    return false;
  }
  const BLOCKED_PREFIXES = [
    'payments.',
    'email.',
    'calendar.',
    'channels.',
    'hooks.',
    'push.',
    'mcp.',
    'peer.',
    'peers.',
    'peer_link.',
    'gitlab.',
    'forgejo.',
    'whatsapp.',
    'slack.',
    'discord.',
    'telegram.',
    'linear.',
    'jira.',
    'github.',
    'homeassistant.',
    'home_assistant.',
    'ha.',
    'stripe.',
    'aws.',
    'azure.',
    'gcp.',
    'google.',
    'anthropic.',
    'openai.',
    'gemini.',
    'elevenlabs.',
    'deepgram.',
    'cloudflare.',
    'tailscale.',
    'otel.',
    'goodvibes.',
    'goodvibes_',
    'otel_',
    'home_assistant_',
    'homeassistant_',
    'ha_',
    'gh_',
    'hf_',
    'smtp_',
    'imap_',
    'caldav_',
    'gmail_',
    'ntfy_',
    'copilot_',
    'searxng_',
    'aws_',
    'azure_',
    'gcp_',
    'google_',
    'anthropic_',
    'openai_',
    'gemini_',
    'github_',
    'gitlab_',
    'forgejo_',
    'linear_',
    'jira_',
    'op_',
    'stripe_',
    'slack_',
    'discord_',
    'telegram_',
    'whatsapp_',
    'elevenlabs_',
    'deepgram_',
    'cloudflare_',
    'tailscale_',
  ];
  if (BLOCKED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  if (/(?:^|[^a-z0-9])(?:api[-_]?key|secret[-_]?key|access[-_]?key|session[-_]?token|bot[-_]?token|app[-_]?token|app[-_]?secret|client[-_]?secret|webhook[-_]?secret|verify[-_]?token|service[-_]?account[-_]?token|auth[-_]?header|signing[-_]?secret|private[-_]?key|relay[-_]?identity|oauth[-_]?token|refresh[-_]?token)(?:$|[^a-z0-9])/.test(normalized)) {
    return false;
  }
  return true;
}

/**
 * Evaluate a CDP `Fetch.requestPaused` URL against the browser SSRF/metadata network guard.
 * Allows `about:blank`, `data:`, and `blob:` browser-internal loads; blocks all other non-HTTP(S)
 * schemes (`file:`, `ftp:`, etc.) and validates every HTTP(S)/WS(S) URL against `resolveUrl`.
 */
export async function evaluateCdpInterceptedRequest(
  rawUrl: string,
  resolveUrl: (url: string) => Promise<URL>,
): Promise<{ readonly allowed: boolean; readonly reason?: string | undefined }> {
  const trimmed = rawUrl.trim();
  if (trimmed === 'about:blank' || trimmed.startsWith('data:')) {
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
    return { allowed: false, reason: err instanceof Error ? err.message : 'Blocked by browser network guard' };
  }
}

const DESTRUCTIVE_SUBMIT_RE = /\b(delete|remove\s+account|close\s+account|destroy|transfer|wire\s+funds|send\s+money|publish\s+publicly|revoke\s+all|reset\s+password|terminate\s+account|wipe)\b/i;

export function isDestructiveSubmitLabel(label: string): boolean {
  return DESTRUCTIVE_SUBMIT_RE.test(stripInvisibleFormatChars(label.normalize('NFKC')));
}

export async function runWithBatteryTimeout<T>(
  timeoutMs: number,
  timeoutMessage: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs);
  unrefTimer(timer);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

export interface BrowserRefActionInput {
  readonly ref: string;
  readonly action: 'click' | 'type' | 'select' | 'press' | 'scroll';
  readonly text?: string | undefined;
  readonly value?: string | undefined;
  readonly key?: string | undefined;
  readonly deltaY?: number | undefined;
  readonly confirmed?: boolean | undefined;
}

export interface BrowserFailureRemediationResult {
  readonly evaluatedBy: 'system-one' | 'heuristic';
  readonly remediation: 'wait_and_resnapshot' | 'scroll_into_view' | 'ask_owner' | 'abort';
  readonly reason: string;
}

function stripTagBlocksLinear(html: string, tag: 'script' | 'style'): string {
  const lower = html.toLowerCase();
  const openNeedle = `<${tag}`;
  const closeNeedle = `</${tag}>`;
  let out = '';
  let pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start === -1) {
      out += html.slice(pos);
      break;
    }
    out += html.slice(pos, start);
    const end = lower.indexOf(closeNeedle, start + openNeedle.length);
    if (end === -1) break;
    pos = end + closeNeedle.length;
  }
  return out;
}

/** Longer than this, what follows a "<" is text and not a tag. */
const LONGEST_TAG = 2_000;

/** Puts a space in place of each tag. Goes over the text once, whatever is in it. */
function stripTagsLinear(html: string): string {
  const parts: string[] = [];
  let kept = 0;
  let end = -1;
  for (let start = html.indexOf('<'); start !== -1; start = html.indexOf('<', start + 1)) {
    if (start < kept) continue;
    if (end < start) end = html.indexOf('>', start);
    if (end === -1) break;
    if (end - start - 1 > LONGEST_TAG) continue;
    parts.push(html.slice(kept, start), ' ');
    kept = end + 1;
  }
  parts.push(html.slice(kept));
  return parts.join('');
}

export function extractTitleAndText(html: string): { title: string; text: string } {
  const lower = html.toLowerCase();
  let title = 'Untitled page';
  const tOpen = lower.indexOf('<title');
  if (tOpen !== -1) {
    const tGt = lower.indexOf('>', tOpen);
    const tClose = tGt !== -1 ? lower.indexOf('</title>', tGt + 1) : -1;
    if (tGt !== -1 && tClose !== -1) {
      const rawTitle = html.slice(tGt + 1, tClose).replace(/\s+/g, ' ').trim();
      if (rawTitle) title = rawTitle;
    }
  }
  const noScripts = stripTagBlocksLinear(stripTagBlocksLinear(html, 'script'), 'style');
  return { title, text: stripTagsLinear(noScripts).replace(/\s+/g, ' ').trim() };
}

export const MAX_REDIRECTS = 5;
export const MAX_OPEN_PAGES = 50;

export interface BrowserTaintLedgerPort {
  recordRead(sessionId: string, surface: string, origin: string, text: string): unknown;
}

export function validateExpectedSite(raw: string): string {
  const rawSite = raw.trim().toLowerCase();
  const parts = rawSite.split('.');
  const tld = parts[parts.length - 1] ?? '';
  const validSite = Boolean(
    rawSite
    && rawSite.length <= 253
    && !/[\s/?#:@\\*]/.test(rawSite)
    && !rawSite.startsWith('.')
    && !rawSite.endsWith('.')
    && !rawSite.includes('..')
    && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(rawSite)
    && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(rawSite)
    && (/[a-z]/.test(tld) || tld.startsWith('xn--')),
  );
  if (!validSite) {
    throw new Error(
      `Refused browser.secretFill: invalid expectedSite "${raw}" — expected a canonical multi-label hostname.`,
    );
  }
  if (isPublicSuffix(rawSite) || registrableDomain(rawSite) === null) {
    throw new Error(
      `Refused browser.secretFill: invalid expectedSite "${raw}" — bare public suffixes and shared hosting domains are not allowed.`,
    );
  }
  return rawSite;
}
