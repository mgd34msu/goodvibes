/** What is written on a real keyboard, with an input method or on the keyboard of a screen, as the acts it is in a page of the browser. */
import type { BrowserAct, FieldKind, HeldKeys } from '@goodvibes/contracts/browser-view';
import { MOD_KEY } from './shortcut-registry.ts';

const isMac = MOD_KEY === 'Cmd';

/** Those of the browser that GoodVibes itself is shown in. */
const OWN_KEYS: ReadonlySet<string> = new Set(['F11', 'F12']);
const ZOOM_KEYS: ReadonlySet<string> = new Set(['+', '-', '=', '0']);

export const heldKeys = ({ altKey, ctrlKey, metaKey, shiftKey }: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): HeldKeys => ({
  ...(altKey ? { alt: true } : {}), ...(ctrlKey ? { ctrl: true } : {}), ...(metaKey ? { meta: true } : {}), ...(shiftKey ? { shift: true } : {}),
});

/** A key that an input method works with, or that a keyboard on the screen doesn't name. What it writes comes as text. */
const isUnnamed = ({ isComposing, key, keyCode }: KeyboardEvent): boolean => (
  isComposing || keyCode === 229 || key === 'Process' || key === 'Dead' || key === 'Unidentified'
);

/**
 * What a key does in the page. Undefined for one that the browser of the user is to handle: what it writes or pastes comes
 * as text, or it is for that browser itself.
 */
export function actsOfKey(event: KeyboardEvent): readonly BrowserAct[] | undefined {
  const { altKey, code, ctrlKey, key, keyCode, location, metaKey, repeat, shiftKey, type } = event;
  if (isUnnamed(event) || OWN_KEYS.has(key)) return undefined;
  const isDown = type === 'keydown';
  const hasMod = isMac ? metaKey && !ctrlKey : ctrlKey && !altKey && !metaKey;
  const letter = key.toLowerCase();
  if (hasMod && (letter === 'v' || ZOOM_KEYS.has(key))) return undefined;
  if (key === 'Insert' && shiftKey && !ctrlKey) return undefined;
  if (key === 'F5' || (hasMod && letter === 'r')) return isDown && !repeat ? [{ kind: 'reload' }] : [];
  const isWay = !shiftKey && (isMac ? hasMod && !altKey : altKey && !ctrlKey && !metaKey);
  const [back, forward] = isMac ? ['[', ']'] : ['ArrowLeft', 'ArrowRight'];
  if (isWay && (key === back || key === forward)) return isDown && !repeat ? [{ kind: key === back ? 'back' : 'forward' }] : [];
  const pressed: BrowserAct = {
    kind: 'key', type: isDown ? 'down' : 'up', key, code, keyCode, keys: heldKeys(event),
    ...(location ? { location } : {}), ...(repeat ? { isRepeat: true } : {}), ...(isMac ? { isMac: true } : {}),
  };
  if (isDown && !repeat && hasMod && (letter === 'c' || letter === 'x')) return [pressed, { kind: letter === 'c' ? 'copy' : 'cut' }];
  return [pressed];
}

/** Letters as they are deleted one by one, such as a smiley that is made of several characters. */
const lettersIn = (text: string): number => (
  typeof Intl.Segmenter === 'function' ? [...new Intl.Segmenter().segment(text)].length : [...text].length
);

const ENTER = { key: 'Enter', code: 'Enter', keyCode: 13 } as const;

/** What made one text of another in the hidden field: the keyboard of a screen also changes words that are there already. */
export function actsOfChange(before: string, now: string): readonly BrowserAct[] {
  let same = 0;
  while (same < before.length && same < now.length && before[same] === now[same]) same += 1;
  // Never between the two halves of a character
  if (same > 0 && /[\uD800-\uDBFF]/.test(before[same - 1]!)) same -= 1;
  const gone = lettersIn(before.slice(same));
  const added = now.slice(same).split('\n');
  return [
    ...(gone > 0 ? [{ kind: 'delete', count: gone } as const] : []),
    ...added.flatMap((text, i): readonly BrowserAct[] => [
      ...(i > 0 ? [{ kind: 'key', type: 'down', ...ENTER } as const, { kind: 'key', type: 'up', ...ENTER } as const] : []),
      ...(text ? [{ kind: 'text', text } as const] : []),
    ]),
  ];
}

export interface KeyboardFor {
  readonly inputMode: 'text' | 'email' | 'numeric' | 'decimal' | 'tel' | 'url' | 'search';
  readonly autoComplete: string;
  readonly autoCapitalize: 'none' | 'sentences';
  /** Words are suggested and put right. */
  readonly helps: boolean;
}

const PLAIN: KeyboardFor = { inputMode: 'text', autoComplete: 'off', autoCapitalize: 'none', helps: false };

/** Which keyboard a phone shows for a field of the page. */
export function keyboardFor(kind: FieldKind | undefined): KeyboardFor {
  switch (kind) {
    case 'email':
    case 'tel':
    case 'url':
    case 'decimal':
      return { ...PLAIN, inputMode: kind };
    case 'search':
      return { ...PLAIN, inputMode: 'search', helps: true };
    case 'number':
      return { ...PLAIN, inputMode: 'numeric' };
    case 'code':
      return { ...PLAIN, autoComplete: 'one-time-code' };
    case 'pin':
      return { ...PLAIN, inputMode: 'numeric', autoComplete: 'one-time-code' };
    case 'password':
      return PLAIN;
    default:
      return { ...PLAIN, autoCapitalize: 'sentences', helps: true };
  }
}
