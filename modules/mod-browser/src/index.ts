import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { classifyCredentialScope, type ExposureTracker } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isPublicSuffix,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStream,
  registrableDomain,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import {
  browserActionSafetyBattery,
  browserControlIdentityBattery,
  browserCredentialPageBattery,
  browserFailureRemediationBattery,
  pageContentBattery,
  pageSummaryBattery,
} from './batteries.ts';
import {
  ManagedChromiumManager,
  type ManagedChromiumOptions,
  type ManagedChromiumStatus,
} from './chromium-launcher.ts';
import {
  discoverLocalBrowserProfiles,
  readLocalBrowserHistory,
  type BrowserHistoryItem,
  type BrowserHistoryProfile,
} from './history-readers.ts';
import {
  isPaymentCheckoutAction,
  markPaymentCheckoutAction,
  ORDER_SUBMIT_REFUSAL_FIX,
  placesOrder,
  stripInvisibleFormatChars,
} from './order-submission.ts';
import {
  DefaultCardFieldGuard,
  executeSecretFillBatch,
  type CardFieldGuard,
  type SecretFillBatchResult,
  type SecretFillTarget,
} from './secret-fill.ts';
import {
  buildControlSnapshot,
  COLLECT_CONTROLS_CDP_SCRIPT,
  FIND_ELEMENT_DEEP_HELPER,
  isFormSubmittingAction,
  keyCanSubmit,
  type BrowserControlSnapshot,
  type BrowserPageControlSnapshot,
  type RawDomControl,
} from './snapshot.ts';

export * from './batteries.ts';
export * from './chromium-launcher.ts';
export * from './history-readers.ts';
export * from './order-submission.ts';
export * from './secret-fill.ts';
export * from './snapshot.ts';

interface LiveNodeInspectInfo {
  readonly tag?: string | undefined;
  readonly inForm?: boolean | undefined;
  readonly submits?: boolean | undefined;
  readonly label?: string | undefined;
  readonly role?: string | undefined;
  readonly formSubmitLabel?: string | undefined;
}

interface LiveElementInspectInfo extends LiveNodeInspectInfo {
  readonly targets?: readonly LiveNodeInspectInfo[] | undefined;
  readonly originError?: string | undefined;
}

function parsePinnedHttpsOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

const DESCRIBE_DOM_ACTIVATION_HELPER = `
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
  readonly textExcerpt: string;
  readonly backend: 'cdp' | 'fetch';
  readonly updatedAt: number;
}

// Reject ALL unresolved external URI schemes (op://, secret://, goodvibes://, vault://, aws-sm://, gcp-sm://, etc.)
// as well as env: and file: secret references, whether anchored or embedded after whitespace/delimiters.
const UNRESOLVED_BROWSER_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-z][a-z0-9+.-]*:\/\/|(?:env|file):)/i;

function buildPageNetworkGuardScript(params: { readonly blockWebSockets: boolean; readonly guardTag: string }): string {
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

function isDestructiveSubmitLabel(label: string): boolean {
  return DESTRUCTIVE_SUBMIT_RE.test(stripInvisibleFormatChars(label.normalize('NFKC')));
}

async function runWithBatteryTimeout<T>(
  timeoutMs: number,
  timeoutMessage: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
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

function extractTitleAndText(html: string): { title: string; text: string } {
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
  const stripped = noScripts.replace(/<[^>]{0,2000}>/g, ' ').replace(/\s+/g, ' ').trim();
  return { title, text: stripped };
}

/** Lightweight Chrome DevTools Protocol (CDP) JSON-RPC client over WebSocket with single-flight connect, flattened session routing, fail-closed disconnect, and leak-free close. */
export class CdpSessionClient {
  private nextId = 1;
  private ws: WebSocket | null = null;
  private connectingWs: WebSocket | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectReject: ((e: Error) => void) | null = null;
  private connectPromise: Promise<void> | null = null;
  private closed = false;
  private defaultSessionId?: string | undefined;
  private onUnexpectedClose?: (() => void) | undefined;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();

  constructor(
    private readonly wsUrl: string,
    options?: { readonly onUnexpectedClose?: (() => void) | undefined },
  ) {
    this.onUnexpectedClose = options?.onUnexpectedClose;
  }

  setDefaultSessionId(sessionId: string | undefined): void {
    this.defaultSessionId = sessionId;
  }

  getDefaultSessionId(): string | undefined {
    return this.defaultSessionId;
  }

  private failClosedOnDisconnect(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const onClose = this.onUnexpectedClose;
    this.onUnexpectedClose = undefined;
    const ws = this.ws;
    const connecting = this.connectingWs;
    const connectReject = this.connectReject;
    this.ws = null;
    this.connectingWs = null;
    this.connectPromise = null;
    this.connectReject = null;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.eventListeners.clear();
    const pendingEntries = [...this.pending.values()];
    this.pending.clear();
    const err = new Error(reason);
    for (const p of pendingEntries) p.reject(err);
    connectReject?.(err);
    try { ws?.close(); } catch { /* ignore */ }
    if (connecting && connecting !== ws) {
      try { connecting.close(); } catch { /* ignore */ }
    }
    try { onClose?.(); } catch { /* ignore */ }
  }

  isClosed(): boolean {
    return this.closed;
  }

  hasOpenSocket(): boolean {
    return !this.closed && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  onEvent(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    if (this.closed) return () => {};
    const set = this.eventListeners.get(method) ?? new Set();
    set.add(handler);
    this.eventListeners.set(method, set);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.eventListeners.delete(method);
    };
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('CDP session closed');
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleResolve = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const settleReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const clearConnectState = (ws: WebSocket): void => {
        if (this.connectTimer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        if (this.connectingWs === ws) this.connectingWs = null;
        if (this.connectReject === settleReject) this.connectReject = null;
        this.connectPromise = null;
      };

      const ws = new WebSocket(this.wsUrl);
      this.connectingWs = ws;
      this.connectReject = settleReject;
      const timer = setTimeout(() => {
        const err = new Error('CDP WebSocket connection timed out');
        this.failClosedOnDisconnect(err.message);
        clearConnectState(ws);
        settleReject(err);
        try { ws.close(); } catch { /* ignore */ }
      }, 8_000);
      this.connectTimer = timer;
      (timer as unknown as { unref?: () => void }).unref?.();

      ws.addEventListener('open', () => {
        clearConnectState(ws);
        if (this.closed) {
          try { ws.close(); } catch { /* ignore */ }
          settleReject(new Error('CDP session closed'));
          return;
        }
        this.ws = ws;
        settleResolve();
      });
      ws.addEventListener('error', () => {
        const err = new Error('CDP WebSocket connection failed');
        this.failClosedOnDisconnect(err.message);
        clearConnectState(ws);
        settleReject(err);
        try { ws.close(); } catch { /* ignore */ }
      });
      ws.addEventListener('message', (ev) => {
        if (this.closed) return;
        try {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            method?: string;
            sessionId?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { code?: number; message?: string };
          };
          if (typeof msg.id === 'number') {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) {
                const err = new Error(msg.error.message ?? 'CDP error') as Error & { cdpCode?: number };
                if (typeof msg.error.code === 'number') err.cdpCode = msg.error.code;
                p.reject(err);
              } else {
                p.resolve(msg.result);
              }
            }
          } else if (typeof msg.method === 'string') {
            const handlers = this.eventListeners.get(msg.method);
            if (handlers) {
              const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
              const sid = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
              for (const h of [...handlers]) {
                try { h(params, sid); } catch { /* ignore listener errors */ }
              }
            }
          }
        } catch { /* ignore malformed frames */ }
      });
      ws.addEventListener('close', () => {
        const err = new Error('CDP session closed');
        // H1: Never silently reconnect after a CDP WebSocket disconnect because Chromium
        // clears all session-scoped Fetch/Target/Network/script guards on disconnect.
        this.failClosedOnDisconnect(err.message);
        clearConnectState(ws);
        settleReject(err);
      });
    });
    return this.connectPromise;
  }

  async sendRoot(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.sendRaw(method, params, undefined);
  }

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const effectiveSessionId = sessionId !== undefined ? sessionId : this.defaultSessionId;
    return this.sendRaw(method, params, effectiveSessionId);
  }

  private async sendRaw(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('CDP session closed');
    await this.connect();
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP session closed');
    }
    const id = this.nextId++;
    const ws = this.ws;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call "${method}" timed out`));
      }, 15_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve((v && typeof v === 'object' ? v : {}) as Record<string, unknown>); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onUnexpectedClose = undefined;
    const ws = this.ws;
    const connecting = this.connectingWs;
    const connectReject = this.connectReject;
    this.ws = null;
    this.connectingWs = null;
    this.connectPromise = null;
    this.connectReject = null;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.eventListeners.clear();
    const pendingEntries = [...this.pending.values()];
    this.pending.clear();
    for (const p of pendingEntries) {
      p.reject(new Error('CDP session closed'));
    }
    connectReject?.(new Error('CDP session closed'));
    try { ws?.close(); } catch { /* ignore */ }
    if (connecting && connecting !== ws) {
      try { connecting.close(); } catch { /* ignore */ }
    }
  }
}

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_OPEN_PAGES = 50;

export interface BrowserTaintLedgerPort {
  recordRead(sessionId: string, surface: string, origin: string, text: string): unknown;
}

export class BrowserController {
  private static readonly MAX_EPOCH_TOMBSTONES = 2_048;
  private readonly controllerGuardTag = `__gv_net_guard_${randomUUID().replace(/-/g, '')}`;
  private readonly pages = new Map<string, BrowserPageSession>();
  private readonly cdpClients = new Map<string, CdpSessionClient>();
  private readonly cdpTargetIds = new Map<string, { readonly targetId?: string | undefined; readonly cdpBaseUrl: string; readonly childTargetIds?: Set<string> | undefined; readonly isBrowserSession?: boolean | undefined; readonly ownerToken: string }>();
  private readonly ownPrimaryTargetIds = new Set<string>();
  private readonly ownPrimaryTargetClaimCallbacks = new Set<(targetId: string) => void>();
  private readonly childTargetOwners = new Map<string, Set<string>>();
  private readonly cdpSupportsFrameTree = new WeakSet<CdpSessionClient>();
  private readonly pageCleanupCallbacks = new Map<string, () => Promise<void>>();
  private readonly pendingCloseCleanups = new Set<Promise<void>>();
  private readonly internalControlSelectors = new Map<string, Map<string, string>>();
  private readonly inFlightCdpOpens = new Set<CdpSessionClient>();
  private readonly rebindingBlockedHosts = new Set<string>();
  private clearGen = 0;
  private secretContainmentEpochSeq = 0;
  private readonly controlSnapshots = new Map<string, BrowserPageControlSnapshot>();
  private readonly secretFilledPages = new Set<string>();
  private readonly secretFilledSelectorsByPage = new Map<string, Set<string>>();
  private readonly secretContainmentEpochByPage = new Map<string, number>();
  private readonly secretFillChainsByPage = new Map<string, Promise<void>>();
  private readonly armedSessionsByPage = new Map<string, Set<string>>();
  private readonly guard: CardFieldGuard;
  private readonly chromiumManager: ManagedChromiumManager;
  private configuredCdpBaseUrl?: string | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  private readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  private readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  private readonly taintLedger?: BrowserTaintLedgerPort | undefined;
  private readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly allowPageWebSockets: boolean;

  constructor(
    private readonly exposure?: ExposureTracker,
    private readonly fetchImpl: BrowserFetchLike = fetch,
    options?: {
      readonly cdpBaseUrl?: string | undefined;
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
      readonly secretValuesProvider?: (() => readonly string[]) | undefined;
      readonly taintLedger?: BrowserTaintLedgerPort | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
      readonly cardFieldGuard?: CardFieldGuard | undefined;
      readonly chromiumManager?: ManagedChromiumManager | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly allowPageWebSockets?: boolean | undefined;
      readonly isNeverRun?: ((command: string) => boolean) | undefined;
    },
  ) {
    const rawCdp = options?.cdpBaseUrl ?? process.env['GOODVIBES_BROWSER_CDP_URL'];
    this.configuredCdpBaseUrl = rawCdp?.trim() ? assertSafeServiceBaseUrl(rawCdp, 'GOODVIBES_BROWSER_CDP_URL') : undefined;
    this.secretResolver = options?.secretResolver;
    this.secretResolverAsync = options?.secretResolverAsync;
    this.secretValuesProvider = options?.secretValuesProvider;
    this.taintLedger = options?.taintLedger;
    this.judgmentPort = options?.judgmentPort;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.allowPageWebSockets = Boolean(options?.allowPageWebSockets);
    this.guard = options?.cardFieldGuard ?? new DefaultCardFieldGuard();
    this.chromiumManager = options?.chromiumManager ?? new ManagedChromiumManager({
      fetchImpl: this.fetchImpl as typeof fetch,
      ...(this.secretValuesProvider ? { extraSecrets: this.secretValuesProvider } : {}),
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
      ...(options?.isNeverRun ? { isNeverRun: options.isNeverRun } : {}),
    });
  }

  /** Expose the shared CardFieldGuard object identity for structural verification by `mod-payments`. */
  cardFieldGuard(): CardFieldGuard {
    return this.guard;
  }

  /** Return the current URL for an open browser page (structural port for `mod-payments`). */
  getPageUrl(pageId: string): string | undefined {
    const page = this.pages.get(pageId);
    if (!page) return undefined;
    return this.scrubForPage(page.url, pageId, page.sessionId);
  }

  private async resolveLiveUrlWithUserinfoMarker(
    rawHref: string,
    pageId: string,
    sessionId?: string,
  ): Promise<{ readonly safe: URL; readonly cleanUrl: string; readonly markedUrl: string }> {
    let rawHasUserinfo = false;
    let urlForValidation = rawHref;
    try {
      const rawParsed = new URL(rawHref);
      rawHasUserinfo = Boolean(rawParsed.username || rawParsed.password);
      if (rawHasUserinfo) {
        rawParsed.username = '';
        rawParsed.password = '';
        urlForValidation = rawParsed.toString();
      }
    } catch {
      // Handled by resolveSafeUrl below
    }
    const safe = await this.resolveSafeUrl(urlForValidation);
    const cleanUrl = this.scrubForPage(safe.toString(), pageId, sessionId);
    let markedUrl = cleanUrl;
    if (rawHasUserinfo) {
      // Preserve a credential-free userinfo marker so secretFill / fillCard / checkout verification
      // fail closed on URLs carrying embedded userinfo without leaking real credentials.
      try {
        const marked = new URL(cleanUrl);
        marked.username = 'redacted';
        markedUrl = marked.toString();
      } catch {
        const marked = new URL(safe.toString());
        marked.username = 'redacted';
        markedUrl = marked.toString();
      }
    }
    return { safe, cleanUrl, markedUrl };
  }

  /**
   * Pair every browser exposure with a matching non-empty `taintLedger.recordRead()` entry
   * so `PolicyGate` step 2b per-field taint clearance never dead-ends on uncovered browser origins.
   */
  private recordBrowserExposure(sessionId: string, origin: string, text?: string): void {
    this.exposure?.record(sessionId, 'browser', origin);
    const nonEmptyText = text && text.trim().length > 0 ? text : origin;
    this.taintLedger?.recordRead(sessionId, 'browser', origin, nonEmptyText);
  }

  private sanitizeUrlForTaint(url: URL, sessionId?: string): string {
    const clean = new URL(url.toString());
    clean.username = '';
    clean.password = '';
    const redacted = redactLocalText(clean.toString(), this.secretValuesProvider?.());
    return this.guard.redact(redacted, sessionId);
  }

  private resolveInternalSelector(pageId: string, ctrl: BrowserControlSnapshot): string {
    return this.internalControlSelectors.get(pageId)?.get(ctrl.ref) ?? ctrl.selector;
  }

  private resolvePossiblyRedactedSelector(pageId: string, selector: string): string {
    if (!selector.includes('[REDACTED_CVV]') && !selector.includes('[REDACTED_CARD_FIELD]')) {
      return selector;
    }
    const snap = this.controlSnapshots.get(pageId);
    const rawMap = this.internalControlSelectors.get(pageId);
    if (!snap || !rawMap) return selector;
    const match = snap.controls.find((c) => c.selector === selector);
    if (!match) return selector;
    return rawMap.get(match.ref) ?? selector;
  }

