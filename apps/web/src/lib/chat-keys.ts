/** What the keys do in an open chat: its search, and the thinking level of its model. */
import { hasOpenModalInDom, isEditableKeyTarget, isOnScreen, isTerminalKeyTarget, matchesClosest } from './keyboard-shortcut-guards.ts';
import { findMatchingShortcut, TERMINAL_SURFACE_SELECTOR } from './shortcut-registry.ts';

const CHAT_SEARCH_BLOCKED_CONTAINERS = `${TERMINAL_SURFACE_SELECTOR}, .gv-inspector, [role="dialog"], [role="alertdialog"], [aria-modal="true"], .gv-modal-backdrop`;
const CHAT_SEARCH_ESCAPE_INTERACTIVE_CONTAINERS =
  `${TERMINAL_SURFACE_SELECTOR}, .gv-inspector, .gv-account-menu, [role="menu"], [role="listbox"], .gv-slash-popup`;
const OPEN_POPUP_SELECTOR = '.gv-account-menu, .gv-slash-popup, [role="menu"], [role="listbox"]';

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
