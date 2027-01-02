import { withinLimit } from '@goodvibes/sandbox';
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost, FrameAddress } from './controller-host.ts';
import { PageBoxOpenError } from './page-dialog.ts';
import { FIND_ELEMENT_DEEP_HELPER, keyPressEvent, RICH_FIELD_OF_HELPER } from './snapshot.ts';

/** The browser tells a page of a new selection with the next picture it draws. A page that isn't drawn is not waited for. */
const SELECTED_WITHIN_MS = 300;
const TELLS_AGAIN_MS = 5;
/** How long an editor may take to show what was typed. */
const SHOWS_WITHIN_MS = 1_500;
const LOOK_AGAIN_MS = 50;

/** The key that a page hears of when text comes from something else than keys, such as an input method. */
export const NO_KEY = { key: 'Process', windowsVirtualKeyCode: 229 };

/**
 * `tellKeyUp(el, text)` tells a page that the last key of this text has come up, once the text is in the field. Some pages
 * look at a code or a card only then, and let their button be used after that.
 */
export const KEY_UP_HELPER = `function tellKeyUp(el, text) {
    const key = text.slice(-1);
    const isDigit = /^[0-9]$/.test(key);
    el.dispatchEvent(new KeyboardEvent('keyup', {
      key: isDigit ? key : ${JSON.stringify(NO_KEY.key)}, code: isDigit ? 'Digit' + key : '', keyCode: isDigit ? key.charCodeAt(0) : ${NO_KEY.windowsVirtualKeyCode},
      bubbles: true, cancelable: true, composed: true,
    }));
  }`;

const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

const valueOf = ({ evalRes }: { readonly evalRes: Record<string, unknown> }): unknown =>
  (evalRes['result'] as { readonly value?: unknown } | undefined)?.value;

/** Puts text in at the cursor or in place of the selection: by a paste, which the page can take itself, or else without one. */
export const pasteAt = (el: string, text: string): string => `(() => {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', ${text});
  const goesOn = ${el}.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true }));
  return !goesOn || ${el}.ownerDocument.execCommand('insertText', false, ${text});
})()`;

/**
 * Writes a field for rich text anew. The text comes in as from a keyboard, so that an editor which keeps it itself hears of
 * it and can take it back. `unshown` when the field got it and shows nothing new, as one that only passes it on.
 */
export async function typeRichText(
  host: BrowserControllerHost,
  cdp: CdpSessionClient,
  selector: string,
  text: string,
  frame: FrameAddress | undefined,
): Promise<'ok' | 'missing' | 'rejected' | 'unshown'> {
  const wanted = text.replace(/\r\n?/g, '\n');
  const ready = valueOf(await host.evaluateInIsolatedWorld(cdp, `(() => {
    ${FIND_ELEMENT_DEEP_HELPER}
    ${RICH_FIELD_OF_HELPER}
    const el = findEl(${JSON.stringify(selector)});
    if (!el || !el.isContentEditable) return 'missing';
    const field = richFieldOf(el);
    const doc = field.ownerDocument;
    const root = field.getRootNode();
    const selection = root.getSelection ? root.getSelection() : doc.getSelection();
    const place = () => (selection ? [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset] : []);
    const typed = { field, before: field.innerText, isHeard: false, isSelectionTold: false };
    globalThis.__gv_typed = typed;
    const old = place();
    doc.addEventListener('selectionchange', () => { typed.isSelectionTold = true; }, { once: true });
    field.focus();
    doc.execCommand('selectAll');
    if (place().every((each, i) => each === old[i])) typed.isSelectionTold = true;
    doc.defaultView.addEventListener('beforeinput', () => { typed.isHeard = true; }, { capture: true, once: true });
    return typed.before.trim() ? 'full' : 'empty';
  })()`, { ...frame, action: true }));
  if (ready !== 'full' && ready !== 'empty') return 'missing';
  if (wanted === '' && ready === 'empty') return 'ok';
  // An editor hears of the new selection a moment later, and until then it would write over the old one.
  for (const from = Date.now(); Date.now() - from < SELECTED_WITHIN_MS; await wait(TELLS_AGAIN_MS)) {
    if (valueOf(await host.evaluateInIsolatedWorld(cdp, 'globalThis.__gv_typed.isSelectionTold', frame)) === true) break;
  }

  /** `nothing` when not a letter has come to the field, `heard` when it has and nothing new shows. */
  const look = async (): Promise<unknown> => valueOf(await host.evaluateInIsolatedWorld(cdp, `(() => {
    const { field, before, isHeard } = globalThis.__gv_typed;
    const [old, now, wanted] = [before, field.innerText, ${JSON.stringify(wanted)}].map((each) => each.replace(/\\s+/g, ''));
    return now !== old || (isHeard && now.includes(wanted)) ? 'shown' : isHeard ? 'heard' : 'nothing';
  })()`, { ...frame, isHeard: true }));
  const lookUntilShown = async (isWaitedFor: (seen: unknown) => boolean): Promise<unknown> => {
    let seen = await look();
    for (const from = Date.now(); isWaitedFor(seen) && Date.now() - from < SHOWS_WITHIN_MS; seen = await look()) await wait(LOOK_AGAIN_MS);
    return seen;
  };

  try {
    // Editors keep what was there before for Undo when a key goes down, and some pages look at a field when one comes up.
    const key = wanted === '' ? keyPressEvent('Backspace') : NO_KEY;
    // Something else may have the focus once the user has had the browser. It all goes in anew, so it can begin once more.
    const again = (): ReturnType<typeof typeRichText> => typeRichText(host, cdp, selector, text, frame);
    if (await host.untilAgents()) return again();
    await withinLimit(cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key }), host.stop);
    if (await host.untilAgents()) return again();
    await withinLimit(Promise.all([
      ...(wanted === '' ? [] : [cdp.send('Input.insertText', { text: wanted })]),
      cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }),
    ]), host.stop);
    let seen = await lookUntilShown((each) => each === 'heard');
    if (seen === 'nothing') {
      if (await host.untilAgents()) return again();
      const isIn = valueOf(await host.evaluateInIsolatedWorld(cdp, `(() => {
        const { field } = globalThis.__gv_typed;
        return ${wanted === '' ? 'field.ownerDocument.execCommand(\'delete\')' : pasteAt('field', JSON.stringify(wanted))} ? 'in' : 'rejected';
      })()`, { ...frame, action: true }));
      if (isIn === 'rejected') return 'rejected';
      seen = await lookUntilShown((each) => each !== 'shown');
    }
    return seen === 'shown' ? 'ok' : 'unshown';
  } catch (err) {
    if (err instanceof PageBoxOpenError) return 'ok'; // What was typed has opened a box.
    throw err;
  }
}