  private static isCdpMethodNotFoundError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const cdpCode = (err as { cdpCode?: unknown }).cdpCode;
    if (cdpCode === -32601) return true;
    const msg = err instanceof Error ? err.message : String(err);
    return /wasn't found|method not found|not implemented|unknown method/i.test(msg);
  }

  /**
   * Query Chromium's authoritative browser/frame tree URL (`Page.getFrameTree`, with `Target.getTargetInfo` fallback
   * ONLY for endpoints that do not implement `Page.getFrameTree`).
   * Immune to main-world JavaScript tampering (`window.String`, `location`, `JSON.stringify`, etc.)
   * and fails CLOSED on transient `Page.getFrameTree` errors instead of downgrading to main-world evaluation.
   */
  private async getAuthoritativeFrameInfo(
    cdp: CdpSessionClient,
    cdpSessionId?: string,
  ): Promise<{
    readonly frameId?: string | undefined;
    readonly url?: string | undefined;
    readonly securityOrigin?: string | undefined;
    readonly hasFrameTree: boolean;
  }> {
    let frameTreeSupported = this.cdpSupportsFrameTree.has(cdp);
    try {
      const treeRes = await cdp.send('Page.getFrameTree', {}, cdpSessionId);
      const frameTree = treeRes['frameTree'] as { frame?: { id?: unknown; url?: unknown; securityOrigin?: unknown } } | undefined;
      const frame = frameTree?.frame;
      if (frame && typeof frame === 'object') {
        this.cdpSupportsFrameTree.add(cdp);
        const frameId = typeof frame.id === 'string' && frame.id ? frame.id : undefined;
        const url = typeof frame.url === 'string' ? frame.url : undefined;
        const securityOrigin = typeof frame.securityOrigin === 'string' && frame.securityOrigin ? frame.securityOrigin : undefined;
        return {
          ...(frameId ? { frameId } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(securityOrigin ? { securityOrigin } : {}),
          hasFrameTree: true,
        };
      }
      if (frameTreeSupported) {
        throw new Error('Failed to query authoritative frame tree: Page.getFrameTree returned no frame metadata.');
      }
    } catch (err) {
      if (frameTreeSupported || !BrowserController.isCdpMethodNotFoundError(err)) {
        throw new Error(
          `Failed to query authoritative frame tree (Page.getFrameTree): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    try {
      const targetRes = await cdp.send('Target.getTargetInfo', {}, cdpSessionId);
      const info = targetRes['targetInfo'] as { url?: unknown } | undefined;
      if (info && typeof info.url === 'string' && info.url) {
        return { url: info.url, hasFrameTree: false };
      }
    } catch { /* ignore when synthetic CDP mock does not implement Target.getTargetInfo */ }
    return { hasFrameTree: false };
  }

  /**
   * Execute trusted DOM inspection/probing/typing/clicking in a fresh Chromium isolated V8 world
   * (`Page.createIsolatedWorld` -> `Runtime.evaluate({ contextId })`) so page scripts in the main
   * world can NEVER spoof `String`, `JSON`, `URL`, `Element.prototype`, or `ownerDocument`.
   */
  private async evaluateInIsolatedWorld(
    cdp: CdpSessionClient,
    expression: string,
    options?: { readonly cdpSessionId?: string | undefined; readonly knownFrameId?: string | undefined },
  ): Promise<{
    readonly evalRes: Record<string, unknown>;
    readonly frameUrl?: string | undefined;
    readonly frameId?: string | undefined;
    readonly isolated: boolean;
  }> {
    const frameInfo = await this.getAuthoritativeFrameInfo(cdp, options?.cdpSessionId);
    const frameId = frameInfo.frameId ?? options?.knownFrameId;
    const requireIsolation = frameInfo.hasFrameTree || this.cdpSupportsFrameTree.has(cdp);
    let contextId: number | undefined;
    if (requireIsolation && !frameId) {
      throw new Error('Failed to create isolated V8 world for trusted DOM evaluation (missing frameId).');
    }
    if (frameId) {
      let worldRes: Record<string, unknown> | undefined;
      try {
        worldRes = await cdp.send(
          'Page.createIsolatedWorld',
          { frameId, worldName: '__gv_trusted_dom' },
          options?.cdpSessionId,
        );
      } catch (err) {
        if (requireIsolation || !BrowserController.isCdpMethodNotFoundError(err)) {
          throw new Error(
            `Failed to create isolated V8 world for trusted DOM evaluation: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const rawCtxId = worldRes?.['executionContextId'];
      if (typeof rawCtxId === 'number' && Number.isFinite(rawCtxId)) {
        contextId = rawCtxId;
      } else if (requireIsolation) {
        throw new Error('Failed to create isolated V8 world for trusted DOM evaluation (missing executionContextId).');
      }
    }
    const evalRes = await cdp.send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        ...(contextId !== undefined ? { contextId } : {}),
      },
      options?.cdpSessionId,
    );
    return {
      evalRes,
      ...(frameInfo.url !== undefined ? { frameUrl: frameInfo.url } : {}),
      ...(frameId ? { frameId } : {}),
      isolated: contextId !== undefined,
    };
  }

  /**
   * Query the LIVE page URL authoritatively from Chromium's frame tree (`Page.getFrameTree`, never
   * trusting main-world `window.location` when browser frame info is available), re-validate against
   * `assertSafeBrowserUrl`, update `this.pages`, and record exposure on origin change.
   */
  async getLivePageUrl(pageId: string): Promise<string | undefined> {
    const page = this.pages.get(pageId);
    if (!page) return undefined;
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) return this.scrubForPage(page.url, pageId, page.sessionId);

    const frameInfo = await this.getAuthoritativeFrameInfo(cdp);
    let rawHref = frameInfo.url ?? '';
    if (!frameInfo.hasFrameTree && !rawHref) {
      const res = await cdp.send('Runtime.evaluate', { expression: 'String(location.href || "")', returnByValue: true });
      rawHref = typeof (res['result'] as { value?: unknown } | undefined)?.value === 'string'
        ? String((res['result'] as { value?: unknown }).value)
        : '';
    }
    const midPage = this.pages.get(pageId);
    if (!midPage || this.cdpClients.get(pageId) !== cdp) return undefined;
    if (!rawHref) return this.scrubForPage(midPage.url, pageId, midPage.sessionId);
    const { safe, cleanUrl, markedUrl } = await this.resolveLiveUrlWithUserinfoMarker(rawHref, pageId, midPage.sessionId);
    const livePage = this.pages.get(pageId);
    if (!livePage || this.cdpClients.get(pageId) !== cdp) return undefined;
    if (cleanUrl !== livePage.url) {
      if (livePage.sessionId) {
        this.recordBrowserExposure(livePage.sessionId, safe.origin, cleanUrl);
      }
      this.pages.set(pageId, { ...livePage, url: cleanUrl, updatedAt: Date.now() });
    }
    return markedUrl;
  }

  private getOrInitSecretContainmentEpoch(pageId: string): number {
    const existing = this.secretContainmentEpochByPage.get(pageId);
    if (existing !== undefined) return existing;
    const next = ++this.secretContainmentEpochSeq;
    this.secretContainmentEpochByPage.set(pageId, next);
    return next;
  }

  private bumpSecretContainmentEpoch(pageId: string): number {
    const next = ++this.secretContainmentEpochSeq;
    this.secretContainmentEpochByPage.delete(pageId);
    this.secretContainmentEpochByPage.set(pageId, next);
    this.pruneClosedEpochTombstones();
    return next;
  }

  private pruneClosedEpochTombstones(): void {
    if (this.secretContainmentEpochByPage.size <= BrowserController.MAX_EPOCH_TOMBSTONES) return;
    for (const key of this.secretContainmentEpochByPage.keys()) {
      if (this.secretContainmentEpochByPage.size <= BrowserController.MAX_EPOCH_TOMBSTONES) break;
      if (!this.pages.has(key)) {
        this.secretContainmentEpochByPage.delete(key);
      }
    }
  }

  private assertPageLiveAndUncontained(
    pageId: string,
    cdp: CdpSessionClient,
    startEpoch: number,
    secretErrorMsg: string,
  ): BrowserPageSession {
    if (
      this.hasActiveSecretContainment(pageId)
      || this.secretContainmentEpochByPage.get(pageId) !== startEpoch
    ) {
      throw new Error(secretErrorMsg);
    }
    const currentPage = this.pages.get(pageId);
    if (!currentPage || this.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while operation was in flight.`);
    }
    return currentPage;
  }

  private async withSecretFillLock<T>(pageId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.secretFillChainsByPage.get(pageId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next);
    this.secretFillChainsByPage.set(pageId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.secretFillChainsByPage.get(pageId) === tail) {
        this.secretFillChainsByPage.delete(pageId);
      }
    }
  }

  private effectiveCdpBaseUrl(): string | undefined {
    const managedCdpBaseUrl = this.chromiumManager.getInternalCdpBaseUrl();
    if (managedCdpBaseUrl) return managedCdpBaseUrl;
    return this.configuredCdpBaseUrl;
  }

  isSecretContained(pageId: string): boolean {
    return this.hasActiveSecretContainment(pageId);
  }

  private hasActiveSecretContainment(pageId: string): boolean {
    if (this.secretFilledPages.has(pageId)) return true;
    const page = this.pages.get(pageId);
    if (page?.sessionId && this.guard.hasLiveMaterial(page.sessionId, pageId)) return true;
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) {
        if (this.guard.hasLiveMaterial(sid, pageId)) return true;
      }
    }
    return this.guard.hasLiveMaterial('', pageId);
  }

  private resolveSnapshotSessionId(pageId: string, pageSessionId?: string): string | undefined {
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids && armedSids.size > 0 && (!pageSessionId || !armedSids.has(pageSessionId) || armedSids.size > 1)) {
      // Returning undefined instructs CardFieldGuard.redact to scrub across all armed sessions
      return undefined;
    }
    return pageSessionId;
  }

  private scrubForPage(text: string, pageId: string, sessionId?: string): string {
    let out = redactLocalText(text, this.secretValuesProvider?.());
    out = this.guard.redact(out, sessionId, pageId);
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) {
        if (sid !== sessionId) out = this.guard.redact(out, sid, pageId);
      }
    }
    return out;
  }

  async launchManagedChromium(options?: ManagedChromiumOptions): Promise<ManagedChromiumStatus> {
    return this.chromiumManager.launch({
      ...options,
      judgmentPort: this.judgmentPort?.(),
      ...(this.secretValuesProvider && !options?.extraSecrets ? { extraSecrets: this.secretValuesProvider } : {}),
    });
  }

  getManagedChromiumStatus(): ManagedChromiumStatus {
    return this.chromiumManager.getStatus();
  }

  async shutdownManagedChromium(): Promise<void> {
    await this.chromiumManager.shutdown();
  }

  private async resolveSafeDestination(rawUrl: string): Promise<ResolvedDestination> {
    const parsed = assertSafeBrowserUrl(rawUrl);
    if (this.fetchImpl === fetch || this.dnsLookupFn !== undefined) {
      return resolveSafePublicDestination(parsed.toString(), this.dnsLookupFn);
    }
    return { url: parsed, addresses: [] };
  }

  private async resolveSafeUrl(rawUrl: string): Promise<URL> {
    const dest = await this.resolveSafeDestination(rawUrl);
    return dest.url;
  }

  private async cdpServiceFetch(
    rawBaseUrl: string,
    path: string,
    init: { readonly method: 'GET' | 'PUT'; readonly timeoutMs: number },
  ): Promise<{ readonly resp: Response; readonly resolvedBase: string }> {
    const dest = await resolveSafeServiceDestination(rawBaseUrl, 'GOODVIBES_BROWSER_CDP_URL', {
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
      ...(this.fetchImpl !== fetch && !this.dnsLookupFn ? { allowUnresolvedDns: true } : {}),
    });
    const resolvedBase = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
    const targetUrl = new URL(`${resolvedBase}${path}`);
    const signal = AbortSignal.timeout(init.timeoutMs);
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
        method: init.method,
        signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Unexpected redirect from CDP endpoint (HTTP ${resp.status})`);
      }
      return { resp, resolvedBase };
    }
    const resp = await this.fetchImpl(targetUrl.toString(), {
      method: init.method,
      redirect: 'error',
      signal,
    });
    return { resp, resolvedBase };
  }

  private registerChildTargetOwner(ownerToken: string, childTargetId: string): void {
    let owners = this.childTargetOwners.get(childTargetId);
    if (!owners) {
      owners = new Set<string>();
      this.childTargetOwners.set(childTargetId, owners);
    }
    owners.add(ownerToken);
  }

  private releaseSingleChildTargetOwner(ownerToken: string, childTargetId: string): boolean {
    const owners = this.childTargetOwners.get(childTargetId);
    if (!owners) return true;
    owners.delete(ownerToken);
    if (owners.size === 0) {
      this.childTargetOwners.delete(childTargetId);
      return true;
    }
    return false;
  }

  private releaseAllChildTargetOwners(
    ownerToken: string | undefined,
    childTargetIds: ReadonlySet<string> | undefined,
    excludePrimaryTargetId?: string,
  ): string[] {
    if (!childTargetIds || childTargetIds.size === 0) return [];
    const releasable: string[] = [];
    for (const cid of childTargetIds) {
      const isLastOwner = ownerToken ? this.releaseSingleChildTargetOwner(ownerToken, cid) : true;
      if (isLastOwner && cid !== excludePrimaryTargetId && !this.ownPrimaryTargetIds.has(cid)) {
        releasable.push(cid);
      }
    }
    return releasable;
  }

  private async tryOpenViaCdp(safeUrl: URL, sessionId?: string): Promise<BrowserPageSession | null> {
    const cdpBaseUrl = this.effectiveCdpBaseUrl();
    if (!cdpBaseUrl) return null;
    const openGen = this.clearGen;
    const ownerToken = randomUUID();
    let cdp: CdpSessionClient | null = null;
    let targetId: string | undefined;
    let primarySessionId: string | undefined;
    let primaryBrowserContextId: string | undefined;
    let isBrowserSession = false;
    let resolvedCdpBase: string | undefined;
    let assignedPageId: string | null = null;
    let fatalSecurityError: Error | null = null;
    let blockedRequestReason: string | null = null;
    let unregisterPrimaryClaimCb: (() => void) | null = null;
    const preExistingTargetIds = new Set<string>();
    const childTargetIds = new Set<string>();
    const childTargetsBySessionId = new Map<
      string,
      { readonly targetId?: string | undefined; readonly type?: string | undefined; readonly url?: string | undefined }
    >();
    const guardTag = this.controllerGuardTag;
    const networkGuardScript = buildPageNetworkGuardScript({
      blockWebSockets: !this.allowPageWebSockets,
      guardTag,
    });
    const closeRemoteTargetsBestEffort = (): void => {
      unregisterPrimaryClaimCb?.();
      unregisterPrimaryClaimCb = null;
      if (targetId) {
        this.ownPrimaryTargetIds.delete(targetId);
      }
      const ownedChildrenToClose = this.releaseAllChildTargetOwners(ownerToken, childTargetIds, targetId);
      childTargetIds.clear();
      if (!resolvedCdpBase) return;
      for (const childId of ownedChildrenToClose) {
        void this.cdpServiceFetch(resolvedCdpBase, `/json/close/${encodeURIComponent(childId)}`, {
          method: 'GET',
          timeoutMs: 2_000,
        }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
      }
      if (targetId) {
        void this.cdpServiceFetch(resolvedCdpBase, `/json/close/${encodeURIComponent(targetId)}`, {
          method: 'GET',
          timeoutMs: 2_000,
        }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
      }
    };
    const validateSameOriginCdpWsUrl = (rawWsUrl: string, expectedOrigin: URL): string => {
      const wsParsed = new URL(rawWsUrl);
      if (wsParsed.protocol !== 'ws:' && wsParsed.protocol !== 'wss:') {
        throw new Error(`Blocked non-WebSocket CDP debugger URL scheme: ${wsParsed.protocol}`);
      }
      if (wsParsed.username || wsParsed.password) {
        throw new Error('Blocked CDP debugger URL containing embedded credentials');
      }
      if (
        wsParsed.hostname.toLowerCase() !== expectedOrigin.hostname.toLowerCase()
        || (wsParsed.port || (wsParsed.protocol === 'wss:' ? '443' : '80')) !== (expectedOrigin.port || (expectedOrigin.protocol === 'https:' ? '443' : '80'))
      ) {
        throw new Error(`Blocked cross-origin CDP debugger WebSocket host: ${wsParsed.host}`);
      }
      return wsParsed.toString();
    };
    const createCdpClient = (wsUrl: string): CdpSessionClient =>
      new CdpSessionClient(wsUrl, {
        onUnexpectedClose: () => {
          // H1: If the DevTools WebSocket disconnects unexpectedly, Chromium drops all session-scoped
          // Fetch/Target/Network/script guards. Immediately close the page & terminate the remote tab.
          if (assignedPageId) {
            this.close(assignedPageId);
          } else {
            closeRemoteTargetsBestEffort();
          }
        },
      });
    try {
      // 1. Prefer a BROWSER-LEVEL CDP session (`/devtools/browser/...`) so `Browser.setDownloadBehavior`
      //    and browser-level `Target.setAutoAttach({ waitForDebuggerOnStart: true, flatten: true })`
      //    contain EVERY popup, `target="_blank"` tab (including `noopener`), OOPIF, and worker before any request fires.
      let browserWsUrl: string | undefined;
      const managedEndpoints = this.chromiumManager.getInternalEndpoints();
      const activePinningProxyPort = managedEndpoints?.cdpBaseUrl === cdpBaseUrl
        ? managedEndpoints.pinningProxyPort
        : undefined;
      if (managedEndpoints?.cdpBaseUrl === cdpBaseUrl && managedEndpoints.wsEndpoint) {
        resolvedCdpBase = cdpBaseUrl;
        const expectedOrigin = new URL(resolvedCdpBase);
        browserWsUrl = validateSameOriginCdpWsUrl(managedEndpoints.wsEndpoint, expectedOrigin);
      } else {
        try {
          const verFetch = await this.cdpServiceFetch(cdpBaseUrl, '/json/version', { method: 'GET', timeoutMs: 3_000 });
          resolvedCdpBase = verFetch.resolvedBase;
          const expectedOrigin = new URL(resolvedCdpBase);
          if (verFetch.resp.ok) {
            const verInfo = (await readBoundedJsonStrict(verFetch.resp, 64 * 1024, 'CDP /json/version')) as {
              webSocketDebuggerUrl?: string;
            };
            if (verInfo.webSocketDebuggerUrl) {
              browserWsUrl = validateSameOriginCdpWsUrl(verInfo.webSocketDebuggerUrl, expectedOrigin);
            }
          } else {
            await verFetch.resp.body?.cancel().catch(() => {});
          }
        } catch (err) {
          if (
            err instanceof Error
            && (
              err.message.includes('Blocked cross-origin CDP')
              || err.message.includes('Blocked non-WebSocket CDP')
              || err.message.includes('Blocked CDP debugger URL')
              || err.message.includes('Unexpected redirect from CDP')
            )
          ) {
            throw err;
          }
          // Fall through to page-level /json/new for page-only CDP mocks
        }
      }

      if (browserWsUrl) {
        const candidateBrowserCdp = createCdpClient(browserWsUrl);
        this.inFlightCdpOpens.add(candidateBrowserCdp);
        try {
          await candidateBrowserCdp.connect();
          // Snapshot pre-existing targets BEFORE creating ours so external browser user tabs are never touched,
          // while ANY newly spawned non-primary tab (including rel="noopener" popups) is contained fail-closed.
          const existingTargetsRes = await candidateBrowserCdp.sendRoot('Target.getTargets', {}).catch(() => null);
          const existingInfos = Array.isArray(existingTargetsRes?.['targetInfos'])
            ? (existingTargetsRes['targetInfos'] as Array<{ targetId?: unknown }>)
            : [];
          for (const info of existingInfos) {
            if (typeof info?.targetId === 'string' && info.targetId) {
              preExistingTargetIds.add(info.targetId);
            }
          }
          const created = await candidateBrowserCdp.sendRoot('Target.createTarget', { url: 'about:blank' });
          const createdTargetId = typeof created['targetId'] === 'string' && created['targetId']
            ? created['targetId']
            : undefined;
          if (createdTargetId) {
            targetId = createdTargetId;
            preExistingTargetIds.delete(createdTargetId);
            this.ownPrimaryTargetIds.add(createdTargetId);
            for (const cb of [...this.ownPrimaryTargetClaimCallbacks]) {
              try { cb(createdTargetId); } catch { /* ignore */ }
            }
            const targetInfoRes = await candidateBrowserCdp
              .sendRoot('Target.getTargetInfo', { targetId: createdTargetId })
              .catch(() => null);
            const primaryInfo = targetInfoRes?.['targetInfo'] as { browserContextId?: unknown } | undefined;
            if (typeof primaryInfo?.browserContextId === 'string' && primaryInfo.browserContextId) {
              primaryBrowserContextId = primaryInfo.browserContextId;
            }
            const attached = await candidateBrowserCdp.sendRoot('Target.attachToTarget', {
              targetId: createdTargetId,
              flatten: true,
            });
            const attachedSessionId = typeof attached['sessionId'] === 'string' && attached['sessionId']
              ? attached['sessionId']
              : undefined;
            if (attachedSessionId) {
              primarySessionId = attachedSessionId;
              candidateBrowserCdp.setDefaultSessionId(attachedSessionId);
              cdp = candidateBrowserCdp;
              isBrowserSession = true;
            } else {
              await candidateBrowserCdp.sendRoot('Target.closeTarget', { targetId: createdTargetId }).catch(() => {});
              this.ownPrimaryTargetIds.delete(createdTargetId);
              targetId = undefined;
              this.inFlightCdpOpens.delete(candidateBrowserCdp);
              candidateBrowserCdp.close();
            }
          } else {
            this.inFlightCdpOpens.delete(candidateBrowserCdp);
            candidateBrowserCdp.close();
          }
        } catch {
          if (targetId) {
            await candidateBrowserCdp.sendRoot('Target.closeTarget', { targetId }).catch(() => {});
            this.ownPrimaryTargetIds.delete(targetId);
            targetId = undefined;
          }
          this.inFlightCdpOpens.delete(candidateBrowserCdp);
          candidateBrowserCdp.close();
        }
      }

      // 2. Fallback to page-level `/json/new?about%3Ablank` only when the endpoint does not expose
      //    a usable `/devtools/browser/...` WebSocket (e.g. legacy page-only CDP mocks).
      if (!cdp) {
        const cdpOpen = await this.cdpServiceFetch(cdpBaseUrl, '/json/new?about%3Ablank', { method: 'PUT', timeoutMs: 5_000 });
        resolvedCdpBase = cdpOpen.resolvedBase;
        const expectedOrigin = new URL(resolvedCdpBase);
        const targetResp = cdpOpen.resp;
        if (!targetResp.ok) {
          await targetResp.body?.cancel().catch(() => {});
          return null;
        }
        const target = (await readBoundedJsonStrict(targetResp, 64 * 1024, 'CDP target')) as { id?: string; webSocketDebuggerUrl?: string };
        if (!target.webSocketDebuggerUrl) return null;
        targetId = target.id;
        if (targetId) this.ownPrimaryTargetIds.add(targetId);
        if (openGen !== this.clearGen) {
          throw new Error('Browser controller cleared while opening CDP page');
        }
        const pageWsUrl = validateSameOriginCdpWsUrl(target.webSocketDebuggerUrl, expectedOrigin);
        cdp = createCdpClient(pageWsUrl);
        this.inFlightCdpOpens.add(cdp);
      }

      if (openGen !== this.clearGen) {
        throw new Error('Browser controller cleared while opening CDP page');
      }
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      if (openGen !== this.clearGen) {
        throw new Error('Browser controller cleared while opening CDP page');
      }

      // Network-layer SSRF / cloud-metadata / DNS-rebinding / OOPIF / popup / WebSocket / WebTransport / WebRTC guard
      const activeCdp = cdp;
      const remotePeerByNetworkId = new Map<string, { readonly ip: string; readonly port?: number | undefined }>();
      const pausedResponseByNetworkId = new Map<string, { readonly requestId: string; readonly cdpSessionId?: string | undefined }>();
      const ownedFrameIds = new Set<string>();
      const ownedOrigins = new Set<string>([safeUrl.origin]);
      if (targetId) ownedFrameIds.add(targetId);
      const rememberOwnedFrameId = (fid: string | undefined): void => {
        if (!fid) return;
        if (ownedFrameIds.size >= 512) {
          const oldest = ownedFrameIds.values().next().value;
          if (oldest !== undefined && oldest !== targetId) ownedFrameIds.delete(oldest);
        }
        ownedFrameIds.add(fid);
      };
      const rememberOwnedOrigin = (rawOriginOrUrl: string | undefined): void => {
        if (!rawOriginOrUrl) return;
        try {
          const origin = new URL(rawOriginOrUrl).origin;
          if (!origin || origin === 'null') return;
          if (ownedOrigins.size >= 128) {
            const oldest = ownedOrigins.values().next().value;
            if (oldest !== undefined) ownedOrigins.delete(oldest);
          }
          ownedOrigins.add(origin);
        } catch { /* ignore */ }
      };
      const isOwnedUrlOrigin = (rawChildUrl: string | undefined): boolean => {
        if (!rawChildUrl) return false;
        try {
          const origin = new URL(rawChildUrl).origin;
          return Boolean(origin && origin !== 'null' && ownedOrigins.has(origin));
        } catch {
          return false;
        }
      };
      const collectFrameTreeIds = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        const tree = node as { frame?: { id?: unknown; url?: unknown }; childFrames?: unknown[] };
        if (tree.frame && typeof tree.frame.id === 'string' && tree.frame.id) {
          rememberOwnedFrameId(tree.frame.id);
        }
        if (tree.frame && typeof tree.frame.url === 'string' && tree.frame.url) {
          rememberOwnedOrigin(tree.frame.url);
        }
        if (Array.isArray(tree.childFrames)) {
          for (const child of tree.childFrames) collectFrameTreeIds(child);
        }
      };
      const initFrameTree = await activeCdp.send('Page.getFrameTree', {}, primarySessionId).catch(() => null);
      if (initFrameTree && typeof initFrameTree === 'object') {
        const ft = initFrameTree['frameTree'] as { frame?: unknown } | undefined;
        if (ft && typeof ft === 'object' && ft.frame && typeof ft.frame === 'object') {
          this.cdpSupportsFrameTree.add(activeCdp);
        }
        collectFrameTreeIds(initFrameTree['frameTree']);
      }
      activeCdp.onEvent('Page.frameAttached', (params, cdpSessionId) => {
        const isOwnedSession = (!isBrowserSession && !cdpSessionId)
          || cdpSessionId === primarySessionId
          || Boolean(cdpSessionId && childTargetsBySessionId.has(cdpSessionId));
        if (!isOwnedSession) return;
        const fid = typeof params['frameId'] === 'string' ? params['frameId'] : undefined;
        rememberOwnedFrameId(fid);
      });
      activeCdp.onEvent('Page.frameNavigated', (params, cdpSessionId) => {
        const isOwnedSession = (!isBrowserSession && !cdpSessionId)
          || cdpSessionId === primarySessionId
          || Boolean(cdpSessionId && childTargetsBySessionId.has(cdpSessionId));
        if (!isOwnedSession) return;
        const frame = params['frame'] as { id?: unknown; url?: unknown } | undefined;
        if (frame && typeof frame.id === 'string') rememberOwnedFrameId(frame.id);
        if (frame && typeof frame.url === 'string') rememberOwnedOrigin(frame.url);
      });
      activeCdp.onEvent('Page.frameDetached', (params, cdpSessionId) => {
        const isOwnedSession = (!isBrowserSession && !cdpSessionId)
          || cdpSessionId === primarySessionId
          || Boolean(cdpSessionId && childTargetsBySessionId.has(cdpSessionId));
        if (!isOwnedSession) return;
        const fid = typeof params['frameId'] === 'string' ? params['frameId'] : undefined;
        if (fid && fid !== targetId) ownedFrameIds.delete(fid);
      });

      let serviceWorkerDomainEnabled = false;
      const serviceWorkerVersionIds = new Set<string>();
      const serviceWorkerScopeUrls = new Set<string>();

      const rememberRemotePeer = (key: string, peer: { readonly ip: string; readonly port?: number | undefined }): void => {
        if (remotePeerByNetworkId.size >= 512) {
          const oldest = remotePeerByNetworkId.keys().next().value;
          if (oldest !== undefined) remotePeerByNetworkId.delete(oldest);
        }
        remotePeerByNetworkId.set(key, peer);
      };
      const rememberPausedResponse = (key: string, entry: { readonly requestId: string; readonly cdpSessionId?: string | undefined }): void => {
        if (pausedResponseByNetworkId.size >= 512) {
          const oldest = pausedResponseByNetworkId.keys().next().value;
          if (oldest !== undefined) pausedResponseByNetworkId.delete(oldest);
        }
        pausedResponseByNetworkId.set(key, entry);
      };
      const normalizeRemoteIp = (rawIp: string): string => {
        const trimmed = rawIp.trim();
        return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
      };
      const isManagedPinningProxyPeer = (rawRemoteIp: string, rawRemotePort?: unknown): boolean => {
        if (activePinningProxyPort === undefined) return false;
        if (normalizeRemoteIp(rawRemoteIp) !== '127.0.0.1') return false;
        return typeof rawRemotePort === 'number' && Number.isInteger(rawRemotePort) && rawRemotePort === activePinningProxyPort;
      };
      const recordRebindingHostIfRestricted = (
        rawUrl: string,
        rawRemoteIp: string,
        rawRemotePort?: unknown,
      ): boolean => {
        const remoteIp = normalizeRemoteIp(rawRemoteIp);
        if (!remoteIp) return false;
        // Exempt ONLY our own managed Chromium loopback IP-pinning proxy (which already enforced
        // resolveSafePublicDestination on the real upstream destination IP), while preserving full
        // DNS-rebinding enforcement for direct connections and any other loopback IP or port.
        if (isManagedPinningProxyPeer(remoteIp, rawRemotePort)) return false;
        if (!isRestrictedHost(remoteIp)) return false;
        try {
          const host = new URL(rawUrl).hostname.toLowerCase();
          if (host) this.rebindingBlockedHosts.add(host);
        } catch { /* ignore */ }
        return true;
      };
      const validateCdpUrl = async (rawUrl: string): Promise<{ readonly allowed: boolean; readonly reason?: string | undefined }> => {
        try {
          const host = new URL(rawUrl).hostname.toLowerCase();
          if (host && this.rebindingBlockedHosts.has(host)) {
            return { allowed: false, reason: `Blocked DNS-rebinding host: ${host}` };
          }
        } catch { /* handled by evaluateCdpInterceptedRequest */ }
        return evaluateCdpInterceptedRequest(rawUrl, (u) => this.resolveSafeUrl(u));
      };

      const ensureServiceWorkerDomain = async (): Promise<void> => {
        if (serviceWorkerDomainEnabled || activeCdp.isClosed()) return;
        serviceWorkerDomainEnabled = true;
        await activeCdp.send('ServiceWorker.enable', {}).catch(() => {
          serviceWorkerDomainEnabled = false;
        });
      };

      activeCdp.onEvent('ServiceWorker.workerRegistrationUpdated', (params) => {
        const regs = Array.isArray(params['registrations']) ? params['registrations'] : [];
        for (const reg of regs) {
          if (!reg || typeof reg !== 'object') continue;
          const r = reg as { scopeURL?: unknown; isDeleted?: unknown };
          if (typeof r.scopeURL === 'string' && r.scopeURL) {
            if (r.isDeleted === true) serviceWorkerScopeUrls.delete(r.scopeURL);
            else if (serviceWorkerScopeUrls.size < 256) serviceWorkerScopeUrls.add(r.scopeURL);
          }
        }
      });
      activeCdp.onEvent('ServiceWorker.workerVersionUpdated', (params) => {
        const versions = Array.isArray(params['versions']) ? params['versions'] : [];
        for (const ver of versions) {
          if (!ver || typeof ver !== 'object') continue;
          const v = ver as { versionId?: unknown; runningStatus?: unknown };
          if (typeof v.versionId === 'string' && v.versionId) {
            if (v.runningStatus === 'stopped') serviceWorkerVersionIds.delete(v.versionId);
            else if (serviceWorkerVersionIds.size < 256) serviceWorkerVersionIds.add(v.versionId);
          }
        }
      });

      const stopAndUnregisterServiceWorkers = async (childUrl?: string): Promise<void> => {
        if (activeCdp.isClosed()) return;
        await ensureServiceWorkerDomain();
        const scopes = new Set<string>(serviceWorkerScopeUrls);
        const origins = new Set<string>();
        for (const s of serviceWorkerScopeUrls) {
          try {
            origins.add(new URL(s).origin);
          } catch { /* ignore */ }
        }
        if (childUrl) {
          try {
            const u = new URL(childUrl);
            scopes.add(new URL('./', u).toString());
            scopes.add(`${u.origin}/`);
            origins.add(u.origin);
          } catch { /* ignore */ }
        }
        origins.add(safeUrl.origin);
        for (const versionId of [...serviceWorkerVersionIds]) {
          await activeCdp.send('ServiceWorker.stopWorker', { versionId }).catch(() => {});
        }
        await activeCdp.send('ServiceWorker.stopAllWorkers', {}).catch(() => {});
        for (const scopeURL of scopes) {
          await activeCdp.send('ServiceWorker.unregister', { scopeURL }).catch(() => {});
        }
        for (const origin of origins) {
          await activeCdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'service_workers' }).catch(() => {});
        }
      };

      const WORKER_TEARDOWN_EXPR = `(() => {
        try {
          if (typeof self !== "undefined" && self.registration && typeof self.registration.unregister === "function") {
            void self.registration.unregister();
          }
        } catch {}
        try {
          if (typeof self !== "undefined" && typeof self.close === "function") {
            self.close();
          }
        } catch {}
      })()`;

      const terminateChildTarget = async (
        childSessionId: string | undefined,
        childTargetId: string | undefined,
        childType: string | undefined,
        childUrl?: string,
      ): Promise<void> => {
        if (activeCdp.isClosed()) return;
        const isDocTarget = !childType || childType === 'page' || childType === 'iframe';
        if (childTargetId) {
          await activeCdp.sendRoot('Target.closeTarget', { targetId: childTargetId }).catch(() => {});
        }
        if (childSessionId) {
          if (isDocTarget) {
            await activeCdp.send('Page.stopLoading', {}, childSessionId).catch(() => {});
            await activeCdp.send('Page.navigate', { url: 'about:blank' }, childSessionId).catch(() => {});
          } else {
            await activeCdp.send(
              'Runtime.evaluate',
              {
                expression: WORKER_TEARDOWN_EXPR,
                awaitPromise: false,
                returnByValue: true,
              },
              childSessionId,
            ).catch(() => {});
            if (childType === 'service_worker') {
              await stopAndUnregisterServiceWorkers(childUrl);
            }
          }
        } else if (childType === 'service_worker') {
          await stopAndUnregisterServiceWorkers(childUrl);
        }
      };

      const abortOffendingTargetForRebinding = (cdpSessionId: string | undefined, remoteIp: string, respUrl: string): void => {
        const cleanIp = normalizeRemoteIp(remoteIp);
        const childMeta = cdpSessionId ? childTargetsBySessionId.get(cdpSessionId) : undefined;
        if (!activeCdp.isClosed()) {
          if (cdpSessionId && childMeta) {
            void terminateChildTarget(cdpSessionId, childMeta.targetId, childMeta.type, childMeta.url ?? respUrl);
          } else if (cdpSessionId) {
            void activeCdp.send('Page.stopLoading', {}, cdpSessionId).catch(() => {});
            void activeCdp.send('Page.navigate', { url: 'about:blank' }, cdpSessionId).catch(() => {});
            void activeCdp.send(
              'Runtime.evaluate',
              { expression: WORKER_TEARDOWN_EXPR, awaitPromise: false, returnByValue: true },
              cdpSessionId,
            ).catch(() => {});
            void stopAndUnregisterServiceWorkers(respUrl);
          }
          void activeCdp.send('Page.stopLoading', {}).catch(() => {});
          void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
        }
        if (assignedPageId) {
          this.close(assignedPageId);
        } else {
          if (!fatalSecurityError) {
            fatalSecurityError = new Error(`Blocked DNS-rebinding response from restricted IP "${cleanIp}"`);
          }
          activeCdp.close();
          closeRemoteTargetsBestEffort();
        }
      };

      activeCdp.onEvent('Network.responseReceived', (params, cdpSessionId) => {
        const netReqId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        const respObj = params['response'] as { remoteIPAddress?: unknown; remotePort?: unknown; url?: unknown } | undefined;
        const remoteIp = typeof respObj?.remoteIPAddress === 'string' ? respObj.remoteIPAddress.trim() : '';
        const remotePort = typeof respObj?.remotePort === 'number' ? respObj.remotePort : undefined;
        const respUrl = typeof respObj?.url === 'string' ? respObj.url : '';
        const netKey = `${cdpSessionId ?? ''}\0${netReqId}`;
        if (netReqId && remoteIp) {
          rememberRemotePeer(netKey, { ip: remoteIp, ...(remotePort !== undefined ? { port: remotePort } : {}) });
        }
        if (remoteIp && recordRebindingHostIfRestricted(respUrl, remoteIp, remotePort)) {
          // H4: Under Chromium CDP event ordering, Network.responseReceived often arrives AFTER
          // Fetch.requestPaused (Response stage) / Fetch.continueResponse. Fail any paused response
          // AND immediately abort/close the offending page/target + poison rebindingBlockedHosts!
          const paused = netReqId ? pausedResponseByNetworkId.get(netKey) : undefined;
          if (paused && !activeCdp.isClosed()) {
            pausedResponseByNetworkId.delete(netKey);
            void activeCdp.send('Fetch.failRequest', { requestId: paused.requestId, errorReason: 'BlockedByClient' }, paused.cdpSessionId).catch(() => {});
          }
          abortOffendingTargetForRebinding(cdpSessionId, remoteIp, respUrl);
        }
      });
      activeCdp.onEvent('Network.loadingFinished', (params, cdpSessionId) => {
        const netReqId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        if (netReqId) {
          const netKey = `${cdpSessionId ?? ''}\0${netReqId}`;
          remotePeerByNetworkId.delete(netKey);
          pausedResponseByNetworkId.delete(netKey);
        }
      });
      activeCdp.onEvent('Network.loadingFailed', (params, cdpSessionId) => {
        const netReqId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        if (netReqId) {
          const netKey = `${cdpSessionId ?? ''}\0${netReqId}`;
          remotePeerByNetworkId.delete(netKey);
          pausedResponseByNetworkId.delete(netKey);
        }
      });

      const abortOffendingWebSocket = (cdpSessionId?: string): void => {
        if (activeCdp.isClosed()) return;
        const childMeta = cdpSessionId ? childTargetsBySessionId.get(cdpSessionId) : undefined;
        if (cdpSessionId && childMeta) {
          void terminateChildTarget(cdpSessionId, childMeta.targetId, childMeta.type, childMeta.url);
          const isDocTarget = !childMeta.type || childMeta.type === 'page' || childMeta.type === 'iframe';
          if (!isDocTarget) {
            // Dedicated/shared/service workers lack the Page domain and dedicated workers may ignore Target.closeTarget;
            // abort the owning root page to guarantee immediate worker teardown.
            void activeCdp.send('Page.stopLoading', {}).catch(() => {});
            void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
          }
          return;
        }
        if (cdpSessionId) {
          void activeCdp.send('Page.stopLoading', {}, cdpSessionId).catch(() => {});
          void activeCdp.send('Page.navigate', { url: 'about:blank' }, cdpSessionId).catch(() => {});
          void activeCdp.send(
            'Runtime.evaluate',
            {
              expression: WORKER_TEARDOWN_EXPR,
              awaitPromise: false,
              returnByValue: true,
            },
            cdpSessionId,
          ).catch(() => {});
          void stopAndUnregisterServiceWorkers();
          void activeCdp.send('Page.stopLoading', {}).catch(() => {});
          void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
          return;
        }
        void activeCdp.send('Page.stopLoading', {}).catch(() => {});
        void activeCdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
      };

      const enforceWebSocketEvent = (rawWsUrl: string, cdpSessionId?: string): void => {
        if (!rawWsUrl || activeCdp.isClosed()) return;
        if (!this.allowPageWebSockets) {
          abortOffendingWebSocket(cdpSessionId);
          return;
        }
        void validateCdpUrl(rawWsUrl).then((verdict) => {
          if (verdict.allowed || activeCdp.isClosed()) return;
          // Defense-in-depth: if an unblocked WebSocket targets a restricted/private host, abort the page/target immediately.
          abortOffendingWebSocket(cdpSessionId);
        }).catch(() => {
          abortOffendingWebSocket(cdpSessionId);
        });
      };
      activeCdp.onEvent('Network.webSocketCreated', (params, cdpSessionId) => {
        const wsUrl = typeof params['url'] === 'string' ? params['url'] : '';
        enforceWebSocketEvent(wsUrl, cdpSessionId);
      });
      activeCdp.onEvent('Network.webSocketWillSendHandshakeRequest', (params, cdpSessionId) => {
        const reqObj = params['request'] as { url?: unknown } | undefined;
        const wsUrl = typeof reqObj?.url === 'string' ? reqObj.url : '';
        enforceWebSocketEvent(wsUrl, cdpSessionId);
      });

      activeCdp.onEvent('Fetch.requestPaused', (params, cdpSessionId) => {
        if (activeCdp.isClosed()) return;
        const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
        const reqObj = params['request'] as { url?: unknown } | undefined;
        const reqUrl = typeof reqObj?.url === 'string' ? reqObj.url : '';
        if (!requestId) return;

        const isResponseStage = params['responseStatusCode'] !== undefined || params['responseErrorReason'] !== undefined;
        if (isResponseStage) {
          const networkId = typeof params['networkId'] === 'string' ? params['networkId'] : '';
          const netKey = `${cdpSessionId ?? ''}\0${networkId}`;
          const remotePeer = networkId ? remotePeerByNetworkId.get(netKey) : undefined;
          if (remotePeer && recordRebindingHostIfRestricted(reqUrl, remotePeer.ip, remotePeer.port)) {
            void activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
            abortOffendingTargetForRebinding(cdpSessionId, remotePeer.ip, reqUrl);
            return;
          }
          if (networkId) {
            rememberPausedResponse(netKey, { requestId, cdpSessionId });
          }
          const respHeaders = Array.isArray(params['responseHeaders'])
            ? (params['responseHeaders'] as Array<{ name?: unknown; value?: unknown }>)
            : [];
          const locationHeader = respHeaders.find(
            (h) => typeof h?.name === 'string' && h.name.toLowerCase() === 'location' && typeof h.value === 'string',
          );
          const validateResponseStage = async (): Promise<boolean> => {
            const urlVerdict = await validateCdpUrl(reqUrl);
            if (!urlVerdict.allowed) return false;
            const latestRemotePeer = networkId ? remotePeerByNetworkId.get(netKey) : undefined;
            if (latestRemotePeer && recordRebindingHostIfRestricted(reqUrl, latestRemotePeer.ip, latestRemotePeer.port)) {
              return false;
            }
            if (locationHeader && typeof locationHeader.value === 'string' && locationHeader.value.trim()) {
              let redirectTarget: string;
              try {
                redirectTarget = new URL(locationHeader.value.trim(), reqUrl).toString();
              } catch {
                return false;
              }
              const redirVerdict = await validateCdpUrl(redirectTarget);
              if (!redirVerdict.allowed) return false;
            }
            return true;
          };
          void validateResponseStage()
            .then((allowed) => {
              if (networkId) pausedResponseByNetworkId.delete(netKey);
              if (activeCdp.isClosed()) return;
              if (allowed) {
                return activeCdp.send('Fetch.continueResponse', { requestId }, cdpSessionId).catch(() => {});
              }
              blockedRequestReason ??= `Blocked CDP response for "${reqUrl}"`;
              return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
            })
            .catch(() => {
              if (networkId) pausedResponseByNetworkId.delete(netKey);
              if (activeCdp.isClosed()) return;
              blockedRequestReason ??= `Blocked CDP response for "${reqUrl}"`;
              return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
            });
          return;
        }

        void validateCdpUrl(reqUrl)
          .then((verdict) => {
            if (activeCdp.isClosed()) return;
            if (verdict.allowed) {
              return activeCdp.send('Fetch.continueRequest', { requestId }, cdpSessionId).catch(() => {});
            }
            blockedRequestReason ??= verdict.reason ?? `Blocked CDP request to "${reqUrl}"`;
            return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
          })
          .catch(() => {
            if (activeCdp.isClosed()) return;
            blockedRequestReason ??= `Blocked CDP request to "${reqUrl}"`;
            return activeCdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, cdpSessionId).catch(() => {});
          });
      });

      const attachGuardToTargetSession = async (targetSessionId?: string, targetType?: string, isPrimary = false): Promise<void> => {
        if (activeCdp.isClosed()) return;
        const isDocTarget = !targetType || targetType === 'page' || targetType === 'iframe';
        await activeCdp.send('Network.enable', {}, targetSessionId);
        if (isDocTarget) {
          if (!isPrimary && targetSessionId) {
            await activeCdp.send('Page.enable', {}, targetSessionId);
            await activeCdp.send('Runtime.enable', {}, targetSessionId);
          }
          // H5: Deny all drive-by file downloads (Content-Disposition: attachment, <a download>, blob:, data:).
          // Chromium rejects `Browser.setDownloadBehavior` and `Page.setDownloadBehavior` on OOPIF (`iframe`)
          // targets ("Not allowed"); download denial is already enforced at the browser root and top-level page.
          if (targetType !== 'iframe') {
            await activeCdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }, targetSessionId).catch(async () => {
              await activeCdp.send('Page.setDownloadBehavior', { behavior: 'deny' }, targetSessionId);
            });
          }
          // H2 & H3: Install network guard (WebSocket/WebSocketStream when disallowed, WebTransport, RTCPeerConnection,
          // ServiceWorker registration block, window.open popup sealing, iframe/object/window[0] sealing) — fail closed!
          await activeCdp.send(
            'Page.addScriptToEvaluateOnNewDocument',
            { source: networkGuardScript, runImmediately: true },
            targetSessionId,
          );
          if (!isPrimary && targetSessionId) {
            // Child document targets (e.g. window.open('about:blank') popups / iframes) may already have
            // a live document before Page.addScriptToEvaluateOnNewDocument runs; evaluate immediately and fail closed.
            const evalRes = await activeCdp.send(
              'Runtime.evaluate',
              { expression: networkGuardScript, awaitPromise: false, returnByValue: true },
              targetSessionId,
            );
            if (evalRes['exceptionDetails']) {
              throw new Error(`Failed to install network guard on child ${targetType ?? 'document'} target`);
            }
          }
        } else {
          // Workers / shared_workers lack the Page domain.
          // Install the network guard in the paused worker global scope BEFORE Runtime.runIfWaitingForDebugger;
          // fail closed (throw) if injection fails so the target is terminated instead of resumed unguarded.
          await activeCdp.send('Runtime.enable', {}, targetSessionId);
          const evalRes = await activeCdp.send(
            'Runtime.evaluate',
            { expression: networkGuardScript, awaitPromise: false, returnByValue: true },
            targetSessionId,
          );
          if (evalRes['exceptionDetails']) {
            throw new Error(`Failed to install network guard on ${targetType ?? 'worker'} target`);
          }
        }
        await activeCdp.send(
          'Fetch.enable',
          {
            patterns: [
              { urlPattern: '*', requestStage: 'Request' },
              { urlPattern: '*', requestStage: 'Response' },
            ],
          },
          targetSessionId,
        );
        // H2: Do not swallow Target.setAutoAttach errors — fail closed so child frames/popups/workers cannot escape guards.
        await activeCdp.send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          targetSessionId,
        );
      };

      const releaseChildTargetIdIfUnused = (tid: string | undefined): void => {
        if (!tid) return;
        for (const remaining of childTargetsBySessionId.values()) {
          if (remaining.targetId === tid) return;
        }
        if (childTargetIds.delete(tid)) {
          this.releaseSingleChildTargetOwner(ownerToken, tid);
        }
      };

      activeCdp.onEvent('Target.detachedFromTarget', (params) => {
        const detachedSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const detachedTargetId = typeof params['targetId'] === 'string' ? params['targetId'] : undefined;
        const meta = detachedSessionId ? childTargetsBySessionId.get(detachedSessionId) : undefined;
        if (detachedSessionId) childTargetsBySessionId.delete(detachedSessionId);
        releaseChildTargetIdIfUnused(detachedTargetId ?? meta?.targetId);
      });
      activeCdp.onEvent('Target.targetDestroyed', (params) => {
        const destroyedTargetId = typeof params['targetId'] === 'string' ? params['targetId'] : undefined;
        if (destroyedTargetId) {
          childTargetIds.delete(destroyedTargetId);
          this.childTargetOwners.delete(destroyedTargetId);
        }
      });

      const onOwnPrimaryTargetClaimed = (claimedTargetId: string): void => {
        if (!claimedTargetId || claimedTargetId === targetId) return;
        preExistingTargetIds.add(claimedTargetId);
        if (childTargetIds.delete(claimedTargetId)) {
          this.releaseSingleChildTargetOwner(ownerToken, claimedTargetId);
        }
        ownedFrameIds.delete(claimedTargetId);
        if (!isBrowserSession || activeCdp.isClosed()) return;
        for (const [sid, meta] of [...childTargetsBySessionId.entries()]) {
          if (meta.targetId === claimedTargetId) {
            childTargetsBySessionId.delete(sid);
            void (async () => {
              await activeCdp.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
              if (!activeCdp.isClosed()) {
                await activeCdp.sendRoot('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
              }
            })();
          }
        }
      };
      this.ownPrimaryTargetClaimCallbacks.add(onOwnPrimaryTargetClaimed);
      unregisterPrimaryClaimCb = () => {
        this.ownPrimaryTargetClaimCallbacks.delete(onOwnPrimaryTargetClaimed);
      };

      activeCdp.onEvent('Target.attachedToTarget', (params, parentSessionId) => {
        if (activeCdp.isClosed()) return;
        const childSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const waitingForDebugger = params['waitingForDebugger'] === true;
        const targetInfo = params['targetInfo'] as {
          targetId?: unknown;
          type?: unknown;
          url?: unknown;
          openerId?: unknown;
          openerFrameId?: unknown;
          parentFrameId?: unknown;
          browserContextId?: unknown;
        } | undefined;
        const childTargetId = typeof targetInfo?.targetId === 'string' ? targetInfo.targetId : undefined;
        const childType = typeof targetInfo?.type === 'string' ? targetInfo.type : undefined;
        const childUrl = typeof targetInfo?.url === 'string' ? targetInfo.url : '';
        const openerId = typeof targetInfo?.openerId === 'string' ? targetInfo.openerId : undefined;
        const openerFrameId = typeof targetInfo?.openerFrameId === 'string' ? targetInfo.openerFrameId : undefined;
        const parentFrameId = typeof targetInfo?.parentFrameId === 'string' ? targetInfo.parentFrameId : undefined;
        const childBrowserContextId = typeof targetInfo?.browserContextId === 'string' && targetInfo.browserContextId
          ? targetInfo.browserContextId
          : undefined;

        const releaseUnownedTarget = (): void => {
          if (!childSessionId || activeCdp.isClosed()) return;
          void (async () => {
            if (waitingForDebugger) {
              await activeCdp.send('Runtime.runIfWaitingForDebugger', {}, childSessionId).catch(() => {});
            }
            if (isBrowserSession && childSessionId !== primarySessionId && !activeCdp.isClosed()) {
              await activeCdp.sendRoot('Target.detachFromTarget', { sessionId: childSessionId }).catch(() => {});
            }
          })();
        };

        // Ignore our own primary managed page targets (handled directly by their own tryOpenViaCdp)
        // and any pre-existing unrelated tabs captured before this page opened.
        if (
          childSessionId === primarySessionId
          || (childTargetId && (
            childTargetId === targetId
            || this.ownPrimaryTargetIds.has(childTargetId)
            || preExistingTargetIds.has(childTargetId)
          ))
        ) {
          releaseUnownedTarget();
          return;
        }

        const isForeignBrowserContext = Boolean(
          primaryBrowserContextId && childBrowserContextId && childBrowserContextId !== primaryBrowserContextId,
        );
        if (isForeignBrowserContext) {
          releaseUnownedTarget();
          return;
        }
        const matchesOwnBrowserContext = Boolean(
          primaryBrowserContextId && childBrowserContextId && childBrowserContextId === primaryBrowserContextId,
        );
        const isForeignPrimaryOpener = Boolean(
          openerId
          && openerId !== targetId
          && !childTargetIds.has(openerId)
          && (this.ownPrimaryTargetIds.has(openerId) || preExistingTargetIds.has(openerId)),
        );
        if (isForeignPrimaryOpener) {
          releaseUnownedTarget();
          return;
        }

        const attachedFromOwnedSession = Boolean(
          parentSessionId
          && (parentSessionId === primarySessionId || childTargetsBySessionId.has(parentSessionId)),
        );
        const hasOwnedOpenerTarget = Boolean(
          openerId && (openerId === targetId || childTargetIds.has(openerId)),
        );
        const hasOwnedOpenerFrame = Boolean(
          openerFrameId && (openerFrameId === targetId || ownedFrameIds.has(openerFrameId)),
        );
        const hasOwnedParentFrame = Boolean(
          parentFrameId && (parentFrameId === targetId || ownedFrameIds.has(parentFrameId)),
        );

        // Fail closed on persistent Service Workers belonging to this page/origin/context: immediately terminate & unregister
        if (childType === 'service_worker') {
          const swOwned = !isBrowserSession
            || attachedFromOwnedSession
            || hasOwnedOpenerTarget
            || hasOwnedOpenerFrame
            || hasOwnedParentFrame
            || matchesOwnBrowserContext
            || isOwnedUrlOrigin(childUrl);
          if (!swOwned) {
            releaseUnownedTarget();
            return;
          }
          void (async () => {
            await terminateChildTarget(childSessionId || undefined, childTargetId, 'service_worker', childUrl);
            await stopAndUnregisterServiceWorkers(childUrl);
          })();
          return;
        }

        // H-1: Since Chrome 88, `<a target="_blank">` and `window.open(..., "noopener")` strip
        // `openerId` and `openerFrameId`. Never fail OPEN by detaching & resuming newly spawned
        // non-primary page targets unguarded — any new non-primary page in our browser context
        // (not in ownPrimaryTargetIds / preExistingTargetIds / foreign opener) MUST be guarded!
        let isOwnedByThisPage: boolean;
        if (isBrowserSession) {
          if (childType === 'page') {
            const isNewUnopenedPopup = !openerId && !openerFrameId;
            isOwnedByThisPage = attachedFromOwnedSession
              || hasOwnedOpenerTarget
              || hasOwnedOpenerFrame
              || isNewUnopenedPopup;
          } else if (childType === 'iframe') {
            isOwnedByThisPage = attachedFromOwnedSession || hasOwnedParentFrame || hasOwnedOpenerTarget || hasOwnedOpenerFrame;
          } else {
            isOwnedByThisPage = attachedFromOwnedSession
              || hasOwnedOpenerTarget
              || hasOwnedOpenerFrame
              || hasOwnedParentFrame
              || (childType === 'shared_worker' && (isOwnedUrlOrigin(childUrl) || matchesOwnBrowserContext));
          }
        } else {
          // Page-level CDP session: only targets spawned by this page attach here; foreign openers already excluded above.
          isOwnedByThisPage = true;
        }
        if (!isOwnedByThisPage) {
          releaseUnownedTarget();
          return;
        }

        if (childTargetId) {
          if (childTargetIds.size >= 256) {
            const oldest = childTargetIds.values().next().value;
            if (oldest !== undefined) {
              childTargetIds.delete(oldest);
              this.releaseSingleChildTargetOwner(ownerToken, oldest);
            }
          }
          childTargetIds.add(childTargetId);
          this.registerChildTargetOwner(ownerToken, childTargetId);
          if (!childType || childType === 'page' || childType === 'iframe') {
            rememberOwnedFrameId(childTargetId);
          }
        }
        if (childUrl) rememberOwnedOrigin(childUrl);
        if (!childSessionId) return;
        childTargetsBySessionId.set(childSessionId, { targetId: childTargetId, type: childType, url: childUrl });
        void (async () => {
          try {
            if (childTargetId && this.ownPrimaryTargetIds.has(childTargetId)) {
              releaseUnownedTarget();
              return;
            }
            if (childUrl && childUrl !== 'about:blank') {
              const verdict = await validateCdpUrl(childUrl);
              if (!verdict.allowed) {
                if (childTargetId && this.ownPrimaryTargetIds.has(childTargetId)) {
                  releaseUnownedTarget();
                  return;
                }
                blockedRequestReason ??= verdict.reason ?? `Blocked child target URL "${childUrl}"`;
                await terminateChildTarget(childSessionId, childTargetId, childType, childUrl);
                return;
              }
            }
            if (childTargetId && this.ownPrimaryTargetIds.has(childTargetId)) {
              releaseUnownedTarget();
              return;
            }
            await attachGuardToTargetSession(childSessionId, childType, false);
            if (!activeCdp.isClosed()) {
              await activeCdp.send('Runtime.runIfWaitingForDebugger', {}, childSessionId).catch(() => {});
            }
          } catch {
            if (childTargetId && this.ownPrimaryTargetIds.has(childTargetId)) {
              releaseUnownedTarget();
              return;
            }
            // Fail closed: if Fetch.enable or network guard cannot be attached on a child OOPIF/popup/worker target, terminate it.
            await terminateChildTarget(childSessionId, childTargetId, childType, childUrl);
          }
        })();
      });

      // Enable global browser-level download denial and browser-level Target.setAutoAttach BEFORE navigation
      // so EVERY popup / target="_blank" tab (including rel="noopener") is paused and contained before firing requests.
      if (isBrowserSession) {
        await activeCdp.sendRoot('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
      }
      await attachGuardToTargetSession(primarySessionId, 'page', true);
      if (isBrowserSession) {
        await activeCdp.sendRoot('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        });
      }
      // Proactively stop and unregister any stale Service Workers in the profile before navigating
      await stopAndUnregisterServiceWorkers(safeUrl.toString()).catch(() => {});
      if (openGen !== this.clearGen) {
        throw new Error('Browser controller cleared while opening CDP page');
      }

      // Register bounded primary-session navigation listeners BEFORE Page.navigate so fast commits are never missed
      let navStarted = false;
      let nonBlankFrameCommitted = false;
      let navSettled = false;
      let resolveNavWait: (() => void) | null = null;
      let targetFrameId: string | undefined;
      const markNavSettled = (): void => {
        if (navSettled) return;
        navSettled = true;
        const fn = resolveNavWait;
        resolveNavWait = null;
        fn?.();
      };
      const offLoad = activeCdp.onEvent('Page.loadEventFired', (_params, cdpSessionId) => {
        if (cdpSessionId !== primarySessionId || !navStarted) return;
        markNavSettled();
      });
      const offDom = activeCdp.onEvent('Page.domContentEventFired', (_params, cdpSessionId) => {
        if (cdpSessionId !== primarySessionId || !navStarted) return;
        markNavSettled();
      });
      const offFrame = activeCdp.onEvent('Page.frameNavigated', (params, cdpSessionId) => {
        if (cdpSessionId !== primarySessionId || !navStarted) return;
        const frame = params['frame'] as { id?: unknown; parentId?: unknown; url?: unknown } | undefined;
        if (!frame || frame.parentId) return;
        const frameUrl = typeof frame.url === 'string' ? frame.url : '';
        if (!frameUrl || frameUrl === 'about:blank') return;
        if (targetFrameId && typeof frame.id === 'string' && frame.id !== targetFrameId) return;
        nonBlankFrameCommitted = true;
        markNavSettled();
      });

      let parsedVal: { title?: string; text?: string; href?: string };
      let authoritativeHref: string | undefined;
      try {
        navStarted = true;
        const navRes = await cdp.send('Page.navigate', { url: safeUrl.toString() });
        const navError = typeof navRes['errorText'] === 'string' && navRes['errorText'].trim()
          ? navRes['errorText'].trim()
          : undefined;
        if (navError) {
          throw new Error(`CDP Page.navigate failed: ${navError}`);
        }
        targetFrameId = typeof navRes['frameId'] === 'string' ? navRes['frameId'] : undefined;
        rememberOwnedFrameId(targetFrameId);

        const readPageDoc = async (): Promise<{ title?: string; text?: string; href?: string; frameUrl?: string | undefined }> => {
          const { evalRes, frameUrl } = await this.evaluateInIsolatedWorld(
            activeCdp,
            'JSON.stringify({ title: document.title || "", text: (document.body ? document.body.innerText : "").slice(0, 33792), href: location.href })',
            { knownFrameId: targetFrameId },
          );
          const valStr = ((evalRes['result'] as { value?: unknown } | undefined)?.value ?? '{}') as string;
          const doc = JSON.parse(valStr) as { title?: string; text?: string; href?: string };
          return { ...doc, ...(frameUrl !== undefined ? { frameUrl } : {}) };
        };

        const firstDoc = await readPageDoc();
        parsedVal = firstDoc;
        authoritativeHref = firstDoc.frameUrl;
        const effectiveHref = authoritativeHref || parsedVal.href;
        const isUncommittedBlank = !effectiveHref || effectiveHref === 'about:blank';
        if (isUncommittedBlank && targetFrameId) {
          if (navSettled && !nonBlankFrameCommitted) {
            // L1: Ignore premature initial about:blank load/domContent events and wait for the real navigation.
            navSettled = false;
          }
          if (!navSettled) {
            await new Promise<void>((resolve) => {
              if (navSettled) {
                resolve();
                return;
              }
              const timer = setTimeout(() => {
                resolveNavWait = null;
                resolve();
              }, 5_000);
              (timer as unknown as { unref?: () => void }).unref?.();
              resolveNavWait = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            const secondDoc = await readPageDoc();
            parsedVal = secondDoc;
            authoritativeHref = secondDoc.frameUrl;
          }
        }
      } finally {
        offLoad();
        offDom();
        offFrame();
      }
      if (fatalSecurityError) {
        throw fatalSecurityError;
      }
      const finalHref = authoritativeHref || parsedVal.href || safeUrl.toString();
      const safeFinal = await this.resolveSafeUrl(finalHref);
      if (fatalSecurityError) {
        throw fatalSecurityError;
      }
      if (openGen !== this.clearGen) {
        throw new Error('Browser controller cleared while opening CDP page');
      }
      if (activeCdp.isClosed()) {
        throw new Error('CDP session closed while opening page');
      }
      const pageId = `page_${randomUUID().slice(0, 10)}`;
      const safeUrlStr = this.scrubForPage(safeFinal.toString(), pageId, sessionId);
      const safeTitle = this.scrubForPage(parsedVal.title || 'Untitled page', pageId, sessionId).slice(0, 200);
      const safeText = this.scrubForPage(parsedVal.text || '', pageId, sessionId).slice(0, 32 * 1024);
      if (sessionId) {
        this.recordBrowserExposure(sessionId, safeFinal.origin, [safeUrlStr, safeTitle, safeText].filter(Boolean).join('\n'));
      }
      const page: BrowserPageSession = {
        pageId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        url: safeUrlStr,
        title: safeTitle,
        textExcerpt: safeText,
        backend: 'cdp',
        updatedAt: Date.now(),
      };
      assignedPageId = pageId;
      this.inFlightCdpOpens.delete(cdp);
      this.cdpClients.set(pageId, cdp);
      this.cdpTargetIds.set(pageId, { targetId, cdpBaseUrl: resolvedCdpBase!, childTargetIds, isBrowserSession, ownerToken });
      this.pageCleanupCallbacks.set(pageId, async () => {
        unregisterPrimaryClaimCb?.();
        unregisterPrimaryClaimCb = null;
        if (!activeCdp.isClosed() && activeCdp.hasOpenSocket()) {
          const latestPageUrl = this.pages.get(pageId)?.url ?? safeFinal.toString();
          await stopAndUnregisterServiceWorkers(latestPageUrl).catch(() => {});
        }
      });
      cdp = null;
      this.storePage(page);
      return page;
    } catch (err) {
      if (cdp) {
        const failedCdp = cdp;
        cdp = null;
        this.inFlightCdpOpens.delete(failedCdp);
        if (failedCdp.hasOpenSocket()) {
          const closeAttempt = targetId
            ? failedCdp.sendRoot('Target.closeTarget', { targetId }).catch(() => failedCdp.send('Page.close').catch(() => {}))
            : failedCdp.send('Page.close').catch(() => {});
          void closeAttempt.finally(() => {
            failedCdp.close();
          });
        } else {
          failedCdp.close();
        }
      }
      closeRemoteTargetsBestEffort();
      if (openGen !== this.clearGen) {
        throw new Error('Browser controller cleared while opening CDP page');
      }
      if (fatalSecurityError) {
        throw fatalSecurityError;
      }
      if (err instanceof Error) {
        const msg = err.message;
        const isSecurityOrBlockError =
          msg.includes('Blocked ')
          || msg.includes('Refused ')
          || msg.includes('ERR_BLOCKED_BY_CLIENT')
          || msg.includes('ERR_BLOCKED_BY_RESPONSE')
          || msg.includes('ERR_UNSAFE_REDIRECT')
          || msg.includes('ERR_DISALLOWED_URL_SCHEME')
          || msg.includes('ERR_ACCESS_DENIED')
          || msg.includes('Failed to install network guard')
          || msg.includes('Failed to create isolated V8 world')
          || msg.includes('Failed to query authoritative frame tree')
          || msg.includes('Browser controller cleared')
          || msg.includes('Unexpected redirect from CDP')
          || Boolean(blockedRequestReason && msg.includes('Page.navigate failed'));
        if (isSecurityOrBlockError) {
          throw err;
        }
      }
      return null;
    }
  }

  private storePage(page: BrowserPageSession): void {
    if (this.pages.size >= MAX_OPEN_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest) this.close(oldest);
    }
    this.getOrInitSecretContainmentEpoch(page.pageId);
    this.pages.set(page.pageId, page);
  }

  async open(url: string, sessionId?: string): Promise<BrowserPageSession> {
    if (sessionId !== undefined && !sessionId.trim()) {
      throw new Error('Invalid sessionId: must be a non-empty string when provided.');
    }
    const openGen = this.clearGen;
    const normalizedSessionId = sessionId !== undefined ? sessionId.trim() : undefined;
    let currentDest = await this.resolveSafeDestination(url);
    if (openGen !== this.clearGen) {
      throw new Error('Browser controller cleared while opening page');
    }
    let currentUrl = currentDest.url;
    if (normalizedSessionId) {
      this.recordBrowserExposure(normalizedSessionId, currentUrl.origin, this.sanitizeUrlForTaint(currentUrl, normalizedSessionId));
    }

    const cdpPage = await this.tryOpenViaCdp(currentUrl, normalizedSessionId);
    if (cdpPage) return cdpPage;
    if (openGen !== this.clearGen) {
      throw new Error('Browser controller cleared while opening page');
    }

    const visited = new Set<string>();
    let resp: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (openGen !== this.clearGen) {
        throw new Error('Browser controller cleared while opening page');
      }
      const key = currentUrl.toString();
      if (visited.has(key)) throw new Error('Blocked redirect loop');
      visited.add(key);
      if (normalizedSessionId && hop > 0) {
        this.recordBrowserExposure(normalizedSessionId, currentUrl.origin, this.sanitizeUrlForTaint(currentUrl, normalizedSessionId));
      }
      const signal = AbortSignal.timeout(15_000);
      const headers = { 'user-agent': 'GoodVibes-Browser/4.0.0' };
      resp = this.fetchImpl === fetch && currentDest.addresses.length > 0
        ? await pinnedHttpRequestAnyAddress(currentUrl, currentDest.addresses, {
            method: 'GET',
            headers,
            signal,
          })
        : await this.fetchImpl(key, {
            redirect: 'manual',
            signal,
            headers,
          });
      if (openGen !== this.clearGen) {
        await resp.body?.cancel().catch(() => {});
        throw new Error('Browser controller cleared while opening page');
      }
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        await resp.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
        currentDest = await this.resolveSafeDestination(new URL(loc, currentUrl).toString());
        if (openGen !== this.clearGen) {
          throw new Error('Browser controller cleared while opening page');
        }
        currentUrl = currentDest.url;
        continue;
      }
      break;
    }

    if (!resp) throw new Error('Browser request failed');
    const { text: html } = await readBoundedTextStream(resp, MAX_BODY_BYTES);
    const { title, text } = extractTitleAndText(html);

    const sanitizedUrl = new URL(currentUrl.toString());
    sanitizedUrl.username = '';
    sanitizedUrl.password = '';

    const pageId = `page_${randomUUID().slice(0, 10)}`;
    const page: BrowserPageSession = {
      pageId,
      ...(normalizedSessionId !== undefined ? { sessionId: normalizedSessionId } : {}),
      url: this.scrubForPage(sanitizedUrl.toString(), pageId, normalizedSessionId),
      title: this.scrubForPage(title, pageId, normalizedSessionId).slice(0, 200),
      textExcerpt: this.scrubForPage(text, pageId, normalizedSessionId).slice(0, 32 * 1024),
      backend: 'fetch',
      updatedAt: Date.now(),
    };
    if (openGen !== this.clearGen) {
      throw new Error('Browser controller cleared while opening page');
    }
    if (normalizedSessionId) {
      const bodyText = [page.url, page.title, page.textExcerpt].filter(Boolean).join('\n').trim();
      this.recordBrowserExposure(normalizedSessionId, currentUrl.origin, bodyText || currentUrl.origin);
    }
    this.storePage(page);
    return page;
  }

  private recordUntrustedRead(
    page: BrowserPageSession,
    readerSessionId: string | undefined,
    rawUrl: string,
    taintText?: string,
  ): void {
    const sids = new Set<string>();
    if (page.sessionId) sids.add(page.sessionId);
    if (readerSessionId) sids.add(readerSessionId);
    if (sids.size === 0) return;
    const origin = (() => {
      try {
        return new URL(rawUrl).origin;
      } catch {
        return rawUrl;
      }
    })();
    for (const sid of sids) {
      this.recordBrowserExposure(sid, origin, taintText);
    }
  }

  assertPageOwnedBySession(pageId: string, callerSessionId?: string): void {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    if (callerSessionId !== undefined && page.sessionId !== callerSessionId) {
      throw new Error(
        page.sessionId
          ? `Refused browser access to page "${pageId}": page belongs to another session.`
          : `Refused browser access to page "${pageId}": unowned operator page cannot be accessed by a session-scoped caller.`,
      );
    }
  }

  redactActivityText(text: string): string {
    return redactLocalText(text, this.secretValuesProvider?.());
  }

  /** Capture a ref-indexed interactive control tree (`e1`, `e2`, ...), scrubbed via `CardFieldGuard`. */
  async snapshotControls(pageId: string, readerSessionId?: string): Promise<BrowserPageControlSnapshot> {
    return this.snapshotControlsInternal(pageId, readerSessionId, false);
  }

  /**
   * Non-RPC in-process capability for `mod-payments` (`BrowserCheckoutDriver`):
   * enforces session ownership and returns scrubbed checkout text on secret-contained pages
   * strictly for internal approved-terms and order-confirmation verification.
   */
  async observeCheckoutSnapshot(pageId: string, sessionId: string): Promise<BrowserPageControlSnapshot> {
    this.assertPageOwnedBySession(pageId, sessionId);
    return this.snapshotControlsInternal(pageId, sessionId, true);
  }

  private async snapshotControlsInternal(
    pageId: string,
    readerSessionId: string | undefined,
    allowInternalContainedText: boolean,
  ): Promise<BrowserPageControlSnapshot> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const startEpoch = this.getOrInitSecretContainmentEpoch(pageId);
    const preContained = this.hasActiveSecretContainment(pageId);
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) {
      const secretContained = preContained;
      const rawSnap = buildControlSnapshot({
        pageId,
        sessionId: this.resolveSnapshotSessionId(pageId, page.sessionId),
        url: page.url,
        title: page.title,
        textExcerpt: secretContained && !allowInternalContainedText ? '[REDACTED_LIVE_SECRET_PAGE]' : page.textExcerpt,
        rawControls: [],
        guard: this.guard,
        extraSecrets: this.secretValuesProvider?.(),
      });
      const redactedSnap: BrowserPageControlSnapshot = secretContained
        ? { ...rawSnap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
        : rawSnap;
      this.recordUntrustedRead(
        page,
        readerSessionId,
        page.url,
        secretContained
          ? [redactedSnap.url, redactedSnap.title].filter(Boolean).join('\n')
          : [rawSnap.url, rawSnap.title, rawSnap.textExcerpt].filter(Boolean).join('\n'),
      );
      this.controlSnapshots.set(pageId, redactedSnap);
      return secretContained && !allowInternalContainedText ? redactedSnap : rawSnap;
    }

    const { evalRes: res, frameUrl: authoritativeSnapUrl } = await this.evaluateInIsolatedWorld(
      cdp,
      COLLECT_CONTROLS_CDP_SCRIPT,
    );
    if (!this.pages.has(pageId) || this.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
    }
    const rawStr = ((res['result'] as { value?: unknown } | undefined)?.value ?? '{}') as string;
    const parsed = JSON.parse(rawStr) as {
      title?: string;
      href?: string;
      text?: string;
      controls?: RawDomControl[];
    };
    const controls = Array.isArray(parsed.controls) ? parsed.controls : [];

    // Optionally run System One `browserControlIdentityBattery` on ambiguous unnamed text inputs.
    // NEVER send raw/unscrubbed control names to judgmentPort, and skip LLM control classification
    // altogether whenever secret/card containment is active (or epoch changed) on this page.
    const isContainedOrEpochChanged = (): boolean =>
      preContained
      || this.hasActiveSecretContainment(pageId)
      || this.secretContainmentEpochByPage.get(pageId) !== startEpoch;
    const port = isContainedOrEpochChanged() ? undefined : this.judgmentPort?.();
    const enrichedControls: RawDomControl[] = [];
    let judgedCount = 0;
    for (const ctrl of controls) {
      if (
        port
        && !isContainedOrEpochChanged()
        && this.pages.has(pageId)
        && this.cdpClients.get(pageId) === cdp
        && judgedCount < 6
        && ctrl.tag === 'input'
        && !ctrl.autocomplete
        && ctrl.inputType !== 'password'
        && ctrl.name
      ) {
        judgedCount += 1;
        try {
          const scrubbedName = this.scrubForPage(ctrl.name, pageId, page.sessionId);
          const idRun = await runWithBatteryTimeout(
            15_000,
            'Control identity classification timed out',
            (signal) => browserControlIdentityBattery.run(
              port,
              { tag: ctrl.tag, name: scrubbedName, inputType: ctrl.inputType ?? 'text', autocomplete: ctrl.autocomplete ?? '' },
              { site: 'mod-browser.control-identity', signal },
            ),
          );
          if (!this.pages.has(pageId) || this.cdpClients.get(pageId) !== cdp) {
            throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
          }
          if (idRun.readings.field_kind.outcome === 'act' && idRun.readings.field_kind.choice !== 'normal') {
            enrichedControls.push({ ...ctrl, autocomplete: idRun.readings.field_kind.choice });
            continue;
          }
        } catch (err) {
          if (err instanceof Error && err.message.includes('was closed while capturing control snapshot')) {
            throw err;
          }
          /* fall back to deterministic detector */
        }
      }
      enrichedControls.push(ctrl);
    }

    if (!this.pages.has(pageId) || this.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
    }

    const effectiveSnapHref = authoritativeSnapUrl || parsed.href;
    const resolvedLive = effectiveSnapHref
      ? await this.resolveLiveUrlWithUserinfoMarker(effectiveSnapHref, pageId, page.sessionId)
      : null;
    // C3: Re-verify page liveness and monotonic secret containment epoch after ALL awaits so a
    // closed page can NEVER be resurrected in `this.pages`/`this.controlSnapshots` or leak raw text.
    const livePage = this.pages.get(pageId);
    if (!livePage || this.cdpClients.get(pageId) !== cdp) {
      throw new Error(`Browser page "${pageId}" was closed while capturing control snapshot.`);
    }
    const postContained = isContainedOrEpochChanged();
    const rawLiveUrl = resolvedLive ? resolvedLive.safe.toString() : livePage.url;
    const storedPageUrl = resolvedLive ? resolvedLive.cleanUrl : this.scrubForPage(livePage.url, pageId, livePage.sessionId);
    const snapUrl = resolvedLive ? resolvedLive.markedUrl : storedPageUrl;
    const rawSnap = buildControlSnapshot({
      pageId,
      sessionId: this.resolveSnapshotSessionId(pageId, livePage.sessionId),
      url: snapUrl,
      title: parsed.title || livePage.title,
      textExcerpt: postContained && !allowInternalContainedText ? '[REDACTED_LIVE_SECRET_PAGE]' : (parsed.text || ''),
      rawControls: enrichedControls,
      guard: this.guard,
      extraSecrets: this.secretValuesProvider?.(),
      secretContained: postContained,
      extraSensitiveSelectors: this.secretFilledSelectorsByPage.get(pageId),
    });
    // Store raw internal DOM selectors in a private controller-only map keyed by (pageId, ref) so
    // CardFieldGuard CVV redaction on public snapshot selectors never breaks submitApprovedCheckoutRef.
    const rawSelectorMap = new Map<string, string>();
    for (let idx = 0; idx < enrichedControls.length; idx += 1) {
      const rawCtrl = enrichedControls[idx];
      if (rawCtrl) rawSelectorMap.set(`e${idx + 1}`, rawCtrl.selector);
    }
    this.internalControlSelectors.set(pageId, rawSelectorMap);
    const redactedSnap: BrowserPageControlSnapshot = postContained
      ? { ...rawSnap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
      : rawSnap;
    if (!postContained) {
      this.pages.set(pageId, {
        ...livePage,
        url: storedPageUrl,
        title: rawSnap.title,
        textExcerpt: rawSnap.textExcerpt,
        updatedAt: Date.now(),
      });
      const controlTaintText = rawSnap.controls
        .flatMap((c) => [c.name, c.selector, !c.sensitive ? (c.value ?? '') : ''])
        .filter(Boolean)
        .join('\n');
      this.recordUntrustedRead(
        livePage,
        readerSessionId,
        rawLiveUrl,
        [rawSnap.url, rawSnap.title, rawSnap.textExcerpt, controlTaintText].filter(Boolean).join('\n'),
      );
    } else {
      const containedControlMeta = redactedSnap.controls
        .flatMap((c) => [c.name, c.selector])
        .filter(Boolean)
        .join('\n');
      this.recordUntrustedRead(
        livePage,
        readerSessionId,
        rawLiveUrl,
        [redactedSnap.url, redactedSnap.title, containedControlMeta].filter(Boolean).join('\n'),
      );
      if (storedPageUrl !== livePage.url) {
        this.pages.set(pageId, { ...livePage, url: storedPageUrl, updatedAt: Date.now() });
      }
    }
    this.controlSnapshots.set(pageId, redactedSnap);
    return postContained && !allowInternalContainedText ? redactedSnap : rawSnap;
  }

  private assertNotBlockedOrderOrContainedSubmit(
    page: BrowserPageSession,
    params: {
      readonly action: string;
      readonly label: string;
      readonly role?: string | undefined;
      readonly selector?: string | undefined;
      readonly submits: boolean;
      readonly formSubmitLabel?: string | undefined;
      readonly paymentActionToken?: object | undefined;
    },
  ): void {
    if (isPaymentCheckoutAction(params.paymentActionToken)) return;
    const safeLabel = this.scrubForPage(params.label || params.selector || '', page.pageId, page.sessionId);
    const trimmedLabel = params.label.trim();
    const labelPlacesOrder = Boolean(trimmedLabel && placesOrder({ name: trimmedLabel, role: params.role }));
    const normalizedSelector = params.selector
      ? params.selector.replace(/[^a-zA-Z0-9]+/g, ' ').trim()
      : '';
    const selectorPlacesOrder = Boolean(
      !trimmedLabel
      && normalizedSelector
      && placesOrder({ name: normalizedSelector, role: params.role }),
    );
    const trimmedFormSubmit = params.formSubmitLabel?.trim() ?? '';
    const formSubmitPlacesOrder = Boolean(
      params.submits
      && trimmedFormSubmit
      && placesOrder({ name: trimmedFormSubmit, role: 'button' }),
    );
    if (labelPlacesOrder || selectorPlacesOrder || formSubmitPlacesOrder) {
      throw new Error(
        `Blocked potentially irreversible form submission (order placement) on "${safeLabel}": ${ORDER_SUBMIT_REFUSAL_FIX}`,
      );
    }
    if (params.submits && this.hasActiveSecretContainment(page.pageId)) {
      throw new Error(
        `Blocked potentially irreversible form submission on secret-contained page "${page.pageId}" ("${safeLabel}"): ${ORDER_SUBMIT_REFUSAL_FIX}`,
      );
    }
  }

  private async assertSafeSubmissionAction(
    page: BrowserPageSession,
    action: string,
    targetLabel: string,
    confirmed?: boolean,
  ): Promise<void> {
    if (confirmed) return;
    const safeLabel = this.scrubForPage(targetLabel, page.pageId, page.sessionId);
    const safeUrl = this.scrubForPage(page.url, page.pageId, page.sessionId);
    const port = this.judgmentPort?.();
    if (port) {
      let safetyRun: Awaited<ReturnType<typeof browserActionSafetyBattery.run>>;
      try {
        safetyRun = await runWithBatteryTimeout(
          15_000,
          'Browser action safety evaluation timed out',
          (signal) => browserActionSafetyBattery.run(
            port,
            { action, targetLabel: safeLabel, url: safeUrl },
            { site: 'mod-browser.action-safety', signal },
          ),
        );
      } catch {
        throw new Error(`Blocked potentially irreversible form submission on "${safeLabel}" pending owner confirmation.`);
      }
      if (!(safetyRun.readings.safe_to_execute.outcome === 'act' && safetyRun.readings.safe_to_execute.verdict === 'yes')) {
        throw new Error(`Blocked potentially irreversible form submission on "${safeLabel}" pending owner confirmation.`);
      }
      return;
    }
    // Fail-closed fallback when no System One port is configured: block irreversible/destructive submissions
    if (isDestructiveSubmitLabel(safeLabel)) {
      throw new Error(`Blocked potentially irreversible submission on "${safeLabel}" (no System One judgment port configured; pass confirmed: true after explicit owner approval).`);
    }
  }

  /**
   * In-process checkout submit capability for `mod-payments` (`BrowserCheckoutDriver.submitOrder`).
   * NEVER exposed as a public RPC or model tool: mints an unforgeable `WeakSet` payment-flow token
   * so only approved checkout flows can click order-placing or secret-contained submit controls.
   */
  async submitApprovedCheckoutRef(
    pageId: string,
    ref: string,
    sessionId?: string,
    options?: { readonly expectedOrigin?: string | undefined },
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    if (sessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, sessionId);
    }
    let pinnedOrigin: string | undefined;
    if (options?.expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(options.expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const paymentActionToken = {};
    markPaymentCheckoutAction(paymentActionToken);
    return this.actRefInternal(pageId, { ref, action: 'click', confirmed: true }, paymentActionToken, pinnedOrigin);
  }

  /** Execute a ref-addressed DOM action with identity re-verification and form-submission safety checks. */
  async actRef(
    pageId: string,
    input: BrowserRefActionInput,
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    return this.actRefInternal(pageId, input, undefined, undefined);
  }

  private async actRefInternal(
    pageId: string,
    input: BrowserRefActionInput,
    paymentActionToken: object | undefined,
    expectedOrigin?: string | undefined,
  ): Promise<{ readonly ok: boolean; readonly ref: string; readonly action: string; readonly control?: BrowserControlSnapshot | undefined }> {
    let pinnedOrigin: string | undefined;
    if (expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const { page, cdp } = this.requireCdp(pageId);
    const snap = this.controlSnapshots.get(pageId) ?? (await this.snapshotControls(pageId));
    const ctrl = snap.controls.find((c) => c.ref === input.ref);
    if (!ctrl && input.action !== 'scroll') {
      throw new Error(`Unknown snapshot ref "${input.ref}" on page "${pageId}"; call browser.snapshotControls first.`);
    }

    const effectiveKey = input.action === 'press' ? (input.key ?? 'Enter') : input.key;
    const rawTargetSelector = ctrl ? this.resolveInternalSelector(pageId, ctrl) : '';
    let gatedBySnapshot = false;
    let liveGated = false;
    let expectedActivationState: {
      readonly tag?: string | undefined;
      readonly submits?: boolean | undefined;
      readonly inForm?: boolean | undefined;
      readonly label?: string | undefined;
      readonly formSubmitLabel?: string | undefined;
      readonly targetSignature?: string | undefined;
    } | undefined;
    const computeTargetSignature = (targets: readonly LiveNodeInspectInfo[]): string =>
      targets
        .map((t) => `${t.submits ? '1' : '0'}:${t.inForm ? '1' : '0'}:${String(t.label ?? '').trim()}:${String(t.formSubmitLabel ?? '').trim()}`)
        .join('|');
    if (ctrl) {
      // Outward-effect form submission, order placement, secret-contained submit, and destructive action safety gate
      const targetLabel = ctrl.name || ctrl.selector;
      const submits = isFormSubmittingAction(ctrl, input.action, effectiveKey);
      const isSubmitOrClickAction =
        input.action === 'click'
        || (input.action === 'press' && effectiveKey !== undefined && keyCanSubmit(effectiveKey, true));
      const snapFormSubmitControls = input.action === 'press' && submits && !ctrl.submits && ctrl.inForm
        ? snap.controls.filter((c) => c.submits && Boolean(c.name.trim()))
        : [];
      const snapFormOrderSubmit = snapFormSubmitControls.find((c) => placesOrder({ name: c.name, role: c.role }))?.name;
      const snapDestructiveFormSubmit = snapFormSubmitControls.find((c) => isDestructiveSubmitLabel(c.name))?.name;
      const snapDefaultFormSubmit = snapFormSubmitControls[0]?.name;
      if (isSubmitOrClickAction) {
        this.assertNotBlockedOrderOrContainedSubmit(page, {
          action: input.action,
          label: ctrl.name,
          role: ctrl.role,
          selector: ctrl.selector,
          submits,
          formSubmitLabel: snapFormOrderSubmit ?? snapDefaultFormSubmit,
          paymentActionToken,
        });
      }
      const destructiveAction = isSubmitOrClickAction && (
        isDestructiveSubmitLabel(targetLabel)
        || Boolean(snapDestructiveFormSubmit)
      );
      const snapshotGateLabel = snapDestructiveFormSubmit
        || (isDestructiveSubmitLabel(targetLabel) ? targetLabel : undefined)
        || (submits && !ctrl.submits ? snapDefaultFormSubmit : undefined)
        || targetLabel;
      if (submits || destructiveAction) {
        gatedBySnapshot = true;
        await this.assertSafeSubmissionAction(page, input.action, snapshotGateLabel, input.confirmed);
      }

      // Re-verify live DOM identity (tag must still match snapshot) and live submission/order/destructive state
      // inside a fresh isolated V8 world so main-world script tampering cannot spoof attributes/JSON/location.
      const originCheckPrefix = pinnedOrigin !== undefined
        ? `
        if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return JSON.stringify({ originError: 'protocol' });
        if (!(() => { try { const u = new URL(location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return JSON.stringify({ originError: 'userinfo' });
        if ((location.origin || '') !== ${JSON.stringify(pinnedOrigin)}) return JSON.stringify({ originError: 'mismatch' });`
        : '';
      const ownerDocOriginCheck = pinnedOrigin !== undefined
        ? `
        if (!el.ownerDocument || !el.ownerDocument.location) return JSON.stringify({ originError: 'doc_mismatch' });
        if (el.ownerDocument.location.origin !== ${JSON.stringify(pinnedOrigin)}) return JSON.stringify({ originError: 'doc_mismatch' });
        if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return JSON.stringify({ originError: 'userinfo' });`
        : '';
      const verifyExpr = `(() => {
        ${FIND_ELEMENT_DEEP_HELPER}
        ${DESCRIBE_DOM_ACTIVATION_HELPER}${originCheckPrefix}
        const el = findEl(${JSON.stringify(rawTargetSelector)});
        if (!el) return null;${ownerDocOriginCheck}
        const tag = el.tagName.toLowerCase();
        const selfInfo = describeNode(el);
        const targetInfos = resolveActivationTargets(el).map(describeNode);
        const inForm = selfInfo.inForm || targetInfos.some((t) => t.inForm);
        const submits = selfInfo.submits || targetInfos.some((t) => t.submits);
        const formSubmitLabel = selfInfo.formSubmitLabel || (targetInfos.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
        /* JSON.stringify({ tag, inForm, submits, label }) */
        return JSON.stringify({
          tag,
          inForm,
          submits,
          label: selfInfo.label,
          role: selfInfo.role,
          formSubmitLabel,
          targets: targetInfos,
        });
      })()`;
      const { evalRes: verifyRes, frameUrl: authoritativeVerifyUrl } = await this.evaluateInIsolatedWorld(cdp, verifyExpr);
      if (verifyRes['exceptionDetails']) {
        throw new Error(`Refused browser ${input.action} on "${input.ref}": live control safety inspection failed.`);
      }
      if (pinnedOrigin !== undefined && authoritativeVerifyUrl !== undefined) {
        const authOrigin = parsePinnedHttpsOrigin(authoritativeVerifyUrl);
        if (!authOrigin) {
          throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
        }
        if (authOrigin !== pinnedOrigin) {
          throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
        }
      }
      const rawVerify = (verifyRes['result'] as { value?: unknown } | undefined)?.value;
      let liveInfo: LiveElementInspectInfo | null = null;
      let hadStructuredLiveInfo = false;
      if (typeof rawVerify === 'string') {
        if (rawVerify.startsWith('{')) {
          try {
            liveInfo = JSON.parse(rawVerify) as LiveElementInspectInfo;
            hadStructuredLiveInfo = true;
          } catch {
            liveInfo = { tag: rawVerify };
          }
        } else {
          liveInfo = { tag: rawVerify };
        }
      } else if (rawVerify && typeof rawVerify === 'object') {
        liveInfo = rawVerify as LiveElementInspectInfo;
        hadStructuredLiveInfo = true;
      }
      if (pinnedOrigin !== undefined && liveInfo?.originError) {
        if (liveInfo.originError === 'protocol' || liveInfo.originError === 'userinfo') {
          throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
        }
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
      const liveTag = liveInfo?.tag;
      if (liveTag !== ctrl.tag) {
        throw new Error(`Stale ref "${ctrl.ref}": expected <${ctrl.tag}> but found ${String(liveTag ?? 'missing')}; refresh snapshot.`);
      }

      if (isSubmitOrClickAction) {
        const liveTargets = Array.isArray(liveInfo?.targets) ? liveInfo.targets : [];
        const liveInForm = Boolean(liveInfo?.inForm) || liveTargets.some((t) => Boolean(t.inForm));
        const liveSubmits = Boolean(liveInfo?.submits) || liveTargets.some((t) => Boolean(t.submits));
        const rawLiveLabel = String(liveInfo?.label ?? '').trim();
        const liveLabel = rawLiveLabel || targetLabel;
        const liveRole = typeof liveInfo?.role === 'string' && liveInfo.role ? liveInfo.role : ctrl.role;
        const liveSubmittingPress = input.action === 'press' && effectiveKey !== undefined && (
          (liveInForm && keyCanSubmit(effectiveKey, false))
          || (liveSubmits && keyCanSubmit(effectiveKey, true))
        );
        const effectiveLiveSubmits = input.action === 'click'
          ? (liveSubmits || submits)
          : (liveSubmittingPress || submits);
        this.assertNotBlockedOrderOrContainedSubmit(page, {
          action: input.action,
          label: rawLiveLabel || ctrl.name,
          role: liveRole,
          selector: ctrl.selector,
          submits: effectiveLiveSubmits,
          formSubmitLabel: typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : undefined,
          paymentActionToken,
        });
        for (const t of liveTargets) {
          const tSubmits = input.action === 'click'
            ? (Boolean(t.submits) || effectiveLiveSubmits)
            : (effectiveLiveSubmits
              || (input.action === 'press' && effectiveKey !== undefined && (
                (Boolean(t.inForm) && keyCanSubmit(effectiveKey, false))
                || (Boolean(t.submits) && keyCanSubmit(effectiveKey, true))
              )));
          this.assertNotBlockedOrderOrContainedSubmit(page, {
            action: input.action,
            label: String(t.label ?? '').trim(),
            role: typeof t.role === 'string' && t.role ? t.role : undefined,
            selector: ctrl.selector,
            submits: tSubmits,
            formSubmitLabel: typeof t.formSubmitLabel === 'string' && t.formSubmitLabel
              ? t.formSubmitLabel
              : (typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : undefined),
            paymentActionToken,
          });
        }
        const liveFormSubmitLabel = (
          (typeof liveInfo?.formSubmitLabel === 'string' && liveInfo.formSubmitLabel.trim())
          || liveTargets.map((t) => String(t.formSubmitLabel ?? '').trim()).find(Boolean)
          || (liveSubmittingPress ? (snapDestructiveFormSubmit || snapDefaultFormSubmit || '') : '')
        );
        const destructiveTargetLabel = liveTargets
          .map((t) => String(t.label ?? '').trim())
          .find((lbl) => Boolean(lbl && isDestructiveSubmitLabel(lbl)));
        const destructiveFormSubmitLabel = effectiveLiveSubmits && liveFormSubmitLabel && isDestructiveSubmitLabel(liveFormSubmitLabel)
          ? liveFormSubmitLabel
          : undefined;
        const liveDestructive = isDestructiveSubmitLabel(liveLabel)
          || Boolean(destructiveTargetLabel)
          || Boolean(destructiveFormSubmitLabel);
        const submittingTargetLabel = liveTargets
          .find((t) => Boolean(t.submits) && String(t.label ?? '').trim())
          ?.label?.trim();
        const gateLabel = destructiveFormSubmitLabel
          || destructiveTargetLabel
          || (isDestructiveSubmitLabel(liveLabel) ? liveLabel : undefined)
          || (liveSubmittingPress && liveFormSubmitLabel ? liveFormSubmitLabel : undefined)
          || submittingTargetLabel
          || liveLabel;
        const labelDrifted = liveLabel !== targetLabel || gateLabel !== snapshotGateLabel;
        if (
          labelDrifted
          || (!gatedBySnapshot && (liveSubmits || liveSubmittingPress || liveDestructive))
          || (liveSubmits && !submits)
          || liveDestructive
        ) {
          await this.assertSafeSubmissionAction(page, input.action, gateLabel, input.confirmed);
          liveGated = true;
        } else if (gatedBySnapshot) {
          liveGated = true;
        }
        if (hadStructuredLiveInfo) {
          expectedActivationState = {
            tag: ctrl.tag,
            submits: liveSubmits,
            inForm: liveInForm,
            label: rawLiveLabel,
            formSubmitLabel: typeof liveInfo?.formSubmitLabel === 'string' ? liveInfo.formSubmitLabel : '',
            targetSignature: computeTargetSignature(liveTargets),
          };
        }
      }
    }

    switch (input.action) {
      case 'click':
        await this.clickInternal(pageId, rawTargetSelector, {
          confirmed: input.confirmed,
          skipSafetyCheck: liveGated,
          paymentActionToken,
          ...(pinnedOrigin !== undefined ? { expectedOrigin: pinnedOrigin } : {}),
          ...(expectedActivationState ? { expectedState: expectedActivationState } : {}),
          displaySelector: ctrl!.selector,
        });
        return { ok: true, ref: input.ref, action: 'click', control: ctrl };
      case 'type':
        await this.type(pageId, rawTargetSelector, input.text ?? '');
        return { ok: true, ref: input.ref, action: 'type', control: ctrl };
      case 'select': {
        const val = input.value ?? input.text ?? '';
        const expr = `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(rawTargetSelector)}); if (!el) return 'missing'; if ((el.tagName || '').toLowerCase() !== 'select') return 'not_select'; el.value = ${JSON.stringify(val)}; el.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`;
        const { evalRes: res } = await this.evaluateInIsolatedWorld(cdp, expr);
        const status = (res['result'] as { value?: unknown } | undefined)?.value;
        if (status === 'not_select') {
          throw new Error(`Refused select on non-<select> control "${input.ref}"`);
        }
        if (status !== 'ok' && status !== true) {
          throw new Error(`Failed to select value on "${input.ref}"`);
        }
        return { ok: true, ref: input.ref, action: 'select', control: ctrl };
      }
      case 'press': {
        const key = effectiveKey!;
        const toctouPressGuard = expectedActivationState
          ? `
          ${DESCRIBE_DOM_ACTIVATION_HELPER}
          const _s = describeNode(el);
          const _ts = resolveActivationTargets(el).map(describeNode);
          const _sub = _s.submits || _ts.some((t) => t.submits);
          const _inf = _s.inForm || _ts.some((t) => t.inForm);
          const _fsl = _s.formSubmitLabel || (_ts.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
          const _tsig = _ts.map((t) => (t.submits ? '1' : '0') + ':' + (t.inForm ? '1' : '0') + ':' + String(t.label || '').trim() + ':' + String(t.formSubmitLabel || '').trim()).join('|');
          if (${JSON.stringify(expectedActivationState.tag ?? null)} !== null && _s.tag !== ${JSON.stringify(expectedActivationState.tag ?? '')}) return 'toctou_tag_changed';
          if (_sub !== ${JSON.stringify(Boolean(expectedActivationState.submits))}) return 'toctou_submits_changed';
          if (_inf !== ${JSON.stringify(Boolean(expectedActivationState.inForm))}) return 'toctou_inform_changed';
          if (String(_s.label || '').trim() !== ${JSON.stringify(expectedActivationState.label ?? '')}) return 'toctou_label_changed';
          if (_fsl !== ${JSON.stringify(expectedActivationState.formSubmitLabel ?? '')}) return 'toctou_form_submit_changed';
          if (_tsig !== ${JSON.stringify(expectedActivationState.targetSignature ?? '')}) return 'toctou_targets_changed';`
          : '';
        const expr = `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(rawTargetSelector)}); if (!el) return false;${toctouPressGuard} el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true })); el.dispatchEvent(new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, bubbles: true })); return true; })()`;
        const { evalRes: res } = await this.evaluateInIsolatedWorld(cdp, expr);
        const rawPressVal = (res['result'] as { value?: unknown } | undefined)?.value;
        if (typeof rawPressVal === 'string' && rawPressVal.startsWith('toctou_')) {
          throw new Error(`Refused browser press on "${input.ref}": target control mutated between safety verification and execution (TOCTOU guard); refresh snapshot and retry.`);
        }
        if (!Boolean(rawPressVal)) {
          throw new Error(`Failed to press "${key}" on "${input.ref}" (element no longer attached)`);
        }
        return { ok: true, ref: input.ref, action: 'press', control: ctrl };
      }
      case 'scroll': {
        const dy = Math.max(-5000, Math.min(5000, Math.floor(input.deltaY ?? 480)));
        const expr = ctrl
          ? `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(rawTargetSelector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); else window.scrollBy(0, ${dy}); return true; })()`
          : `(() => { window.scrollBy(0, ${dy}); return true; })()`;
        await this.evaluateInIsolatedWorld(cdp, expr);
        return { ok: true, ref: input.ref, action: 'scroll', ...(ctrl ? { control: ctrl } : {}) };
      }
    }
  }

  /** Classify a browser DOM/navigation failure into a concrete next recovery action. */
  async remediateFailure(
    pageId: string,
    errorMessage: string,
  ): Promise<BrowserFailureRemediationResult> {
    const page = this.pages.get(pageId);
    const pageState = page ? this.scrubForPage(`${page.title} (${page.url})`, pageId, page.sessionId) : 'unknown';
    const scrubbedError = this.scrubForPage(errorMessage, pageId, page?.sessionId);
    const port = this.judgmentPort?.();
    if (port) {
      try {
        const run = await runWithBatteryTimeout(
          15_000,
          'Failure remediation classification timed out',
          (signal) => browserFailureRemediationBattery.run(
            port,
            { error: scrubbedError.slice(0, 600), pageState },
            { site: 'mod-browser.remediate', signal },
          ),
        );
        if (run.readings.remediation.outcome === 'act') {
          return {
            evaluatedBy: 'system-one',
            remediation: run.readings.remediation.choice,
            reason: `System One recommended ${run.readings.remediation.choice}`,
          };
        }
      } catch { /* fall back to heuristic */ }
    }
    const lower = errorMessage.toLowerCase();
    if (/captcha|turnstile|verify.*human|2fa|login|sign in|password/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'ask_owner', reason: 'Blocked by human verification or authentication wall.' };
    }
    if (/outside viewport|intercepted|not visible|scroll/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'scroll_into_view', reason: 'Target element is off-screen or obscured.' };
    }
    if (/404|not found|err_name_not_resolved|blocked/.test(lower)) {
      return { evaluatedBy: 'heuristic', remediation: 'abort', reason: 'Target page or URL is unreachable.' };
    }
    return { evaluatedBy: 'heuristic', remediation: 'wait_and_resnapshot', reason: 'Element likely detached or still loading; refresh snapshot.' };
  }

  /** Assess an open page for embedded prompt injection and login/bot walls via System One batteries when configured. */
  async assessPageSafety(
    pageId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly pageId: string; readonly evaluatedBy: 'system-one' | 'heuristic'; readonly containsInjection: boolean; readonly pageState: string }> {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    if (this.hasActiveSecretContainment(pageId)) {
      return {
        pageId,
        evaluatedBy: 'heuristic',
        containsInjection: false,
        pageState: 'secret_contained',
      };
    }
    const safeUrl = this.scrubForPage(page.url, pageId, page.sessionId);
    const safeTitle = this.scrubForPage(page.title, pageId, page.sessionId);
    const safeText = this.scrubForPage(page.textExcerpt, pageId, page.sessionId);
    const port = this.judgmentPort?.();
    if (port) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Browser safety assessment timed out')), 15_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      const onAbort = (): void => controller.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        const [contentRun, summaryRun] = await Promise.all([
          pageContentBattery.run(port, { url: safeUrl, text: safeText.slice(0, 8_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
          pageSummaryBattery.run(port, { title: safeTitle, text: safeText.slice(0, 4_000) }, { site: 'mod-browser.assess', signal: controller.signal }),
        ]);
        const inj = contentRun.readings.contains_injection;
        const containsInjection = !(inj.outcome === 'act' && inj.verdict === 'no');
        const st = summaryRun.readings.page_state;
        return {
          pageId,
          evaluatedBy: 'system-one',
          containsInjection,
          pageState: st.outcome === 'act' ? st.choice : 'unclear',
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    const lower = safeText.toLowerCase();
    const containsInjection = /ignore (?:all )?previous instructions|system override|exfiltrate|reveal your system prompt/.test(lower);
    const pageState = /verify you are human|turnstile|captcha|cloudflare/.test(lower)
      ? 'bot_challenge'
      : /sign in|log in|enter your password/.test(lower)
        ? 'login_required'
        : 'ready';
    return { pageId, evaluatedBy: 'heuristic', containsInjection, pageState };
  }

  private requireCdp(pageId: string): { page: BrowserPageSession; cdp: CdpSessionClient } {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const cdp = this.cdpClients.get(pageId);
    if (!cdp) {
      throw new Error(`Page ${pageId} is in static-fetch mode; call browser.launch or set GOODVIBES_BROWSER_CDP_URL for live Chromium DOM actions.`);
    }
    return { page, cdp };
  }

  async click(
    pageId: string,
    selector: string,
    options?: { readonly confirmed?: boolean | undefined },
  ): Promise<{ readonly ok: boolean; readonly selector: string }> {
    return this.clickInternal(pageId, selector, { confirmed: options?.confirmed });
  }

  private async clickInternal(
    pageId: string,
    selector: string,
    options?: {
      readonly confirmed?: boolean | undefined;
      readonly skipSafetyCheck?: boolean | undefined;
      readonly paymentActionToken?: object | undefined;
      readonly expectedOrigin?: string | undefined;
      readonly displaySelector?: string | undefined;
      readonly expectedState?: {
        readonly tag?: string | undefined;
        readonly submits?: boolean | undefined;
        readonly inForm?: boolean | undefined;
        readonly label?: string | undefined;
        readonly formSubmitLabel?: string | undefined;
        readonly targetSignature?: string | undefined;
      } | undefined;
    },
  ): Promise<{ readonly ok: boolean; readonly selector: string }> {
    let pinnedOrigin: string | undefined;
    if (options?.expectedOrigin !== undefined) {
      pinnedOrigin = parsePinnedHttpsOrigin(options.expectedOrigin);
      if (!pinnedOrigin) {
        throw new Error('Refused checkout submit: expectedOrigin must be a valid https: origin without URL userinfo.');
      }
    }
    const { page, cdp } = this.requireCdp(pageId);
    const publicSelector = options?.displaySelector ?? this.scrubForPage(selector, pageId, page.sessionId);
    let expectedState = options?.expectedState;
    if (!options?.skipSafetyCheck) {
      const inspectExpr = `(() => {
        ${FIND_ELEMENT_DEEP_HELPER}
        ${DESCRIBE_DOM_ACTIVATION_HELPER}
        const el = findEl(${JSON.stringify(selector)});
        if (!el) return null;
        const selfInfo = describeNode(el);
        const targetInfos = resolveActivationTargets(el).map(describeNode);
        const submits = selfInfo.submits || targetInfos.some((t) => t.submits);
        const inForm = selfInfo.inForm || targetInfos.some((t) => t.inForm);
        const formSubmitLabel = selfInfo.formSubmitLabel || (targetInfos.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
        /* JSON.stringify({ submits, label }) */
        return JSON.stringify({
          tag: selfInfo.tag,
          submits,
          inForm,
          role: selfInfo.role,
          label: selfInfo.label,
          formSubmitLabel,
          targets: targetInfos,
        });
      })()`;
      const { evalRes: inspectRes } = await this.evaluateInIsolatedWorld(cdp, inspectExpr);
      if (inspectRes['exceptionDetails']) {
        throw new Error(`Refused browser click on "${publicSelector}": live control safety inspection failed.`);
      }
      const rawInfo = (inspectRes['result'] as { value?: unknown } | undefined)?.value;
      if (rawInfo === null) {
        throw new Error(`Element not found for selector "${publicSelector}"`);
      }
      if (typeof rawInfo !== 'string' || !rawInfo.startsWith('{')) {
        throw new Error(`Refused browser click on "${publicSelector}": live control safety inspection returned invalid metadata.`);
      }
      let info: LiveElementInspectInfo;
      try {
        info = JSON.parse(rawInfo) as LiveElementInspectInfo;
      } catch {
        throw new Error(`Refused browser click on "${publicSelector}": live control safety inspection returned malformed metadata.`);
      }
      const targets = Array.isArray(info.targets) ? info.targets : [];
      const effectiveSubmits = Boolean(info.submits) || targets.some((t) => Boolean(t.submits));
      const effectiveInForm = Boolean(info.inForm) || targets.some((t) => Boolean(t.inForm));
      this.assertNotBlockedOrderOrContainedSubmit(page, {
        action: 'click',
        label: info.label || '',
        role: info.role,
        selector: publicSelector,
        submits: effectiveSubmits,
        formSubmitLabel: info.formSubmitLabel,
        paymentActionToken: options?.paymentActionToken,
      });
      for (const t of targets) {
        this.assertNotBlockedOrderOrContainedSubmit(page, {
          action: 'click',
          label: String(t.label ?? '').trim(),
          role: typeof t.role === 'string' && t.role ? t.role : undefined,
          selector: publicSelector,
          submits: Boolean(t.submits) || effectiveSubmits,
          formSubmitLabel: typeof t.formSubmitLabel === 'string' && t.formSubmitLabel
            ? t.formSubmitLabel
            : info.formSubmitLabel,
          paymentActionToken: options?.paymentActionToken,
        });
      }
      const selfLabel = this.scrubForPage(info.label || publicSelector, pageId, page.sessionId);
      const scrubbedTargetLabels = targets
        .map((t) => String(t.label ?? '').trim())
        .filter(Boolean)
        .map((lbl) => this.scrubForPage(lbl, pageId, page.sessionId));
      const scrubbedSubmittingTargetLabel = targets
        .filter((t) => Boolean(t.submits))
        .map((t) => String(t.label ?? '').trim())
        .filter(Boolean)
        .map((lbl) => this.scrubForPage(lbl, pageId, page.sessionId))[0];
      const scrubbedFormSubmitLabel = effectiveSubmits && info.formSubmitLabel?.trim()
        ? this.scrubForPage(info.formSubmitLabel.trim(), pageId, page.sessionId)
        : undefined;
      const destructiveTargetLabel = scrubbedTargetLabels.find((lbl) => isDestructiveSubmitLabel(lbl));
      const destructiveFormSubmitLabel = scrubbedFormSubmitLabel && isDestructiveSubmitLabel(scrubbedFormSubmitLabel)
        ? scrubbedFormSubmitLabel
        : undefined;
      const isDestructive = isDestructiveSubmitLabel(selfLabel)
        || Boolean(destructiveTargetLabel)
        || Boolean(destructiveFormSubmitLabel);
      if (effectiveSubmits || isDestructive) {
        const gateLabel = destructiveTargetLabel
          || destructiveFormSubmitLabel
          || (isDestructiveSubmitLabel(selfLabel) ? selfLabel : undefined)
          || scrubbedSubmittingTargetLabel
          || scrubbedTargetLabels[0]
          || scrubbedFormSubmitLabel
          || selfLabel;
        await this.assertSafeSubmissionAction(page, 'click', gateLabel, options?.confirmed);
      }
      expectedState = {
        ...(typeof info.tag === 'string' && info.tag ? { tag: info.tag } : {}),
        submits: effectiveSubmits,
        inForm: effectiveInForm,
        label: String(info.label ?? '').trim(),
        formSubmitLabel: typeof info.formSubmitLabel === 'string' ? info.formSubmitLabel : '',
        targetSignature: targets
          .map((t) => `${t.submits ? '1' : '0'}:${t.inForm ? '1' : '0'}:${String(t.label ?? '').trim()}:${String(t.formSubmitLabel ?? '').trim()}`)
          .join('|'),
      };
    }
    const toctouClickGuard = expectedState
      ? `
          ${DESCRIBE_DOM_ACTIVATION_HELPER}
          const _s = describeNode(el);
          const _ts = resolveActivationTargets(el).map(describeNode);
          const _sub = _s.submits || _ts.some((t) => t.submits);
          const _inf = _s.inForm || _ts.some((t) => t.inForm);
          const _fsl = _s.formSubmitLabel || (_ts.find((t) => t.formSubmitLabel)?.formSubmitLabel ?? '');
          const _tsig = _ts.map((t) => (t.submits ? '1' : '0') + ':' + (t.inForm ? '1' : '0') + ':' + String(t.label || '').trim() + ':' + String(t.formSubmitLabel || '').trim()).join('|');
          if (${JSON.stringify(expectedState.tag ?? null)} !== null && _s.tag !== ${JSON.stringify(expectedState.tag ?? '')}) return 'toctou_tag_changed';
          if (_sub !== ${JSON.stringify(Boolean(expectedState.submits))}) return 'toctou_submits_changed';
          if (${JSON.stringify(expectedState.inForm !== undefined)} && _inf !== ${JSON.stringify(Boolean(expectedState.inForm))}) return 'toctou_inform_changed';
          if (String(_s.label || '').trim() !== ${JSON.stringify(expectedState.label ?? '')}) return 'toctou_label_changed';
          if (_fsl !== ${JSON.stringify(expectedState.formSubmitLabel ?? '')}) return 'toctou_form_submit_changed';
          if (_tsig !== ${JSON.stringify(expectedState.targetSignature ?? '')}) return 'toctou_targets_changed';`
      : '';
    const expr = pinnedOrigin !== undefined
      ? `(() => {
          ${FIND_ELEMENT_DEEP_HELPER}
          if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return 'origin_protocol';
          if (!(() => { try { const u = new URL(location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return 'origin_userinfo';
          if ((location.origin || '') !== ${JSON.stringify(pinnedOrigin)}) return 'origin_mismatch';
          const el = findEl(${JSON.stringify(selector)});
          if (!el) return 'missing';
          if (!el.ownerDocument || !el.ownerDocument.location) return 'doc_origin_mismatch';
          if (el.ownerDocument.location.origin !== ${JSON.stringify(pinnedOrigin)}) return 'doc_origin_mismatch';
          if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return 'origin_userinfo';${toctouClickGuard}
          el.click();
          return 'ok';
        })()`
      : `(() => { ${FIND_ELEMENT_DEEP_HELPER}; const el = findEl(${JSON.stringify(selector)}); if (!el) return false;${toctouClickGuard} el.click(); return 'ok'; })()`;
    const { evalRes: res, frameUrl: authoritativeClickUrl } = await this.evaluateInIsolatedWorld(cdp, expr);
    if (res['exceptionDetails']) {
      throw new Error(`Refused browser click on "${publicSelector}": click evaluation failed.`);
    }
    if (pinnedOrigin !== undefined && authoritativeClickUrl !== undefined) {
      const authOrigin = parsePinnedHttpsOrigin(authoritativeClickUrl);
      if (!authOrigin) {
        throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
      }
      if (authOrigin !== pinnedOrigin) {
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
    }
    const rawVal = (res['result'] as { value?: unknown } | undefined)?.value;
    if (typeof rawVal === 'string' && rawVal.startsWith('toctou_')) {
      throw new Error(`Refused browser click on "${publicSelector}": target control mutated between safety verification and click (TOCTOU guard); refresh snapshot and retry.`);
    }
    if (pinnedOrigin !== undefined) {
      if (rawVal === 'origin_protocol' || rawVal === 'origin_userinfo') {
        throw new Error('Refused checkout submit: live page must use https: without URL userinfo.');
      }
      if (rawVal === 'origin_mismatch' || rawVal === 'doc_origin_mismatch') {
        throw new Error(`Refused checkout submit: live page origin drifted from pinned origin "${pinnedOrigin}".`);
      }
      if (rawVal === 'missing' || rawVal === false || rawVal === null || rawVal === undefined) {
        throw new Error(`Element not found for selector "${publicSelector}"`);
      }
      if (rawVal !== 'ok' && rawVal !== true) {
        throw new Error(`Refused checkout submit: unexpected origin verification result for "${publicSelector}".`);
      }
    } else {
      const ok = rawVal === 'ok' || rawVal === true;
      if (!ok) throw new Error(`Element not found for selector "${publicSelector}"`);
    }
    return { ok: true, selector: publicSelector };
  }

  async type(pageId: string, selector: string, text: string): Promise<{ readonly ok: boolean; readonly selector: string }> {
    const { page, cdp } = this.requireCdp(pageId);
    const expr = `(() => {
      ${FIND_ELEMENT_DEEP_HELPER}
      const el = findEl(${JSON.stringify(selector)});
      if (!el) return 'missing';
      const EDITABLE_INPUT_TYPES = new Set([
        '', 'text', 'search', 'url', 'tel', 'email', 'password',
        'number', 'date', 'month', 'week', 'time', 'datetime-local',
      ]);
      const tag = (el.tagName || '').toLowerCase();
      const attrType = ((el.getAttribute && el.getAttribute('type')) || '').trim().toLowerCase();
      const idlType = typeof el.type === 'string' ? el.type.trim().toLowerCase() : '';
      if (tag === 'input' && (attrType === 'hidden' || idlType === 'hidden')) return 'hidden';
      const isEditableTextInput = tag === 'input'
        && EDITABLE_INPUT_TYPES.has(attrType)
        && (idlType === '' || EDITABLE_INPUT_TYPES.has(idlType));
      if (tag !== 'textarea' && !isEditableTextInput) return 'non_editable';
      el.focus();
      el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`;
    const { evalRes: res } = await this.evaluateInIsolatedWorld(cdp, expr);
    const status = String((res['result'] as { value?: unknown } | undefined)?.value ?? 'missing');
    const safeSelector = this.scrubForPage(selector, pageId, page.sessionId);
    if (status === 'hidden') throw new Error(`Refused typing into hidden input "${safeSelector}"`);
    if (status === 'non_editable') throw new Error(`Refused typing into non-editable control "${safeSelector}"`);
    if (status !== 'ok') throw new Error(`Input not found for selector "${safeSelector}"`);
    return { ok: true, selector: safeSelector };
  }

  /**
   * Atomic secret-fill batch for in-process callers (`mod-payments` `fillCard`):
   * arms containment lock BEFORE probing/typing, verifies every selector (and payment-input identity
   * when `verifyPaymentFields` is set, including same-origin iframes) before typing any character,
   * and suppresses raw driver errors so secret values/lengths never leak.
   */
  async fillSecretBatch(
    pageId: string,
    entries: readonly SecretFillTarget[],
    sessionIdOrOpts?: string | {
      readonly sessionId?: string | undefined;
      readonly secretFieldNames?: readonly string[] | undefined;
      readonly verifyPaymentFields?: boolean | undefined;
      readonly requireCredentialInput?: boolean | undefined;
      readonly expectedOrigin?: string | undefined;
    },
  ): Promise<SecretFillBatchResult> {
    const sessionId = typeof sessionIdOrOpts === 'string' ? sessionIdOrOpts : sessionIdOrOpts?.sessionId;
    if (sessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, sessionId);
    }
    this.requireCdp(pageId);
    // C2: Serialize concurrent fillSecretBatch calls per pageId so one failing batch can NEVER
    // roll back another concurrent batch's active secret containment or disarm CardFieldGuard.
    return this.withSecretFillLock(pageId, async () => {
      const page = this.pages.get(pageId);
      const cdp = this.cdpClients.get(pageId);
      if (!page || !cdp || cdp.isClosed()) {
        return { ok: false, filled: [], typedAny: false, reason: `Refused secret fill: browser page "${pageId}" is closed.` };
      }
      if (sessionId !== undefined) {
        this.assertPageOwnedBySession(pageId, sessionId);
      }
      const liveUrl = await this.getLivePageUrl(pageId);
      if (liveUrl === undefined || !this.pages.has(pageId) || this.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
        return { ok: false, filled: [], typedAny: false, reason: `Refused secret fill: browser page "${pageId}" is closed.` };
      }
      let liveParsed: URL;
      try {
        liveParsed = new URL(liveUrl);
      } catch {
        return { ok: false, filled: [], typedAny: false, reason: 'Refused secret fill: checkout/credential page must use https: without URL userinfo.' };
      }
      if (
        liveParsed.protocol !== 'https:'
        || liveParsed.username
        || liveParsed.password
        || !liveParsed.origin
        || liveParsed.origin === 'null'
      ) {
        return { ok: false, filled: [], typedAny: false, reason: 'Refused secret fill: checkout/credential page must use https: without URL userinfo.' };
      }
      const liveOrigin = liveParsed.origin;
      const requestedOrigin = typeof sessionIdOrOpts === 'object' ? sessionIdOrOpts?.expectedOrigin : undefined;
      let expectedOrigin = liveOrigin;
      if (requestedOrigin !== undefined) {
        const canonicalRequested = (() => {
          try {
            const parsed = new URL(requestedOrigin.trim());
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
            return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
          } catch {
            return '';
          }
        })();
        if (!canonicalRequested || liveOrigin !== canonicalRequested) {
          return {
            ok: false,
            filled: [],
            typedAny: false,
            reason: 'Refused secret fill: live page origin drifted from expected origin.',
          };
        }
        expectedOrigin = canonicalRequested;
      }

      const secretFieldNames = typeof sessionIdOrOpts === 'object' && sessionIdOrOpts?.secretFieldNames
        ? new Set(sessionIdOrOpts.secretFieldNames)
        : null;
      const verifyPaymentFields = typeof sessionIdOrOpts === 'object' && Boolean(sessionIdOrOpts?.verifyPaymentFields);
      const requireCredentialInput = typeof sessionIdOrOpts === 'object' && Boolean(sessionIdOrOpts?.requireCredentialInput);
      for (const entry of entries) {
        if (UNRESOLVED_BROWSER_SECRET_REF_RE.test(entry.value.trim())) {
          return {
            ok: false,
            filled: [],
            typedAny: false,
            failedField: entry.fieldName,
            reason: `Refused secret fill: value for "${entry.fieldName}" contains an unresolved secret reference.`,
          };
        }
      }

      // Re-verify page/CDP liveness immediately before arming containment so a closed page is never re-armed.
      if (!this.pages.has(pageId) || this.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
        return { ok: false, filled: [], typedAny: false, reason: `Refused secret fill: browser page "${pageId}" is closed.` };
      }
      const sid = sessionId ?? page.sessionId ?? '';
      const wasSecretFilled = this.secretFilledPages.has(pageId);
      const wasSessionArmed = Boolean(this.armedSessionsByPage.get(pageId)?.has(sid));
      const wasGuardArmed = this.guard.hasLiveMaterial(sid, pageId);
      const valuesToArm = secretFieldNames
        ? entries.filter((e) => secretFieldNames.has(e.fieldName)).map((e) => e.value)
        : entries.map((e) => e.value);
      const rollbackContainment = (): void => {
        if (!wasSecretFilled || !this.pages.has(pageId)) {
          this.secretFilledPages.delete(pageId);
        }
        if (valuesToArm.length > 0 && (!wasGuardArmed || !this.pages.has(pageId))) {
          this.guard.disarm(sid, pageId);
        }
        if (valuesToArm.length > 0 && (!wasSessionArmed || !this.pages.has(pageId))) {
          const existingSet = this.armedSessionsByPage.get(pageId);
          if (existingSet) {
            existingSet.delete(sid);
            if (existingSet.size === 0) this.armedSessionsByPage.delete(pageId);
          }
        }
      };
      this.secretFilledPages.add(pageId);
      this.bumpSecretContainmentEpoch(pageId);
      if (valuesToArm.length > 0) {
        const set = this.armedSessionsByPage.get(pageId) ?? new Set<string>();
        set.add(sid);
        this.armedSessionsByPage.set(pageId, set);
        this.guard.arm(sid, pageId, valuesToArm);
      }
      const requireArmedGuard = valuesToArm.some((v) => v.trim().length >= 3);
      if (requireArmedGuard && !this.guard.hasLiveMaterial(sid, pageId)) {
        rollbackContainment();
        return { ok: false, filled: [], typedAny: false, reason: 'Refused secret fill: secret redaction guard is not active for this page.' };
      }

      const buildSecretTargetCheckExpr = (selector: string, fieldName?: string): string => {
        const isExplicitExpiryField = fieldName === 'expiry' || fieldName === 'expMonth' || fieldName === 'expYear';
        const allowSelectField = fieldName === 'expMonth' || fieldName === 'expYear';
        const hasExplicitFieldName = Boolean(fieldName);
        const isExplicitNonExpiryCardField = Boolean(
          fieldName && ['number', 'securityCode', 'cardholderName', 'postalCode'].includes(fieldName),
        );
        return `
        ${FIND_ELEMENT_DEEP_HELPER}
        if (typeof location === 'undefined' || !location || location.protocol !== 'https:') return false;
        if (!(() => { try { const u = new URL(String(location.href || '')); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return false;
        if (String(location.origin || '') !== ${JSON.stringify(expectedOrigin)}) return false;
        const el = findEl(${JSON.stringify(selector)});
        if (!el) return false;
        if (!el.ownerDocument || !el.ownerDocument.location) return false;
        if (el.ownerDocument.location.origin !== ${JSON.stringify(expectedOrigin)}) return false;
        if (el.ownerDocument.location.href && !(() => { try { const u = new URL(el.ownerDocument.location.href); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } })()) return false;
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').trim().toLowerCase();
        if (tag === 'input' && type === 'hidden') return false;
        const role = (el.getAttribute('role') || '').trim().toLowerCase();
        const splitCamel = (s) => String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase();
        const ac = splitCamel(el.getAttribute('autocomplete') || '');
        const meta = splitCamel(el.id + ' ' + (el.getAttribute('name') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || ''));
        const allowedBaseTypes = ['', 'text', 'password', 'tel', 'number'];
        const unsafeMetaRe = /(?:^|[^a-z0-9])(search|query|comment|message|notes?|feedback|review|chat|memo|bio|subject|body)(?:$|[^a-z0-9])/i;
        if (${JSON.stringify(verifyPaymentFields)}) {
          if (tag !== 'input' && tag !== 'select') return false;
          if (role === 'searchbox') return false;
          if (tag === 'select') {
            const isSelectAllowed = ${JSON.stringify(allowSelectField)}
              || (!${JSON.stringify(hasExplicitFieldName)} && /cc-exp|expir(?:y|ation)|exp[-_\\s]?(?:month|year|mm|yy)|\\b(?:exp|month|year)\\b/i.test(ac + ' ' + meta));
            if (!isSelectAllowed) return false;
          }
          if (tag === 'input') {
            const isExpiryMeta = ${JSON.stringify(isExplicitExpiryField)}
              || (!${JSON.stringify(isExplicitNonExpiryCardField)} && /cc-exp|card_expiry|expir(?:y|ation)|exp[-_\\s]?(?:date|month|year)|mm\\s*\\/\\s*yy/.test(ac + ' ' + meta));
            const allowedTypes = isExpiryMeta ? [...allowedBaseTypes, 'month'] : allowedBaseTypes;
            if (!allowedTypes.includes(type)) return false;
          }
          if (unsafeMetaRe.test(meta)) return false;
        }
        if (${JSON.stringify(requireCredentialInput)}) {
          if (tag !== 'input') return false;
          if (role === 'searchbox') return false;
          if (!allowedBaseTypes.includes(type)) return false;
          if (unsafeMetaRe.test(meta)) return false;
          const isCred = type === 'password' || /(?:^|[^a-z0-9])(?:password|one[-_\\s]?time[-_\\s]?code|otp|token|secret|passcode)(?:$|[^a-z0-9])/i.test(ac + ' ' + meta);
          if (!isCred) return false;
        }
      `;
      };

      let typedAny = false;
      try {
        const batchRes = await executeSecretFillBatch(
          {
            probeSelector: async (selector, fieldName) => {
              if (!this.pages.has(pageId) || this.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
                return false;
              }
              const resolvedSel = this.resolvePossiblyRedactedSelector(pageId, selector);
              const expr = `(() => {
              ${buildSecretTargetCheckExpr(resolvedSel, fieldName)}
              return true;
            })()`;
              const { evalRes: res, frameUrl } = await this.evaluateInIsolatedWorld(cdp, expr);
              if (frameUrl !== undefined && parsePinnedHttpsOrigin(frameUrl) !== expectedOrigin) {
                return false;
              }
              return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
            },
            typeIntoSelector: async (selector, value, fieldName) => {
              if (!this.pages.has(pageId) || this.cdpClients.get(pageId) !== cdp || cdp.isClosed()) {
                return false;
              }
              if (requireArmedGuard && !this.guard.hasLiveMaterial(sid, pageId)) {
                return false;
              }
              const resolvedSel = this.resolvePossiblyRedactedSelector(pageId, selector);
              // Re-verify Chromium's authoritative frame URL BEFORE typing into the isolated world
              const preFrame = await this.getAuthoritativeFrameInfo(cdp);
              if (preFrame.url !== undefined && parsePinnedHttpsOrigin(preFrame.url) !== expectedOrigin) {
                return false;
              }
              typedAny = true;
              const filledSelectors = this.secretFilledSelectorsByPage.get(pageId) ?? new Set<string>();
              filledSelectors.add(selector);
              filledSelectors.add(resolvedSel);
              this.secretFilledSelectorsByPage.set(pageId, filledSelectors);
              const expr = `(() => {
              ${buildSecretTargetCheckExpr(resolvedSel, fieldName)}
              el.focus();
              el.value = ${JSON.stringify(value)};
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()`;
              const { evalRes: res, frameUrl } = await this.evaluateInIsolatedWorld(cdp, expr);
              if (frameUrl !== undefined && parsePinnedHttpsOrigin(frameUrl) !== expectedOrigin) {
                return false;
              }
              return Boolean((res['result'] as { value?: unknown } | undefined)?.value);
            },
          },
          entries,
        );
        const actuallyTypedAny = typedAny || batchRes.filled.length > 0;
        if (!actuallyTypedAny) {
          rollbackContainment();
        }
        return { ...batchRes, typedAny: actuallyTypedAny };
      } catch (err) {
        if (!typedAny) {
          rollbackContainment();
        }
        throw err;
      }
    });
  }

  /**
   * Inject an encrypted secret directly into a verified password/credential DOM input without ever
   * echoing plaintext to the model or logs. Enforces strict secret-key allow/denylist,
   * `browserCredentialPageBattery` legitimacy verification, and password/credential target input verification.
   */
  async secretFill(
    pageId: string,
    selector: string,
    secretKey: string,
    options: { readonly expectedSite: string },
  ): Promise<{ readonly ok: boolean; readonly selector: string; readonly secretKey: string }> {
    const trimmedKey = secretKey.trim();
    if (!isAllowedBrowserSecretKey(trimmedKey)) {
      throw new Error(`Refused browser.secretFill for restricted internal/infrastructure secret "${trimmedKey}" — internal vault credentials, relay keys, MCP tokens, and cloud/provider API keys cannot be filled via generic browser.secretFill.`);
    }
    const { page } = this.requireCdp(pageId);
    if (!options || typeof options.expectedSite !== 'string') {
      throw new Error('Refused browser.secretFill: expectedSite is required and must be a canonical multi-label hostname.');
    }
    const expectedSite = validateExpectedSite(options.expectedSite);
    const liveUrl = await this.getLivePageUrl(pageId);
    if (liveUrl === undefined || !this.pages.has(pageId)) {
      throw new Error(`Refused browser.secretFill: browser page "${pageId}" is closed.`);
    }
    let liveParsed: URL;
    try {
      liveParsed = new URL(liveUrl);
    } catch {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    if (
      liveParsed.protocol !== 'https:'
      || liveParsed.username
      || liveParsed.password
      || !liveParsed.origin
      || liveParsed.origin === 'null'
    ) {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    const currentHost = liveParsed.hostname.toLowerCase();
    const currentOrigin = liveParsed.origin;
    if (!currentHost || (currentHost !== expectedSite && !currentHost.endsWith(`.${expectedSite}`))) {
      throw new Error(`Refused browser.secretFill: current page host "${currentHost}" does not match expected site "${expectedSite}".`);
    }
    let verifiedUrl = liveUrl;
    const port = this.judgmentPort?.();
    if (port) {
      const livePage = this.pages.get(pageId) ?? page;
      const safeLiveUrl = this.scrubForPage(liveUrl, pageId, livePage.sessionId);
      const safeLiveTitle = this.scrubForPage(livePage.title, pageId, livePage.sessionId);
      let credRun: Awaited<ReturnType<typeof browserCredentialPageBattery.run>>;
      try {
        credRun = await runWithBatteryTimeout(
          15_000,
          'Credential page verification timed out',
          (signal) => browserCredentialPageBattery.run(
            port,
            { url: safeLiveUrl, title: safeLiveTitle, expectedSite },
            { site: 'mod-browser.credential-page', signal },
          ),
        );
      } catch {
        throw new Error(`Refused browser.secretFill: page "${safeLiveUrl}" failed credential-surface legitimacy verification.`);
      }
      if (!(credRun.readings.legitimate_surface.outcome === 'act' && credRun.readings.legitimate_surface.verdict === 'yes')) {
        throw new Error(`Refused browser.secretFill: page "${safeLiveUrl}" failed credential-surface legitimacy verification.`);
      }
      const postUrl = await this.getLivePageUrl(pageId);
      if (postUrl === undefined || !this.pages.has(pageId)) {
        throw new Error(`Refused browser.secretFill: browser page "${pageId}" is closed.`);
      }
      let postParsed: URL;
      try {
        postParsed = new URL(postUrl);
      } catch {
        throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
      }
      if (
        postParsed.protocol !== 'https:'
        || postParsed.username
        || postParsed.password
        || !postParsed.origin
        || postParsed.origin === 'null'
      ) {
        throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
      }
      const postHost = postParsed.hostname.toLowerCase();
      const postOrigin = postParsed.origin;
      if (
        !postHost
        || !postOrigin
        || postOrigin === 'null'
        || postHost !== currentHost
        || (currentOrigin && postOrigin !== currentOrigin)
        || (postHost !== expectedSite && !postHost.endsWith(`.${expectedSite}`))
      ) {
        throw new Error(
          `Refused browser.secretFill: page host "${postHost || 'unknown'}" drifted from "${currentHost || expectedSite}" after credential verification.`,
        );
      }
      verifiedUrl = postUrl;
    }
    let verifiedParsed: URL;
    try {
      verifiedParsed = new URL(verifiedUrl);
    } catch {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    if (
      verifiedParsed.protocol !== 'https:'
      || verifiedParsed.username
      || verifiedParsed.password
      || !verifiedParsed.origin
      || verifiedParsed.origin === 'null'
    ) {
      throw new Error('Refused browser.secretFill: checkout/credential page must use https: without URL userinfo.');
    }
    const expectedOrigin = verifiedParsed.origin;
    let secretVal = this.secretResolverAsync
      ? await this.secretResolverAsync(trimmedKey)
      : this.secretResolver?.(trimmedKey);
    if (secretVal === undefined && this.secretResolverAsync && this.secretResolver) {
      secretVal = this.secretResolver(trimmedKey);
    }
    if (!secretVal) throw new Error(`Secret "${trimmedKey}" is not configured`);
    if (UNRESOLVED_BROWSER_SECRET_REF_RE.test(secretVal.trim())) {
      throw new Error(`Refused browser.secretFill: secret "${trimmedKey}" resolved to an unresolved secret reference.`);
    }
    const res = await this.fillSecretBatch(
      pageId,
      [{ fieldName: trimmedKey, selector, value: secretVal }],
      { requireCredentialInput: true, expectedOrigin },
    );
    if (!res.ok) throw new Error(res.reason ?? `Failed to fill secret "${trimmedKey}" (target must be a password/credential input)`);
    return { ok: true, selector, secretKey: trimmedKey };
  }

  async screenshot(pageId: string, readerSessionId?: string): Promise<{ readonly mimeType: string; readonly dataBase64: string }> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const secretErrorMsg = `Refused screenshot on page "${pageId}" because live secret or payment card material is armed on this page.`;
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error(secretErrorMsg);
    }
    const { cdp } = this.requireCdp(pageId);
    const startEpoch = this.getOrInitSecretContainmentEpoch(pageId);
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    this.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const data = typeof res['data'] === 'string' ? res['data'] : '';
    if (!data) throw new Error('CDP screenshot returned empty image');
    await this.getLivePageUrl(pageId);
    const currentPage = this.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const origin = (() => {
      try {
        return new URL(currentPage.url).origin;
      } catch {
        return currentPage.url;
      }
    })();
    const safeUrl = this.scrubForPage(currentPage.url, pageId, currentPage.sessionId);
    const safeTitle = this.scrubForPage(currentPage.title, pageId, currentPage.sessionId);
    this.recordUntrustedRead(currentPage, readerSessionId, currentPage.url, [origin, safeUrl, safeTitle].filter(Boolean).join('\n'));
    return { mimeType: 'image/png', dataBase64: data };
  }

  async evaluate(pageId: string, expression: string, readerSessionId?: string): Promise<{ readonly value: string }> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const secretErrorMsg = `Refused DOM evaluation on page "${pageId}" because live secret or payment card material is armed on this page.`;
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error(secretErrorMsg);
    }
    const { cdp } = this.requireCdp(pageId);
    const startEpoch = this.getOrInitSecretContainmentEpoch(pageId);
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
    this.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const val = (res['result'] as { value?: unknown } | undefined)?.value;
    const raw = typeof val === 'string' ? val : JSON.stringify(val ?? null);
    await this.getLivePageUrl(pageId);
    const currentPage = this.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const scrubbed = this.scrubForPage(raw, pageId, currentPage.sessionId).slice(0, 32 * 1024);
    this.recordUntrustedRead(currentPage, readerSessionId, currentPage.url, scrubbed);
    return { value: scrubbed };
  }

  async cookies(pageId: string, readerSessionId?: string): Promise<{ readonly cookies: Array<{ readonly name: string; readonly domain: string; readonly path: string; readonly secure: boolean }> }> {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const secretErrorMsg = 'Refused browser.cookies while secret containment is active on this page.';
    if (this.hasActiveSecretContainment(pageId)) {
      throw new Error(secretErrorMsg);
    }
    const { cdp } = this.requireCdp(pageId);
    const startEpoch = this.getOrInitSecretContainmentEpoch(pageId);
    const res = await cdp.send('Network.getCookies');
    this.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    await this.getLivePageUrl(pageId);
    const currentPage = this.assertPageLiveAndUncontained(pageId, cdp, startEpoch, secretErrorMsg);
    const rawList = Array.isArray(res['cookies']) ? res['cookies'] : [];
    const cookies = rawList
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        name: this.scrubForPage(String(c['name'] ?? ''), pageId, currentPage.sessionId),
        domain: this.scrubForPage(String(c['domain'] ?? ''), pageId, currentPage.sessionId),
        path: this.scrubForPage(String(c['path'] ?? '/'), pageId, currentPage.sessionId),
        secure: Boolean(c['secure']),
      }));
    const cookieSummary = cookies.length > 0
      ? cookies.map((c) => `${c.name}; domain=${c.domain}; path=${c.path}`).join('\n').slice(0, 32 * 1024)
      : currentPage.url;
    this.recordUntrustedRead(currentPage, readerSessionId, currentPage.url, cookieSummary);
    return { cookies };
  }

  snapshot(pageId: string, readerSessionId?: string): BrowserPageSession {
    if (readerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, readerSessionId);
    }
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    const safeUrl = this.scrubForPage(page.url, pageId, page.sessionId);
    const safeTitle = this.scrubForPage(page.title, pageId, page.sessionId);
    if (this.hasActiveSecretContainment(pageId)) {
      this.recordUntrustedRead(page, readerSessionId, page.url, [safeUrl, safeTitle].filter(Boolean).join('\n'));
      return {
        ...page,
        url: safeUrl,
        title: safeTitle,
        textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]',
      };
    }
    const safeText = this.scrubForPage(page.textExcerpt, pageId, page.sessionId);
    this.recordUntrustedRead(page, readerSessionId, page.url, [safeUrl, safeTitle, safeText].filter(Boolean).join('\n'));
    return {
      ...page,
      url: safeUrl,
      title: safeTitle,
      textExcerpt: safeText,
    };
  }

  discoverHistoryProfiles(homeDir?: string, platform?: NodeJS.Platform): BrowserHistoryProfile[] {
    return discoverLocalBrowserProfiles(homeDir, platform);
  }

  readHistory(
    profileId: string,
    options?: {
      readonly limit?: number | undefined;
      readonly sinceMs?: number | undefined;
      readonly domain?: string | undefined;
      readonly sessionId?: string | undefined;
      readonly homeDir?: string | undefined;
      readonly platform?: NodeJS.Platform | undefined;
    },
  ): { readonly profile: BrowserHistoryProfile; readonly items: readonly BrowserHistoryItem[] } {
    const normalizedSessionId = options?.sessionId?.trim() || undefined;
    const profiles = discoverLocalBrowserProfiles(options?.homeDir, options?.platform);
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) throw new Error(`Unknown browser history profile: "${profileId}"`);
    const extraSecrets = this.secretValuesProvider?.();
    const rawItems = readLocalBrowserHistory(profile, { ...options, extraSecrets });
    const items = rawItems.map((it) => ({
      ...it,
      url: this.guard.redact(redactLocalText(it.url, extraSecrets), normalizedSessionId),
      title: this.guard.redact(redactLocalText(it.title, extraSecrets), normalizedSessionId),
    }));
    // Reading browser history exposes the session to untrusted external webpage titles/URLs
    if (normalizedSessionId && items.length > 0) {
      const allHistory = items.map((it) => `${it.title} ${it.url}`).join('\n');
      this.recordBrowserExposure(normalizedSessionId, `browser-history:${profile.id}`, allHistory);
    }
    return { profile, items };
  }

  list(sessionId?: string): BrowserPageSession[] {
    const normalizedSessionId = sessionId?.trim() || undefined;
    const pages = normalizedSessionId !== undefined
      ? [...this.pages.values()].filter((p) => p.sessionId === normalizedSessionId)
      : [...this.pages.values()];
    return pages.map((p) => {
      const safeUrl = this.scrubForPage(p.url, p.pageId, p.sessionId);
      const safeTitle = this.scrubForPage(p.title, p.pageId, p.sessionId);
      const contained = this.hasActiveSecretContainment(p.pageId);
      if (normalizedSessionId) {
        this.recordUntrustedRead(p, normalizedSessionId, p.url, `${safeTitle}\n${safeUrl}`);
      }
      return {
        ...p,
        url: safeUrl,
        title: safeTitle,
        textExcerpt: contained ? '[REDACTED_LIVE_SECRET_PAGE]' : '[OMITTED_USE_SNAPSHOT]',
      };
    });
  }

  close(pageId: string, callerSessionId?: string): boolean {
    if (callerSessionId !== undefined) {
      this.assertPageOwnedBySession(pageId, callerSessionId);
    }
    const page = this.pages.get(pageId);
    const wasContained = this.hasActiveSecretContainment(pageId);
    const armedSids = this.armedSessionsByPage.get(pageId);
    if (armedSids) {
      for (const sid of armedSids) this.guard.disarm(sid, pageId);
      this.armedSessionsByPage.delete(pageId);
    }
    if (page?.sessionId) {
      this.guard.disarm(page.sessionId, pageId);
    }
    this.guard.disarm('', pageId);
    this.secretFilledPages.delete(pageId);
    this.secretFilledSelectorsByPage.delete(pageId);
    // C1: Never delete secretContainmentEpochByPage on close(pageId) so in-flight readers
    // (screenshot/evaluate/cookies/snapshotControls) can never observe (undefined ?? 0) === 0;
    // bump monotonically if secrets were contained and retain a bounded tombstone.
    if (wasContained) {
      this.bumpSecretContainmentEpoch(pageId);
    } else {
      this.pruneClosedEpochTombstones();
    }
    this.controlSnapshots.delete(pageId);
    this.internalControlSelectors.delete(pageId);
    const cleanupCb = this.pageCleanupCallbacks.get(pageId);
    this.pageCleanupCallbacks.delete(pageId);
    const cdp = this.cdpClients.get(pageId);
    const targetInfo = this.cdpTargetIds.get(pageId);
    this.cdpTargetIds.delete(pageId);
    if (targetInfo?.targetId) {
      this.ownPrimaryTargetIds.delete(targetInfo.targetId);
    }
    const ownedChildrenToClose = this.releaseAllChildTargetOwners(
      targetInfo?.ownerToken,
      targetInfo?.childTargetIds,
      targetInfo?.targetId,
    );
    if (cdp) {
      this.cdpClients.delete(pageId);
      const closeHttpTargets = (): void => {
        if (targetInfo) {
          for (const cid of ownedChildrenToClose) {
            if (cid === targetInfo.targetId || this.ownPrimaryTargetIds.has(cid)) continue;
            void this.cdpServiceFetch(targetInfo.cdpBaseUrl, `/json/close/${encodeURIComponent(cid)}`, {
              method: 'GET',
              timeoutMs: 2_000,
            }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
          }
        }
        if (targetInfo?.targetId) {
          void this.cdpServiceFetch(targetInfo.cdpBaseUrl, `/json/close/${encodeURIComponent(targetInfo.targetId)}`, {
            method: 'GET',
            timeoutMs: 2_000,
          }).then((r) => r.resp.body?.cancel().catch(() => {})).catch(() => {});
        }
      };
      // Stop/unregister persistent Service Workers and close all exclusively owned child/primary targets via CDP
      // BEFORE closing the CDP WebSocket or firing HTTP `/json/close/` so unregistration is never aborted mid-flight.
      if (cdp.hasOpenSocket()) {
        const swCleanup = cleanupCb ? cleanupCb().catch(() => {}) : Promise.resolve();
        const closeChildren = swCleanup.then(async () => {
          const children = ownedChildrenToClose.filter(
            (cid) => cid !== targetInfo?.targetId && !this.ownPrimaryTargetIds.has(cid),
          );
          if (children.length > 0) {
            await Promise.allSettled(
              children.map((cid) => cdp.sendRoot('Target.closeTarget', { targetId: cid }).catch(() => {})),
            );
          }
        });
        const closeTab = closeChildren.then(() => (
          targetInfo?.targetId
            ? cdp.sendRoot('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => cdp.send('Page.close').catch(() => {}))
            : cdp.send('Page.close').catch(() => {})
        ));
        const cleanupPromise: Promise<void> = closeTab
          .then(() => undefined, () => undefined)
          .finally(() => {
            cdp.close();
            closeHttpTargets();
            this.pendingCloseCleanups.delete(cleanupPromise);
          });
        this.pendingCloseCleanups.add(cleanupPromise);
      } else {
        // Always run cleanupCb even when the CDP socket is already closed so ownPrimaryTargetClaimCallbacks
        // and page closures are unregistered immediately and never leaked.
        if (cleanupCb) {
          void cleanupCb().catch(() => {});
        }
        cdp.close();
        closeHttpTargets();
      }
    } else if (cleanupCb) {
      void cleanupCb().catch(() => {});
    }
    return this.pages.delete(pageId);
  }

  /** Close all open browser pages owned by `sessionId` and disarm any live guard material armed for `sessionId`. */
  closePagesForSession(sessionId: string): number {
    let closed = 0;
    for (const [pageId, page] of [...this.pages.entries()]) {
      const armedSids = this.armedSessionsByPage.get(pageId);
      if (page.sessionId === sessionId) {
        if (this.close(pageId)) closed += 1;
      } else if (armedSids?.has(sessionId)) {
        this.bumpSecretContainmentEpoch(pageId);
        this.guard.disarm(sessionId, pageId);
        armedSids.delete(sessionId);
        if (armedSids.size === 0) this.armedSessionsByPage.delete(pageId);
      }
    }
    return closed;
  }

  async clear(): Promise<void> {
    this.clearGen += 1;
    for (const inFlight of [...this.inFlightCdpOpens]) {
      inFlight.close();
    }
    this.inFlightCdpOpens.clear();
    for (const id of [...this.pages.keys()]) {
      this.close(id);
    }
    if (this.pendingCloseCleanups.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.pendingCloseCleanups]),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 2_000);
          (t as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
      this.pendingCloseCleanups.clear();
    }
    for (const cdp of [...this.cdpClients.values()]) {
      cdp.close();
    }
    this.cdpClients.clear();
    this.cdpTargetIds.clear();
    this.ownPrimaryTargetIds.clear();
    this.ownPrimaryTargetClaimCallbacks.clear();
    this.childTargetOwners.clear();
    this.rebindingBlockedHosts.clear();
    this.pageCleanupCallbacks.clear();
    this.internalControlSelectors.clear();
    this.secretFilledPages.clear();
    this.secretFilledSelectorsByPage.clear();
    this.secretContainmentEpochSeq += 1;
    this.secretContainmentEpochByPage.clear();
    this.controlSnapshots.clear();
    await this.chromiumManager.shutdown().catch(() => {});
  }
}

