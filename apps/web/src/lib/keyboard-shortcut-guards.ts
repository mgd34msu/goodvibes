const MODAL_DOM_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], .gv-modal-backdrop';
const CHAT_SEARCH_BLOCKED_CONTAINERS = '.gv-xterm-host, .gv-inspector, [role="dialog"], [role="alertdialog"], [aria-modal="true"], .gv-modal-backdrop';
const CHAT_SEARCH_ESCAPE_INTERACTIVE_CONTAINERS =
  '.gv-xterm-host, .gv-inspector, .gv-account-menu, [role="menu"], [role="listbox"], .gv-slash-popup';
const OPEN_POPUP_SELECTOR = '.gv-account-menu, .gv-slash-popup, [role="menu"], [role="listbox"]';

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
  return Boolean(doc.querySelector(MODAL_DOM_SELECTOR));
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
    if (input.doc && typeof input.doc.querySelector === 'function' && input.doc.querySelector(OPEN_POPUP_SELECTOR)) {
      return 'ignore';
    }
    return 'close';
  }

  return 'ignore';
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
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly defaultPrevented: boolean;
  readonly signedOut: boolean;
  readonly modalOpen: boolean;
  readonly target?: unknown;
  readonly doc?: Pick<Document, 'querySelector'> | null | undefined;
}

export function evaluateAppGlobalShortcut(input: AppGlobalShortcutInput): AppGlobalShortcutAction {
  if (input.signedOut || input.defaultPrevented) return 'ignore';
  if (input.modalOpen || hasOpenModalInDom(input.doc)) return 'ignore';
  const inInput = isEditableKeyTarget(input.target);
  const lower = input.key.toLowerCase();

  if ((input.ctrlKey || input.metaKey) && !input.altKey && (lower === 'k' || lower === 'p')) {
    return 'palette';
  }
  if ((input.ctrlKey || input.metaKey) && !input.altKey && lower === 'j') {
    return 'inspector';
  }
  if (input.altKey && !input.ctrlKey && !input.metaKey && lower === 'n') {
    return 'new_chat';
  }
  if ((input.ctrlKey || input.metaKey) && input.shiftKey && !input.altKey && lower === 'a') {
    return 'artifacts';
  }
  if ((input.ctrlKey || input.metaKey) && !input.altKey && lower === 'b') {
    return 'sidebar';
  }
  if ((input.ctrlKey || input.metaKey) && !input.altKey && input.key === ',') {
    return 'settings';
  }
  if (input.key === '?' && !inInput && !input.ctrlKey && !input.metaKey && !input.altKey) {
    return 'shortcuts';
  }
  if (input.key === 'Escape') {
    return 'escape';
  }
  return 'ignore';
}
