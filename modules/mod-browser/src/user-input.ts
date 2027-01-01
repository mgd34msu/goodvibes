/** What the user does in a page from one of the apps, as the browser takes it from a mouse, a finger and a keyboard. */
import type { BrowserAct, HeldKeys, MouseButton } from '@goodvibes/contracts/browser-view';
import type { CdpSessionClient } from './cdp-client.ts';
import { PageBoxOpenError } from './page-dialog.ts';

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

const HELD_BUTTONS: Record<MouseButton, number> = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

const bitsOf = (keys: HeldKeys = {}): number => (keys.alt ? ALT : 0) | (keys.ctrl ? CTRL : 0) | (keys.meta ? META : 0) | (keys.shift ? SHIFT : 0);

type KeyAct = Extract<BrowserAct, { readonly kind: 'key' }>;

interface PressedKey {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly bits: number;
}

/** What the arrows and Backspace do with a key held on a Mac, in the keys of the other systems. */
const MAC_MOVES: Readonly<Record<string, Readonly<Record<string, PressedKey>>>> = {
  alt: {
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, bits: CTRL },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bits: CTRL },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8, bits: CTRL },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46, bits: CTRL },
  },
  meta: {
    ArrowLeft: { key: 'Home', code: 'Home', keyCode: 36, bits: 0 },
    ArrowRight: { key: 'End', code: 'End', keyCode: 35, bits: 0 },
    ArrowUp: { key: 'Home', code: 'Home', keyCode: 36, bits: CTRL },
    ArrowDown: { key: 'End', code: 'End', keyCode: 35, bits: CTRL },
  },
};

const EDITS: Readonly<Record<string, string>> = { a: 'selectAll', z: 'undo', y: 'redo' };

const isMacHere = process.platform === 'darwin';

/** The browser runs on this computer, which can have another keyboard than the one the user writes on. */
function onThisSystem({ key, code, keyCode, keys, isMac = false }: KeyAct): PressedKey {
  const bits = bitsOf(keys);
  const as = { key, code, keyCode, bits };
  if (isMac === isMacHere) return as;
  if (isMac) {
    const move = MAC_MOVES[keys?.meta ? 'meta' : keys?.alt ? 'alt' : '']?.[key];
    if (move) return { ...move, bits: move.bits | (bits & SHIFT) };
    return keys?.meta ? { ...as, bits: (bits & ~META) | CTRL } : as;
  }
  return keys?.ctrl && !keys.alt ? { ...as, bits: (bits & ~CTRL) | META } : as;
}

/** With Alt or Ctrl held a key writes nothing, except with both, which is what the third character of a key is typed with, and on a Mac. */
function writes(key: string, { alt, ctrl, meta }: HeldKeys, isMac: boolean): boolean {
  if ([...key].length !== 1 || meta) return false;
  return isMac ? !ctrl : Boolean(alt) === Boolean(ctrl);
}

export function keyEvent(act: KeyAct): Record<string, unknown> {
  const { key, code, keyCode, bits } = onThisSystem(act);
  const isDown = act.type === 'down';
  const isWritten = writes(act.key, act.keys ?? {}, act.isMac === true);
  const text = !isDown ? undefined : isWritten ? act.key : key === 'Enter' && (bits & ~SHIFT) === 0 ? '\r' : undefined;
  const edit = isDown && !isWritten && (bits & (CTRL | META)) !== 0 && (bits & ALT) === 0 ? EDITS[key.toLowerCase()] : undefined;
  const command = edit === 'undo' && (bits & SHIFT) !== 0 ? 'redo' : edit;
  return {
    type: isDown ? (text === undefined ? 'rawKeyDown' : 'keyDown') : 'keyUp',
    key,
    ...(code ? { code } : {}),
    ...(keyCode ? { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode } : {}),
    // The held keys of a character that is there already would make a shortcut of it.
    modifiers: isWritten ? bits & SHIFT : bits,
    ...(act.location ? { location: act.location === 3 ? 0 : act.location, isKeypad: act.location === 3 } : {}),
    ...(act.isRepeat ? { autoRepeat: true } : {}),
    ...(text === undefined ? {} : { text, unmodifiedText: text }),
    ...(command ? { commands: [command] } : {}),
  };
}

/** A box that the page opened answers what brought it up only once it is closed. It was done all the same. */
export async function untilBox(done: Promise<unknown>): Promise<void> {
  await done.catch((err: unknown) => {
    if (!(err instanceof PageBoxOpenError) || err.interrupted === undefined) throw err;
  });
}

const pressKey = async (cdp: CdpSessionClient, key: string, code: string, keyCode: number): Promise<void> => {
  const about = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await untilBox(cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...about }));
  await untilBox(cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...about }));
};

/** Closes the window that the browser has opened for a list or a date. The page hears nothing of it. */
export const closeOwnWindow = (cdp: CdpSessionClient): Promise<void> => pressKey(cdp, 'Escape', 'Escape', 27);

export type PointAct = Extract<BrowserAct, { readonly kind: 'move' | 'press' | 'release' | 'wheel' | 'touch' | 'key' | 'text' | 'compose' | 'delete' }>;

export async function doInput(cdp: CdpSessionClient, act: PointAct): Promise<void> {
  switch (act.kind) {
    case 'move':
      return untilBox(cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: act.x, y: act.y, modifiers: bitsOf(act.keys),
        ...(act.held ? { button: act.held, buttons: HELD_BUTTONS[act.held] } : {}),
      }));
    case 'press':
    case 'release':
      return untilBox(cdp.send('Input.dispatchMouseEvent', {
        type: act.kind === 'press' ? 'mousePressed' : 'mouseReleased',
        x: act.x, y: act.y, button: act.button, clickCount: act.clicks, modifiers: bitsOf(act.keys),
        buttons: act.kind === 'press' ? HELD_BUTTONS[act.button] : 0,
      }));
    case 'wheel':
      return untilBox(cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: act.x, y: act.y, deltaX: act.dx, deltaY: act.dy, modifiers: bitsOf(act.keys) }));
    case 'touch': {
      // An end names no finger. When one is lifted and another stays, that is a move with those that are left.
      const type = act.type === 'cancel' ? 'touchCancel' : act.points.length === 0 ? 'touchEnd' : act.type === 'start' ? 'touchStart' : 'touchMove';
      return untilBox(cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchCancel' ? [] : act.points }));
    }
    case 'key':
      return untilBox(cdp.send('Input.dispatchKeyEvent', keyEvent(act)));
    case 'text':
      return untilBox(cdp.send('Input.insertText', { text: act.text }));
    case 'compose':
      return untilBox(cdp.send('Input.imeSetComposition', { text: act.text, selectionStart: act.text.length, selectionEnd: act.text.length }));
    case 'delete':
      for (let i = 0; i < act.count; i += 1) await pressKey(cdp, 'Backspace', 'Backspace', 8);
  }
}