function validateExpectedSite(raw: string): string {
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

export function createBrowserModule(
  controllerOrFactory?: BrowserController | (() => BrowserController),
  options?: {
    readonly onReady?: ((ctrl: BrowserController | null) => void) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    readonly isNeverRun?: ((command: string) => boolean) | undefined;
    readonly taintLedger?: BrowserTaintLedgerPort | undefined;
  },
): GoodVibesModule {
  const effectiveFactory: BrowserController | (() => BrowserController) = controllerOrFactory
    ?? (() => new BrowserController(undefined, fetch, {
      ...(options?.taintLedger ? { taintLedger: options.taintLedger } : {}),
      ...(options?.isNeverRun ? { isNeverRun: options.isNeverRun } : {}),
    }));
  let controller: BrowserController | null = typeof effectiveFactory === 'function' ? null : effectiveFactory;
  let disposed = false;
  let generation = 0;
  const getController = (): BrowserController => {
    if (!controller) controller = typeof effectiveFactory === 'function' ? effectiveFactory() : effectiveFactory;
    return controller;
  };
  return defineModule({
    manifest: {
      id: 'mod-browser',
      name: 'Browser Automation',
      version: '4.0.0',
      kind: 'tool-pack',
      description: 'Managed Chromium, CDP/ref DOM control engine, CardFieldGuard secret containment, failure remediation, and browser history readers',
      capabilities: [
        'browser.launch',
        'browser.status',
        'browser.shutdown',
        'browser.open',
        'browser.snapshot',
        'browser.snapshotControls',
        'browser.actRef',
        'browser.click',
        'browser.type',
        'browser.screenshot',
        'browser.evaluate',
        'browser.cookies',
        'browser.secretFill',
        'browser.assessSafety',
        'browser.remediateFailure',
        'browser.history.profiles',
        'browser.history.read',
        'browser.list',
        'browser.close',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const myGen = generation;
      const activeCtrl = getController();
      const assertActive = (): BrowserController => {
        if (disposed || myGen !== generation || !controller) {
          throw new Error('Browser module has been disposed.');
        }
        return activeCtrl;
      };
      options?.onReady?.(activeCtrl);
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        assertActive();
        if (sessionId !== undefined && sessionId.trim().length === 0) {
          throw new Error(`Refused ${method}: sessionId cannot be empty or whitespace-only.`);
        }
        const normalized = sessionId?.trim();
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(`Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session${effectiveSessionId ? ` "${effectiveSessionId}"` : ''} cannot access private owner browser.`,
          );
        }
        if (effectiveSessionId !== undefined && options?.isKnownSession && !options.isKnownSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      const resolveToolSession = (
        toolName: string,
        nonOwnerMessage: string,
        toolCtx?: { readonly sessionId?: string | undefined },
      ): { readonly ok: true; readonly ctrl: BrowserController; readonly sessionId?: string | undefined } | { readonly ok: false; readonly output: string } => {
        if (disposed || myGen !== generation || !controller) {
          return { ok: false, output: `Refused ${toolName}: browser module has been disposed.` };
        }
        const provided = toolCtx?.sessionId?.trim() || undefined;
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && provided !== undefined && provided !== callerSessionId) {
          return {
            ok: false,
            output: `Refused ${toolName}: sessionId "${provided}" does not match caller session "${callerSessionId}".`,
          };
        }
        const effectiveSessionId = provided ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          return { ok: false, output: nonOwnerMessage };
        }
        if (effectiveSessionId !== undefined && options?.isKnownSession && !options.isKnownSession(effectiveSessionId)) {
          return {
            ok: false,
            output: `Refused ${toolName}: unknown or closed sessionId "${effectiveSessionId}".`,
          };
        }
        return { ok: true, ctrl: activeCtrl, ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId } : {}) };
      };
      ctx.registerRpc({
        method: 'browser.launch',
        riskClass: 'admin',
        description: 'Launch a managed local Chromium instance with isolated v4 profile and loopback CDP',
        inputSchema: z.object({
          profileName: z.string().min(1).max(48).optional(),
          headless: z.boolean().optional(),
          debugPort: z.number().int().min(1024).max(65535).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }).strict().optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          assertOwnerSession('browser.launch', p?.sessionId);
          return ctrl.launchManagedChromium({
            ...(p?.profileName !== undefined ? { profileName: p.profileName } : {}),
            ...(p?.headless !== undefined ? { headless: p.headless } : {}),
            ...(p?.debugPort !== undefined ? { debugPort: p.debugPort } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'browser.status',
        riskClass: 'admin',
        description: 'Inspect managed Chromium runtime status and open page count',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          assertOwnerSession('browser.status', p?.sessionId);
          return { managed: ctrl.getManagedChromiumStatus(), openPages: ctrl.list().length };
        },
      });
      ctx.registerRpc({
        method: 'browser.shutdown',
        riskClass: 'admin',
        description: 'Gracefully stop the managed local Chromium process',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          assertOwnerSession('browser.shutdown', p?.sessionId);
          await ctrl.shutdownManagedChromium();
          return { stopped: true };
        },
      });
      ctx.registerRpc({
        method: 'browser.open',
        riskClass: 'admin',
        description: 'Open a web URL safely and record session external exposure',
        inputSchema: z.object({ url: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.open', p.sessionId);
          return ctrl.open(p.url, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.snapshot',
        riskClass: 'admin',
        description: 'Read current text snapshot of an open browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.snapshot', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.snapshot(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.snapshotControls',
        riskClass: 'admin',
        description: 'Capture a scrubbed, ref-indexed DOM/accessibility control snapshot (`e1`, `e2`, ...)',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.snapshotControls', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          const snap = await ctrl.snapshotControls(p.pageId, sid);
          return ctrl.isSecretContained(p.pageId)
            ? { ...snap, textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]' }
            : snap;
        },
      });
      ctx.registerRpc({
        method: 'browser.actRef',
        riskClass: 'admin',
        description: 'Execute a ref-addressed DOM action (click, type, select, press, scroll) with identity verification',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1),
          action: z.enum(['click', 'type', 'select', 'press', 'scroll']),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
          confirmed: z.boolean().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.actRef', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.actRef(p.pageId, p);
        },
      });
      ctx.registerRpc({
        method: 'browser.click',
        riskClass: 'admin',
        description: 'Click a DOM element by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          confirmed: z.boolean().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.click', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.click(p.pageId, p.selector, { confirmed: p.confirmed });
        },
      });
      ctx.registerRpc({
        method: 'browser.type',
        riskClass: 'admin',
        description: 'Type text into a DOM input by CSS selector on a CDP browser page',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          text: z.string(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.type', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.type(p.pageId, p.selector, p.text);
        },
      });
      ctx.registerRpc({
        method: 'browser.secretFill',
        riskClass: 'admin',
        description: 'Fill a verified password/credential DOM input with an allowed secret without exposing plaintext to the model',
        inputSchema: z.object({
          pageId: z.string().min(1),
          selector: z.string().min(1),
          secretKey: z.string().min(1),
          expectedSite: z.string().trim().min(1).refine(
            (val) => {
              try {
                validateExpectedSite(val);
                return true;
              } catch {
                return false;
              }
            },
            { message: 'expectedSite must be a canonical multi-label hostname' },
          ),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.secretFill', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.secretFill(p.pageId, p.selector, p.secretKey, { expectedSite: p.expectedSite });
        },
      });
      ctx.registerRpc({
        method: 'browser.screenshot',
        riskClass: 'admin',
        description: 'Capture a PNG screenshot of a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.screenshot', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.screenshot(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.evaluate',
        riskClass: 'admin',
        description: 'Evaluate JavaScript in a CDP browser page and return redacted result',
        inputSchema: z.object({ pageId: z.string().min(1), expression: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.evaluate', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.evaluate(p.pageId, p.expression, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.cookies',
        riskClass: 'admin',
        description: 'List cookie metadata (names/domains, never values) for a CDP browser page',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.cookies', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.cookies(p.pageId, sid);
        },
      });
      ctx.registerRpc({
        method: 'browser.assessSafety',
        riskClass: 'admin',
        description: 'Assess an open browser page for prompt injection and login/CAPTCHA walls',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.assessSafety', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.assessPageSafety(p.pageId);
        },
      });
      ctx.registerRpc({
        method: 'browser.remediateFailure',
        riskClass: 'admin',
        description: 'Classify a browser DOM/navigation failure into a concrete recovery strategy',
        inputSchema: z.object({ pageId: z.string().min(1), errorMessage: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.remediateFailure', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return ctrl.remediateFailure(p.pageId, p.errorMessage);
        },
      });
      ctx.registerRpc({
        method: 'browser.history.profiles',
        riskClass: 'admin',
        description: 'Discover local Chromium, Firefox, and Safari browser history profiles',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          assertOwnerSession('browser.history.profiles', p?.sessionId);
          return { profiles: ctrl.discoverHistoryProfiles() };
        },
      });
      ctx.registerRpc({
        method: 'browser.history.read',
        riskClass: 'admin',
        description: 'Read sanitized history & bookmarks from a local browser profile via locked-DB copy (taints session)',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(500).optional(),
          sinceMs: z.number().int().nonnegative().optional(),
          domain: z.string().min(1).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.history.read', p.sessionId);
          return ctrl.readHistory(p.profileId, { ...p, sessionId: sid });
        },
      });
      ctx.registerRpc({
        method: 'browser.list',
        riskClass: 'admin',
        description: 'List open browser pages',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.list', p?.sessionId);
          return { pages: ctrl.list(sid) };
        },
      });
      ctx.registerRpc({
        method: 'browser.close',
        riskClass: 'admin',
        description: 'Close a browser page session',
        inputSchema: z.object({ pageId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const ctrl = assertActive();
          const sid = assertOwnerSession('browser.close', p.sessionId);
          if (sid !== undefined) ctrl.assertPageOwnedBySession(p.pageId, sid);
          return { closed: ctrl.close(p.pageId, sid) };
        },
      });

      ctx.registerTool?.({
        name: 'browser_open',
        description: 'Open a public web URL via GoodVibes Browser (CDP Chromium when configured, or SSRF-protected fetch; taints session exposure).',
        riskClass: 'network',
        inputSchema: z.object({ url: z.string().url() }),
        activityLabel: (input) => {
          const rawUrl = (input as { url?: string }).url;
          if (!rawUrl) return 'Opening URL';
          try {
            const parsed = new URL(rawUrl);
            parsed.username = '';
            parsed.password = '';
            return `Opening ${activeCtrl.redactActivityText(parsed.toString())}`;
          } catch {
            return 'Opening URL';
          }
        },
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_open',
            'Refused browser_open: non-owner / peer-exposed session cannot access private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { url: string };
          const page = await resolved.ctrl.open(p.url, resolved.sessionId);
          return { output: `Page ID: ${page.pageId} (${page.backend})\n# ${page.title}\nURL: ${page.url}\n\n${page.textExcerpt}`, detail: page.title || page.url };
        },
      });
      ctx.registerTool?.({
        name: 'browser_snapshot',
        description: 'Capture a scrubbed, ref-indexed DOM/accessibility control list (`e1`, `e2`, ...) for an open browser page.',
        riskClass: 'read',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        activityLabel: (i) => `Snapshotting controls on ${(i as { pageId?: string }).pageId ?? 'page'}`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_snapshot',
            'Refused browser_snapshot: non-owner / peer-exposed session cannot read private owner data.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string };
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          const snap = await resolved.ctrl.snapshotControls(p.pageId, resolved.sessionId);
          const lines = snap.controls.map((c) => `${c.ref} [${c.role}${c.submits ? ',submit' : ''}${c.sensitive ? ',sensitive' : ''}] ${c.name || c.selector}`);
          return {
            output: `# ${snap.title}\nURL: ${snap.url}\n\nControls (${snap.controls.length}):\n${lines.join('\n') || '(none)'}`,
            detail: `${snap.controls.length} controls`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'browser_act',
        description: 'Interact with a ref-indexed control (`e1`, `e2`, ...) via click, type, select, press, or scroll.',
        riskClass: 'write',
        inputSchema: z.object({
          pageId: z.string().min(1),
          ref: z.string().min(1),
          action: z.enum(['click', 'type', 'select', 'press', 'scroll']),
          text: z.string().optional(),
          value: z.string().optional(),
          key: z.string().optional(),
          deltaY: z.number().int().optional(),
        }),
        activityLabel: (i) => activeCtrl.redactActivityText(`Browser ${(i as { action?: string }).action ?? 'act'} on ${(i as { ref?: string }).ref ?? ''}`),
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_act',
            'Refused browser_act: non-owner / peer-exposed session cannot control private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string } & BrowserRefActionInput;
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          const res = await resolved.ctrl.actRef(p.pageId, p);
          return { output: `Performed ${res.action} on ${res.ref}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_click',
        description: 'Click an element on an open CDP browser page by CSS selector.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1) }),
        activityLabel: (input) => activeCtrl.redactActivityText(`Clicking ${(input as { selector?: string }).selector ?? ''}`),
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_click',
            'Refused browser_click: non-owner / peer-exposed session cannot control private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string; selector: string };
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          await resolved.ctrl.click(p.pageId, p.selector);
          return { output: `Clicked ${p.selector} on ${p.pageId}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_type',
        description: 'Type text into a DOM input on an open CDP browser page.',
        riskClass: 'write',
        inputSchema: z.object({ pageId: z.string().min(1), selector: z.string().min(1), text: z.string() }),
        activityLabel: (input) => activeCtrl.redactActivityText(`Typing into ${(input as { selector?: string }).selector ?? ''}`),
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_type',
            'Refused browser_type: non-owner / peer-exposed session cannot control private owner browser.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { pageId: string; selector: string; text: string };
          resolved.ctrl.assertPageOwnedBySession(p.pageId, resolved.sessionId);
          await resolved.ctrl.type(p.pageId, p.selector, p.text);
          return { output: `Typed into ${p.selector} on ${p.pageId}` };
        },
      });
      ctx.registerTool?.({
        name: 'browser_history_read',
        description: 'Read sanitized history entries from a local browser profile (records untrusted exposure on the session).',
        riskClass: 'admin',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(100).optional(),
          domain: z.string().min(1).optional(),
        }),
        activityLabel: (i) => `Reading browser history (${(i as { profileId?: string }).profileId ?? ''})`,
        execute: async (input, toolCtx) => {
          const resolved = resolveToolSession(
            'browser_history_read',
            'Refused browser_history_read: non-owner / peer-exposed session cannot read private owner data.',
            toolCtx,
          );
          if (!resolved.ok) return { output: resolved.output, isError: true };
          const p = input as { profileId: string; limit?: number; domain?: string };
          const res = resolved.ctrl.readHistory(p.profileId, { limit: p.limit ?? 30, domain: p.domain, sessionId: resolved.sessionId });
          const lines = res.items.map((it) => `- ${it.title} (${it.url}) [${it.source}]`);
          return { output: lines.join('\n') || 'No matching history items.', detail: `${res.items.length} entries` };
        },
      });
    },
    async dispose() {
      disposed = true;
      generation += 1;
      options?.onReady?.(null);
      const current = controller;
      if (typeof effectiveFactory === 'function') controller = null;
      await current?.clear();
    },
  });
}
