/**
 * A new chat is there a moment after it was asked for, and whoever asked for it may type at once. Until then a field of its own
 * has the keyboard, so that nothing goes to what stood there before, or nowhere. Then the message box gets both. The field is
 * only seen when the service takes long.
 */
import { flushSync } from 'react-dom';
import { canTakeFocus, hasOpenModal } from './modal-stack-state.ts';
import { messageField } from './toast-placement.ts';
import { wasTouched } from './keypress-guard.ts';
import { isInputMethodKey } from './safe-browser.ts';

/** Writes at the cursor, as the keyboard does. */
function write(box: HTMLTextAreaElement, text: string): void {
  if (!text) return;
  box.setRangeText(text, box.selectionStart, box.selectionEnd, 'end');
  box.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * To be called when a new chat is asked for.
 * @param hasBegunSign Option+N has begun a sign on a Mac. It goes into any field that has the keyboard before a key is let go.
 * @returns to be called with whether the chat is in front of the person now. Gives what was typed and is not in its message box.
 */
export function typeAhead(hasBegunSign: boolean): (isShown: boolean) => Promise<string> {
  // It would open the keyboard on the screen
  if (wasTouched()) return () => Promise.resolve('');
  const before = document.activeElement;
  const field = document.createElement('textarea');
  field.className = 'gv-input gv-type-ahead';
  field.setAttribute('aria-label', 'Message');
  field.placeholder = 'The new chat is being made…';
  document.body.append(field);

  /** Those that were ended with Enter. */
  const messages: string[] = [];
  let isComposing = false;
  field.addEventListener('compositionstart', () => { isComposing = true; });
  field.addEventListener('compositionend', () => { isComposing = false; });
  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || isInputMethodKey({ nativeEvent: event })) return;
    event.preventDefault();
    if (field.value.trim()) messages.push(field.value);
    field.value = '';
  });

  let hasKeyboard = false;
  const take = (): void => {
    if (hasKeyboard) return;
    // Where it was asked for in the search, that closes first and gives the keyboard back
    if (hasOpenModal()) {
      requestAnimationFrame(take);
      return;
    }
    hasKeyboard = true;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('keyup', onKey, true);
    field.focus({ preventScroll: true });
  };
  // Before the letter of the key goes anywhere
  const onKey = ({ repeat }: KeyboardEvent): void => { if (!repeat) take(); };
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  if (!hasBegunSign) take();

  return (isShown) => new Promise((resolve) => {
    const move = (): void => {
      const box = messageField();
      // Something else was clicked meanwhile
      const isLeft = hasKeyboard && document.activeElement !== field;
      if (!isShown || isLeft) {
        field.blur();
        field.remove();
        if (!isLeft && before instanceof HTMLElement && canTakeFocus(before)) before.focus();
        resolve([...messages, field.value].filter((text) => text.trim()).join('\n'));
      } else if (hasKeyboard && !isComposing && box instanceof HTMLTextAreaElement && canTakeFocus(box)) {
        box.focus();
        field.remove();
        for (const message of messages) {
          write(box, message);
          flushSync(() => { box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })); });
        }
        write(box, field.value);
        resolve('');
      } else requestAnimationFrame(move);
    };
    move();
  });
}
