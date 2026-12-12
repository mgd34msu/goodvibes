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
  readonly inForm: boolean;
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
}

const SENSITIVE_AUTOCOMPLETE = /cc-number|cc-csc|cc-exp|current-password|new-password|one-time-code|card_number|card_expiry|card_cvv|card_holder|password_or_otp/i;
const SENSITIVE_NAME = /\b(card\s*number|cvv|cvc|security\s*code|password|passcode|otp|pin|ssn)\b/i;

export function isSensitiveControl(ctrl: RawDomControl): boolean {
  const type = (ctrl.inputType ?? '').toLowerCase();
  if (type === 'password') return true;
  if (ctrl.autocomplete && SENSITIVE_AUTOCOMPLETE.test(ctrl.autocomplete)) return true;
  if (SENSITIVE_NAME.test(ctrl.name)) return true;
  return false;
}

/**
 * Determine whether an action on a snapshot control can trigger an outward form submission
 * (clicking a submit button or pressing Enter inside a form field).
 */
export function isFormSubmittingAction(
  ctrl: BrowserControlSnapshot,
  action: 'click' | 'type' | 'select' | 'press' | 'scroll',
  key?: string,
): boolean {
  if (action === 'click' && ctrl.submits) return true;
  if (action === 'press' && ctrl.inForm && (key === 'Enter' || key === 'Return')) return true;
  return false;
}

/**
 * Self-contained DOM + open-shadow-DOM interactive control collector evaluated inside CDP.
 * Assigns deterministic unique CSS selectors and detects form membership and submit controls.
 */
export const COLLECT_CONTROLS_CDP_SCRIPT = `(() => {
  const MAX_CONTROLS = 160;
  const results = [];
  const visited = new Set();

  function cssEscapeIdent(val) {
    return String(val).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  }

  function uniqueSelector(el) {
    if (el.id) return '#' + cssEscapeIdent(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 8) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift('#' + cssEscapeIdent(cur.id));
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
        }
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(' > ');
  }

  function accessibleName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    if (el.id) {
      const lbl = document.querySelector('label[for="' + cssEscapeIdent(el.id) + '"]');
      if (lbl && lbl.textContent && lbl.textContent.trim()) return lbl.textContent.trim();
    }
    const parentLabel = el.closest && el.closest('label');
    if (parentLabel && parentLabel.textContent && parentLabel.textContent.trim()) return parentLabel.textContent.trim();
    const ph = el.getAttribute('placeholder');
    if (ph && ph.trim()) return ph.trim();
    const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (txt) return txt.slice(0, 120);
    return el.getAttribute('name') || el.getAttribute('title') || '';
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return true;
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') {
      return tag !== 'input' || (el.type || '').toLowerCase() !== 'hidden';
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    return ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'menuitem', 'tab', 'switch'].includes(role);
  }

  function walk(root) {
    if (!root || results.length >= MAX_CONTROLS) return;
    const nodes = root.querySelectorAll('*');
    for (const el of nodes) {
      if (results.length >= MAX_CONTROLS) break;
      if (visited.has(el)) continue;
      visited.add(el);
      if (el.shadowRoot) walk(el.shadowRoot);
      if (!isInteractive(el)) continue;
      const tag = el.tagName.toLowerCase();
      const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
      const role = (el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : tag)).toLowerCase();
      const inForm = Boolean(el.closest && el.closest('form'));
      const submits = (tag === 'button' && (!el.getAttribute('type') || el.getAttribute('type').toLowerCase() === 'submit') && inForm)
        || (tag === 'input' && inputType === 'submit');
      results.push({
        tag,
        role,
        name: accessibleName(el).slice(0, 160),
        selector: uniqueSelector(el),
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

  walk(document);
  return JSON.stringify({
    title: document.title || '',
    href: location.href || '',
    text: (document.body ? document.body.innerText : '').slice(0, 16384),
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
}): BrowserPageControlSnapshot {
  const scrub = (raw: string): string =>
    params.guard.redact(redactLocalText(raw, params.extraSecrets), params.sessionId, params.pageId);

  const controls: BrowserControlSnapshot[] = params.rawControls.map((raw, idx) => {
    const sensitive = isSensitiveControl(raw);
    const safeName = scrub(raw.name || '');
    const safeVal = sensitive
      ? (raw.value ? '[REDACTED_SENSITIVE_INPUT]' : '')
      : (raw.value !== undefined ? scrub(raw.value) : undefined);
    return {
      ref: `e${idx + 1}`,
      tag: raw.tag.toLowerCase(),
      role: raw.role.toLowerCase(),
      name: safeName,
      selector: raw.selector,
      ...(raw.inputType ? { inputType: raw.inputType } : {}),
      ...(raw.autocomplete ? { autocomplete: raw.autocomplete } : {}),
      ...(safeVal !== undefined ? { value: safeVal } : {}),
      disabled: Boolean(raw.disabled),
      ...(raw.checked !== undefined ? { checked: raw.checked } : {}),
      submits: Boolean(raw.submits),
      sensitive,
      inForm: Boolean(raw.inForm),
    };
  });

  return {
    pageId: params.pageId,
    url: scrub(params.url),
    title: scrub(params.title || 'Untitled page').slice(0, 200),
    capturedAt: Date.now(),
    textExcerpt: scrub(params.textExcerpt.slice(0, 16_384)),
    controls,
  };
}
