/** The picture of a page in the browser, in which the user clicks, types and scrolls as in the page itself. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type ReactNode, type RefObject } from 'react';
import type { BrowserAct, BrowserState, MouseButton, PageRect, TextPlace } from '@goodvibes/contracts/browser-view';
import type { ShownPicture } from '@goodvibes/client-runtime/browser-page-view';
import type { WebLook } from '../lib/browser-view-state.ts';
import { actsOfChange, actsOfKey, heldKeys, keyboardFor } from '../lib/page-key-events.ts';
import { useTouch } from '../lib/touch-keyboard.ts';

const BUTTONS: readonly MouseButton[] = ['left', 'middle', 'right', 'back', 'forward'];
/** A finger that moves less than this and is lifted soon has tapped. */
const TAP_PX = 10;
const TAP_MS = 500;
/** Lines the hidden field begins with, so that the keyboard of a phone has something to delete, and takes what comes next for a new sentence. */
const BASE = '\n'.repeat(64);
/** The field is filled again once so little of them is left, or so much was written. */
const LEAST_BASE = 16;
const MOST_WRITTEN = 2_000;
/** Below this, a phone makes the whole page larger when the field is written in. */
const LEAST_FONT_PX = 16;
const LINE_PX = 16;

/** Where the picture lies in its box, and how large a pixel of the page is there. */
export interface Placed {
  readonly left: number;
  readonly scale: number;
  readonly width: number;
  readonly height: number;
}

function placeIn(box: { readonly width: number; readonly height: number }, { width, height }: { readonly width: number; readonly height: number }, isUsed: boolean): Placed {
  const wide = box.width / width;
  // While the page is laid out anew for a window that has become lower, the picture is not made smaller for a moment.
  const scale = isUsed && width === Math.round(box.width) ? 1 : Math.min(wide, box.height / height);
  return { scale, left: Math.max(0, (box.width - width * scale) / 2), width: width * scale, height: height * scale };
}

