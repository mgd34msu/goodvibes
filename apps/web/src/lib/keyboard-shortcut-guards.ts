import {
  TERMINAL_SURFACE_SELECTOR,
  findMatchingShortcut,
} from './shortcut-registry.ts';

const MODAL_DOM_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], .gv-modal-backdrop';
const CHAT_SEARCH_BLOCKED_CONTAINERS = `${TERMINAL_SURFACE_SELECTOR}, .gv-inspector, [role="dialog"], [role="alertdialog"], [aria-modal="true"], .gv-modal-backdrop`;
const CHAT_SEARCH_ESCAPE_INTERACTIVE_CONTAINERS =
  `${TERMINAL_SURFACE_SELECTOR}, .gv-inspector, .gv-account-menu, [role="menu"], [role="listbox"], .gv-slash-popup`;
const OPEN_POPUP_SELECTOR = '.gv-account-menu, .gv-slash-popup, [role="menu"], [role="listbox"]';

const HIDDEN = '[style*="display: none"]';

/** Whether something is open. What stands on a page behind the one that is shown doesn't count. */
export function isOnScreen(selector: string, doc: Pick<Document, 'querySelector'>): boolean {
  const first = doc.querySelector(selector);
  return Boolean(first && (!first.closest?.(HIDDEN) || doc.querySelector(`:is(${selector}):not(${HIDDEN}, ${HIDDEN} *)`)));
}

function asHtmlElement(node: unknown): HTMLElement | null {
  if (!node || typeof node !== 'object') return null;
  const candidate = node as Partial<HTMLElement>;
  if (typeof candidate.tagName === 'string' || typeof candidate.closest === 'function') {
    return candidate as HTMLElement;
  }
  return null;
}

function matchesClosest(node: unknown, selector: string): boolean {
  const el = asHtmlElement(node);
  if (!el || typeof el.closest !== 'function') return false;
  return Boolean(el.closest(selector));
}

export function isTerminalKeyTarget(target: unknown, activeElement?: unknown): boolean {
  return (
    matchesClosest(target, TERMINAL_SURFACE_SELECTOR)
    || matchesClosest(activeElement, TERMINAL_SURFACE_SELECTOR)
  );
}

export function isEditableKeyTarget(target: unknown): boolean {
  const el = asHtmlElement(target);
  if (!el) return false;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('contenteditable');
    if (attr === '' || attr === 'true' || attr === 'plaintext-only') {
      return true;
    }
  }
  return matchesClosest(el, '[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
}

export function hasOpenModalInDom(doc?: Pick<Document, 'querySelector'> | null): boolean {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  return isOnScreen(MODAL_DOM_SELECTOR, doc);
}

export type ChatSearchKeyAction = 'open' | 'close' | 'ignore';

export interface ChatSearchKeyInput {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly defaultPrevented: boolean;
  readonly searchOpen: boolean;
  readonly modalOpen: boolean;
  readonly target?: unknown;
  readonly activeElement?: unknown;
  readonly doc?: Pick<Document, 'querySelector'> | null | undefined;
}

export function evaluateChatSearchKeydown(input: ChatSearchKeyInput): ChatSearchKeyAction {
  const modalPresent = input.modalOpen || hasOpenModalInDom(input.doc);
  if ((input.ctrlKey || input.metaKey) && input.key.toLowerCase() === 'f') {
    if (input.defaultPrevented || input.altKey || input.shiftKey || modalPresent) {
      return 'ignore';
    }
    if (
      matchesClosest(input.target, CHAT_SEARCH_BLOCKED_CONTAINERS)
      || matchesClosest(input.activeElement, CHAT_SEARCH_BLOCKED_CONTAINERS)
    ) {
      return 'ignore';
    }
    return 'open';
  }

  if (input.key === 'Escape' && input.searchOpen) {
    if (input.defaultPrevented || modalPresent) {
      return 'ignore';
    }
    if (
      matchesClosest(input.target, '[data-chat-search="true"]')
      || matchesClosest(input.activeElement, '[data-chat-search="true"]')
    ) {
      return 'close';
    }
    if (
      matchesClosest(input.target, CHAT_SEARCH_ESCAPE_INTERACTIVE_CONTAINERS)
      || matchesClosest(input.activeElement, CHAT_SEARCH_ESCAPE_INTERACTIVE_CONTAINERS)
    ) {
      return 'ignore';
    }
    if (isEditableKeyTarget(input.target) || isEditableKeyTarget(input.activeElement)) {
      return 'ignore';
    }
    if (input.doc && typeof input.doc.querySelector === 'function' && isOnScreen(OPEN_POPUP_SELECTOR, input.doc)) {
      return 'ignore';
    }
    return 'close';
  }

  return 'ignore';
}

