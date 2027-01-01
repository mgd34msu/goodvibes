/** A line that is typed in somewhere in a window: where its cursor stands, and the keys that go through it or change it. */
import { ComposerBuffer } from './composer.ts';
import type { ModalKeyEvent } from './modal-keys/loaders.ts';

/** The cursor of the line that was last typed in, for each window. */
const cursors = new WeakMap<object, { readonly text: string; readonly at: number }>();

/** Where the cursor stands in `text`, a line of `window`: at its end until it is moved. */
export function cursorIn(window: object, text: string): number {
  const cursor = cursors.get(window);
  return cursor?.text === text ? cursor.at : text.length;
}

/** Changes whenever the cursor of the line in `window` does. */
export const cursorKey = (window: object): string => String(cursors.get(window)?.at ?? '');

type Change = (text: string) => string;

function pressing(window: object, press: (buffer: ComposerBuffer) => void): Change {
  return (text) => {
    const buffer = new ComposerBuffer();
    buffer.setValue(text, cursorIn(window, text));
    press(buffer);
    const changed = buffer.getDisplayText();
    cursors.set(window, { text: changed, at: buffer.getCursor() });
    return changed;
  };
}

/** Puts typed or pasted text where the cursor stands. */
export function typedInLine(window: object, added: string): Change {
  return pressing(window, (buffer) => { buffer.insert(added); });
}

export const onOneLine = (text: string): string => text.replace(/[\r\n]+$/, '').replace(/[\r\n]+/g, ' ');

/** What a key does with a line, or nothing when it has no meaning there. */
export function pressedInLine(window: object, ev: ModalKeyEvent): Change | undefined {
  const press = keyInText(ev);
  if (press) return pressing(window, press);
  return ev.char && !ev.ctrl && !ev.alt ? typedInLine(window, ev.char) : undefined;
}

/** The keys that go through a text or change it, the same as in the message box. */
export function keyInText({ name, ctrl, alt }: ModalKeyEvent): ((buffer: ComposerBuffer) => void) | undefined {
  if (name === 'u' && ctrl) return (buffer) => { buffer.setValue(''); };
  if (name === 'left') return (buffer) => { (ctrl || alt) ? buffer.moveWordLeft() : buffer.moveLeft(); };
  if (name === 'right') return (buffer) => { (ctrl || alt) ? buffer.moveWordRight() : buffer.moveRight(); };
  if (name === 'home') return (buffer) => { buffer.moveLineStart(); };
  if (name === 'end') return (buffer) => { buffer.moveLineEnd(); };
  if (name === 'backspace') return (buffer) => { buffer.backspace(); };
  if (name === 'delete') return (buffer) => { buffer.deleteForward(); };
  return undefined;
}