export function BrowserStage({ look, state, typing, children }: {
  readonly look: WebLook;
  readonly state: BrowserState | undefined;
  /** Gets the hidden field that is written in. */
  readonly typing: RefObject<HTMLTextAreaElement | null>;
  /** What stands over the page, with where the picture lies. */
  readonly children: (placed: Placed | undefined) => ReactNode;
}) {
  const isTouch = useTouch();
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [placed, setPlaced] = useState<Placed>();
  const isUsed = state?.control.who === 'here';
  const now = useRef({ isUsed, state, placed, written: BASE, isComposing: false, down: new Map<string, BrowserAct>() }).current;
  now.isUsed = isUsed;
  now.state = state;

  /* The picture */

  const settle = useCallback((): void => {
    const { shown } = look;
    if (!box.current || !shown) return;
    const { clientWidth: width, clientHeight: height } = box.current;
    const next = placeIn({ width, height }, shown, now.isUsed);
    const last = now.placed;
    if (last && last.left === next.left && last.width === next.width && last.height === next.height) return;
    now.placed = next;
    setPlaced(next);
  }, [look, now]);

  useLayoutEffect(() => look.onPicture(({ image }: ShownPicture<ImageBitmap>) => {
    const onto = canvas.current;
    if (!onto) return;
    if (onto.width !== image.width || onto.height !== image.height) {
      onto.width = image.width;
      onto.height = image.height;
    }
    onto.getContext('2d', { alpha: false })?.drawImage(image, 0, 0);
    settle();
  }), [look, settle]);
  useLayoutEffect(settle, [isUsed, settle]);

  // Pictures only come while somebody sees them.
  useEffect(() => {
    const ask = (): void => {
      const { clientWidth: width = 0, clientHeight: height = 0 } = box.current ?? {};
      if (document.hidden || width < 1 || height < 1) {
        look.rest();
        return;
      }
      look.look({ width, height, density: window.devicePixelRatio, isTouch });
      settle();
    };
    const sizes = new ResizeObserver(ask);
    if (box.current) sizes.observe(box.current);
    ask();
    document.addEventListener('visibilitychange', ask);
    window.addEventListener('pageshow', ask);
    // The density changes when the window goes to another screen, or is zoomed.
    window.addEventListener('resize', ask);
    return () => {
      sizes.disconnect();
      document.removeEventListener('visibilitychange', ask);
      window.removeEventListener('pageshow', ask);
      window.removeEventListener('resize', ask);
      look.rest();
    };
  }, [look, isTouch, settle]);

  /* Mouse and fingers */

  useEffect(() => {
    const stage = box.current;
    if (!stage) return undefined;
    const at = ({ clientX, clientY }: { readonly clientX: number; readonly clientY: number }): { readonly x: number; readonly y: number } | undefined => {
      const rect = canvas.current?.getBoundingClientRect();
      const { shown } = look;
      if (!rect || !shown || rect.width === 0) return undefined;
      return { x: ((clientX - rect.left) * shown.width) / rect.width, y: ((clientY - rect.top) * shown.height) / rect.height };
    };
    const isOnPage = (event: Event): boolean => now.isUsed && !(event.target instanceof Element && event.target.closest('[data-over]'));
    const write = (): void => { typing.current?.focus({ preventScroll: true }); };
    let held: MouseButton | undefined;

    const onMouseDown = (event: MouseEvent): void => {
      const place = at(event);
      const button = BUTTONS[event.button];
      if (!isOnPage(event) || !place || !button) return;
      event.preventDefault();
      write();
      held = button;
      look.act({ kind: 'move', ...place, keys: heldKeys(event) });
      look.act({ kind: 'press', ...place, button, clicks: Math.max(1, event.detail), keys: heldKeys(event) });
    };
    const onMouseMove = (event: MouseEvent): void => {
      const place = at(event);
      if (!place || !now.isUsed || (held === undefined && !(event.target instanceof Node && stage.contains(event.target) && isOnPage(event)))) return;
      look.act({ kind: 'move', ...place, ...(held ? { held } : {}), keys: heldKeys(event) });
    };
    const onMouseUp = (event: MouseEvent): void => {
      const button = BUTTONS[event.button];
      const place = at(event);
      if (held === undefined || button !== held || !place) return;
      event.preventDefault();
      held = undefined;
      if (now.isUsed) look.act({ kind: 'release', ...place, button, clicks: Math.max(1, event.detail), keys: heldKeys(event) });
    };
    // The buttons for back and forward are for the page here.
    const onAuxClick = (event: MouseEvent): void => { if (isOnPage(event)) event.preventDefault(); };
    const onWheel = (event: WheelEvent): void => {
      const place = at(event);
      // Held Ctrl is also how a trackpad tells of two fingers that part. The size of the page is up to the user's own browser.
      if (!isOnPage(event) || !place || event.ctrlKey) return;
      event.preventDefault();
      const { deltaMode, deltaX, deltaY, shiftKey } = event;
      const each = deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PX : deltaMode === WheelEvent.DOM_DELTA_PAGE ? stage.clientHeight : 1;
      const isAcross = shiftKey && deltaX === 0;
      look.act({ kind: 'wheel', ...place, dx: (isAcross ? deltaY : deltaX) * each, dy: (isAcross ? 0 : deltaY) * each, keys: heldKeys(event) });
    };

    const fingers = new Map<number, { readonly id: number; readonly x: number; readonly y: number }>();
    let tap: { readonly x: number; readonly y: number; readonly at: number } | undefined;
    let tapped: { readonly onto: TextPlace | undefined } | undefined;
    const points = (): readonly { readonly id: number; readonly x: number; readonly y: number }[] => [...fingers.values()];
    const onPointerDown = (event: PointerEvent): void => {
      const place = at(event);
      // A pen beside a mouse works like one.
      if (event.pointerType === 'mouse' || (event.pointerType === 'pen' && !isTouch) || !isOnPage(event) || !place) return;
      stage.setPointerCapture(event.pointerId);
      // The lowest number that is free, as the browser counts them.
      let id = 0;
      while (points().some((finger) => finger.id === id)) id += 1;
      fingers.set(event.pointerId, { id, ...place });
      tap = fingers.size === 1 ? { x: event.clientX, y: event.clientY, at: event.timeStamp } : undefined;
      if (isTouch) look.act({ kind: 'touch', type: 'start', points: points() });
    };
    const onPointerMove = (event: PointerEvent): void => {
      const finger = fingers.get(event.pointerId);
      const place = at(event);
      if (!finger || !place) return;
      if (tap && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > TAP_PX) tap = undefined;
      fingers.set(event.pointerId, { id: finger.id, ...place });
      if (isTouch) look.act({ kind: 'touch', type: 'move', points: points() });
      // The page of a computer with a mouse is scrolled by the finger.
      else if (!tap && fingers.size === 1) look.act({ kind: 'wheel', ...place, dx: finger.x - place.x, dy: finger.y - place.y });
    };
    const onPointerUp = (event: PointerEvent): void => {
      const finger = fingers.get(event.pointerId);
      if (!finger || !fingers.delete(event.pointerId)) return;
      const isTap = event.type === 'pointerup' && tap !== undefined && event.timeStamp - tap.at < TAP_MS;
      tap = undefined;
      const { x, y } = finger;
      if (isTouch) {
        look.act({ kind: 'touch', type: event.type === 'pointerup' ? 'end' : 'cancel', points: points() });
      } else if (isTap) {
        for (const kind of ['press', 'release'] as const) look.act({ kind, x, y, button: 'left', clicks: 1 });
      }
      const isIn = (place: PageRect): boolean => x >= place.x && x <= place.x + place.width && y >= place.y && y <= place.y + place.height;
      if (isTap && isTouch) tapped = { onto: now.state?.textPlaces?.find(isIn) };
      else if (isTap) write();
    };
    // Without this a tap also comes as a click of the mouse, and a long press opens the menu of the user's own browser.
    const onTouch = (event: TouchEvent): void => {
      if (isOnPage(event) && event.cancelable) event.preventDefault();
      const field = typing.current;
      if (event.type !== 'touchend' || !tapped || !field) return;
      const { onto } = tapped;
      tapped = undefined;
      // The keyboard of a phone only opens with the tap itself, so where one can write has to be known before.
      if (onto) {
        const { inputMode, autoComplete } = keyboardFor(onto.kind);
        Object.assign(field, { inputMode, autocomplete: autoComplete });
        write();
      } else field.blur();
    };
    const onMenu = (event: MouseEvent): void => { if (isOnPage(event)) event.preventDefault(); };

    stage.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    stage.addEventListener('auxclick', onAuxClick);
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('pointerdown', onPointerDown);
    stage.addEventListener('pointermove', onPointerMove);
    stage.addEventListener('pointerup', onPointerUp);
    stage.addEventListener('pointercancel', onPointerUp);
    stage.addEventListener('touchstart', onTouch, { passive: false });
    stage.addEventListener('touchend', onTouch, { passive: false });
    stage.addEventListener('contextmenu', onMenu);
    return () => {
      stage.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      stage.removeEventListener('auxclick', onAuxClick);
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('pointerdown', onPointerDown);
      stage.removeEventListener('pointermove', onPointerMove);
      stage.removeEventListener('pointerup', onPointerUp);
      stage.removeEventListener('pointercancel', onPointerUp);
      stage.removeEventListener('touchstart', onTouch);
      stage.removeEventListener('touchend', onTouch);
      stage.removeEventListener('contextmenu', onMenu);
    };
  }, [look, isTouch, now, typing]);

  /* What is written */

  const emptyField = useCallback((): void => {
    const field = typing.current;
    if (!field) return;
    field.value = BASE;
    field.setSelectionRange(BASE.length, BASE.length);
    now.written = BASE;
  }, [now, typing]);

  useEffect(() => {
    const field = typing.current;
    if (!field) return undefined;
    // A key that is let go elsewhere isn't held in the page for good.
    const letGo = (): void => {
      for (const act of now.down.values()) if (act.kind === 'key') look.act({ ...act, type: 'up' });
      now.down.clear();
    };
    // Before anything else on this page hears of the key, as what is typed is for the page in the picture.
    const onKey = (event: KeyboardEvent): void => {
      if (event.target !== field || !now.isUsed) return;
      const acts = actsOfKey(event);
      if (acts === undefined) {
        if (event.key.length > 1) return;
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      for (const act of acts) {
        look.act(act);
        if (act.kind !== 'key') continue;
        if (act.type === 'down') now.down.set(act.code || act.key, act);
        else now.down.delete(act.code || act.key);
      }
      // A Mac doesn't tell of the keys that were let go while Command was held.
      if (event.type === 'keyup' && event.key === 'Meta') letGo();
    };
    const onInput = (): void => {
      if (now.isComposing) return;
      for (const act of actsOfChange(now.written, field.value)) look.act(act);
      now.written = field.value;
      if (field.value.length < LEAST_BASE || field.value.length > BASE.length + MOST_WRITTEN) emptyField();
    };
    const onComposing = (event: CompositionEvent): void => {
      // A phone writes nearly everything that way, and changes words of before with it. There what is in the field counts.
      if (isTouch) return;
      now.isComposing = event.type !== 'compositionend';
      if (event.type === 'compositionstart') return;
      look.act(event.type === 'compositionend' && event.data ? { kind: 'text', text: event.data } : { kind: 'compose', text: event.data });
      if (event.type === 'compositionend') emptyField();
    };
    emptyField();
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    field.addEventListener('input', onInput);
    for (const name of ['compositionstart', 'compositionupdate', 'compositionend'] as const) field.addEventListener(name, onComposing);
    field.addEventListener('blur', letGo);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      field.removeEventListener('input', onInput);
      for (const name of ['compositionstart', 'compositionupdate', 'compositionend'] as const) field.removeEventListener(name, onComposing);
      field.removeEventListener('blur', letGo);
    };
  }, [look, isTouch, now, typing, emptyField]);

  const onPaste = (event: ClipboardEvent): void => {
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    const html = event.clipboardData.getData('text/html');
    if (text || html) look.act({ kind: 'paste', text, ...(html ? { html } : {}) });
  };

  // Who has just taken over can type at once.
  useEffect(() => {
    if (isUsed && !isTouch) typing.current?.focus({ preventScroll: true });
    if (!isUsed) typing.current?.blur();
  }, [isUsed, isTouch, typing]);

  const { field } = state ?? {};
  const keyboard = keyboardFor(field?.kind);
  const scale = placed?.scale ?? 1;
  // The last picture of a page that is gone isn't left standing.
  const hasPicture = placed !== undefined && state !== undefined && state.tabs.length > 0 && !state.isWithoutPicture;
  return (
    <div ref={box} className="gv-browser-stage" data-used={isUsed || undefined}>
      <canvas
        ref={canvas}
        role="img"
        aria-label={isUsed ? 'The page. What you click and type goes to it.' : 'The page the agent has open'}
        style={hasPicture ? { left: placed.left, width: placed.width, height: placed.height } : { width: 0, height: 0 }}
      />
      <textarea
        ref={typing}
        className="gv-browser-typing"
        aria-label="Type into the page"
        tabIndex={isUsed ? 0 : -1}
        inputMode={keyboard.inputMode}
        autoComplete={keyboard.autoComplete}
        autoCapitalize={keyboard.autoCapitalize}
        autoCorrect={keyboard.helps ? 'on' : 'off'}
        spellCheck={false}
        data-kept
        // No key that is typed here is a shortcut of GoodVibes.
        data-terminal-surface="true"
        // The window of an input method opens beside it.
        style={field && placed ? {
          left: placed.left + field.x * scale,
          top: field.y * scale,
          height: field.height * scale,
          fontSize: Math.max(LEAST_FONT_PX, field.height * scale * 0.6),
        } : { fontSize: LEAST_FONT_PX }}
        onPaste={onPaste}
      />
      {children(placed)}
    </div>
  );
}