/** Which way a key steps the thinking level of the conversation's model. */
export function evaluateThinkingKeydown(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'defaultPrevented' | 'target'>,
  modalOpen: boolean,
  doc: Pick<Document, 'querySelector' | 'activeElement'>,
): 'up' | 'down' | undefined {
  if (e.defaultPrevented || modalOpen || hasOpenModalInDom(doc)) return undefined;
  const matched = findMatchingShortcut(e, {
    scope: 'chat',
    inEditable: isEditableKeyTarget(e.target),
    inTerminal: isTerminalKeyTarget(e.target, doc.activeElement),
  });
  if (matched?.id !== 'thinking_level') return undefined;
  return e.key === 'ArrowUp' ? 'up' : 'down';
}

export type AppGlobalShortcutAction =
  | 'palette'
  | 'inspector'
  | 'new_chat'
  | 'artifacts'
  | 'sidebar'
  | 'settings'
  | 'shortcuts'
  | 'escape'
  | 'ignore';

export interface AppGlobalShortcutInput {
  readonly key: string;
  readonly code?: string | undefined;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly defaultPrevented: boolean;
  readonly signedOut: boolean;
  readonly modalOpen: boolean;
  readonly target?: unknown;
  readonly activeElement?: unknown;
  readonly doc?: Pick<Document, 'querySelector'> | null | undefined;
}

const GLOBAL_ACTION_IDS: ReadonlySet<string> = new Set<AppGlobalShortcutAction>([
  'palette',
  'inspector',
  'new_chat',
  'artifacts',
  'sidebar',
  'settings',
  'shortcuts',
]);

export function evaluateAppGlobalShortcut(input: AppGlobalShortcutInput): AppGlobalShortcutAction {
  if (input.signedOut || input.defaultPrevented) return 'ignore';
  if (input.modalOpen || hasOpenModalInDom(input.doc)) return 'ignore';

  const docActive =
    input.activeElement !== undefined
      ? input.activeElement
      : (typeof document !== 'undefined' ? document.activeElement : null);
  const inTerminal = isTerminalKeyTarget(input.target, docActive);

  if (input.key === 'Escape') {
    return inTerminal ? 'ignore' : 'escape';
  }

  // Block ALL non-escape global chords when an integrated terminal is focused so tmux/bash
  // receive Ctrl+B, Ctrl+K, Ctrl+P, Ctrl+J, Alt+N, etc. without WebUI hijacking.
  if (inTerminal) {
    return 'ignore';
  }

  const inInput = isEditableKeyTarget(input.target);
  const matched = findMatchingShortcut(
    {
      key: input.key,
      // A letter that Option has written, such as the Polish ń, belongs in the field.
      code: inInput && input.key !== 'Dead' ? undefined : input.code,
      ctrlKey: input.ctrlKey,
      metaKey: input.metaKey,
      altKey: input.altKey,
      shiftKey: input.shiftKey,
    },
    {
      scope: 'global',
      inEditable: inInput,
      inTerminal: false,
    },
  );
  if (matched && GLOBAL_ACTION_IDS.has(matched.id)) {
    return matched.id as AppGlobalShortcutAction;
  }
  return 'ignore';
}
