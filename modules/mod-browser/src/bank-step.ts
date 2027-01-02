/** For `mod-payments` only: does on the page or in the frame of the buyer's bank what that asks for when it checks a payment. */
import { UserHasBrowserError } from './browser-views.ts';
import { noteNewName } from './controller-actions.ts';
import type { BrowserControllerHost } from './controller-host.ts';
import { isFrameSeen } from './frames.ts';
import { PRESS_BY_SCRIPT_HELPER } from './mouse-press.ts';
import { PageHeldError } from './page-hold-guard.ts';
import { PageBoxOpenError } from './page-dialog.ts';
import { KEY_UP_HELPER } from './rich-text.ts';
import { FIND_ELEMENT_DEEP_HELPER, NAME_NOW_HELPER, SEEN_HELPER } from './snapshot.ts';
import { parsePinnedHttpsOrigin } from './url-guard.ts';

export interface BankCheckPages {
  /** All that the purchase needs. */
  readonly pages: readonly string[];
  /** The one the bank asks on, when it was found. */
  readonly askedOn?: string | undefined;
  /** The chat in which the user answers. */
  readonly chat: string;
}

/** What to do there, in this order. The refs are those of the last snapshot. */
export interface BankStep {
  /** The address of the bank's page or frame when it was looked at. */
  readonly url: string;
  readonly field?: { readonly ref: string; readonly text: string } | undefined;
  /** An option of a list by its text or its value, or without that a choice to be marked. */
  readonly choice?: { readonly ref: string; readonly option?: string | undefined } | undefined;
  readonly button?: { readonly ref: string } | undefined;
}

export interface BankStepResult {
  readonly isTyped: boolean;
  readonly isChosen: boolean;
  readonly isPressed: boolean;
  /** Why it went no further. What is not said to be done was not done. */
  readonly problem?: string | undefined;
}

type Look = 'ok' | 'disabled' | 'unseen' | 'gone' | 'taken';

/** A bank often allows its button only once the code is in. */
const BUTTON_WAIT_MS = 3_000;
const BUTTON_CHECK_MS = 100;

const LOOK_AGAIN = 'Look at the page again with browser_snapshot.';
const PROBLEMS: Readonly<Record<Exclude<Look, 'ok'>, string>> = {
  gone: `is not there any more, or the bank shows another page by now. ${LOOK_AGAIN}`,
  unseen: `can't be seen on the page. ${LOOK_AGAIN}`,
  disabled: 'can\'t be used yet. The bank may want something else first.',
  taken: 'was not used, because the user has taken the browser over meanwhile.',
};

/**
 * `typeText(el, text)` types as a person does, a code also into several boxes that take a part of it each, and says whether
 * it is there now.
 */
const TYPE_HELPER = `function typeText(el, text) {
    const tell = (target, type) => target.dispatchEvent(new Event(type, { bubbles: true }));
    const plain = (value) => String(value || '').replace(/[\\s-]+/g, '');
    const write = (box, part) => {
      const ways = [
        () => { box.select(); box.ownerDocument.execCommand('insertText', false, part); },
        () => { box.value = part; tell(box, 'input'); },
      ];
      for (const way of ways) {
        box.focus();
        try { way(); } catch { /* A field of numbers can't be selected. */ }
        if (plain(box.value) !== plain(part)) continue;
        tellKeyUp(box, part);
        tell(box, 'change');
        return true;
      }
      return false;
    };
    const size = el.maxLength;
    if (size > 0 && size < text.length) text = plain(text);
    if (!(size > 0 && size < text.length)) return write(el, text);
    const all = Array.from(el.getRootNode().querySelectorAll('input')).filter((box) => box.maxLength === size && !box.disabled && isSeen(box));
    const boxes = all.slice(all.indexOf(el), all.indexOf(el) + Math.ceil(text.length / size));
    if (boxes[0] !== el || boxes.length * size < text.length) return false;
    // A box can hand on what it gets, so what counts is what stands in them in the end.
    boxes.forEach((box, i) => write(box, text.slice(i * size, (i + 1) * size)));
    return plain(boxes.map((box) => box.value).join('')) === plain(text);
  }`;

const typing = (text: string): string => `${KEY_UP_HELPER} ${TYPE_HELPER}
  if (!/^(?:textarea|input)$/i.test(el.tagName) || /^(?:checkbox|radio|submit|button|image|reset|file|hidden|range|color)$/i.test(el.type)) return 'noField';
  return typeText(el, ${JSON.stringify(text)}) ? 'ok' : 'rejected';`;

const choosing = (option: string | undefined): string => (option === undefined
  ? `if (!/^(?:checkbox|radio)$/i.test(el.type || '')) return 'noChoice';
  if (!el.checked) el.click();
  return el.checked ? 'ok' : 'rejected';`
  : `if (el.tagName.toLowerCase() !== 'select') return 'noChoice';
  const plain = (text) => String(text || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const wanted = plain(${JSON.stringify(option)});
  const free = Array.from(el.options).filter((each) => !each.disabled);
  const pick = free.find((each) => plain(each.text) === wanted) || free.find((each) => plain(each.value) === wanted);
  if (!pick) return 'noOption' + JSON.stringify(free.slice(0, 40).map((each) => plain(each.text || each.value).slice(0, 80)));
  el.selectedIndex = pick.index;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';`);

export async function bankStepImpl(host: BrowserControllerHost, pageId: string, step: BankStep): Promise<BankStepResult> {
  const { page, cdp } = host.requireCdp(pageId);
  const origin = parsePinnedHttpsOrigin(step.url);
  const done = { isTyped: false, isChosen: false, isPressed: false };
  const stop = (problem: string): BankStepResult => ({ ...done, problem });

  /** Runs in the bank's own page or frame, and only while it is still that one. */
  const run = async (ref: string, action?: string): Promise<{ readonly status: string; readonly name?: string | undefined }> => {
    const control = host.controlSnapshots.get(pageId)?.controls.find((each) => each.ref === ref);
    const placed = host.controlFrames.get(pageId)?.get(ref);
    if (!control || !origin || parsePinnedHttpsOrigin(placed?.url ?? step.url) !== origin) return { status: 'gone' };
    if (placed && !await isFrameSeen(cdp, placed).catch(() => false)) return { status: 'unseen' };
    const { evalRes } = await host.evaluateInIsolatedWorld(cdp, `(() => {
      ${FIND_ELEMENT_DEEP_HELPER}
      ${NAME_NOW_HELPER}
      ${SEEN_HELPER}
      if (location.origin !== ${JSON.stringify(origin)}) return { status: 'gone' };
      const el = findEl(${JSON.stringify(host.resolveInternalSelector(pageId, control))});
      if (!el || el.tagName.toLowerCase() !== ${JSON.stringify(control.tag)}) return { status: 'gone' };
      const name = nameNow(el);
      // A choice is often drawn by its label, with the real one out of sight.
      if (!isSeen(el) && !Array.from(el.labels || []).some(isSeen)) return { status: 'unseen', name };
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { status: 'disabled', name };
      return { status: ${action === undefined ? '\'ok\'' : `(() => { ${action} })()`}, name };
    })()`, { ...placed?.address, ...(action === undefined ? {} : { action: true }) });
    const value = (evalRes['result'] as { readonly value?: unknown } | undefined)?.value;
    if (value === 'ok') return { status: 'ok' }; // It has opened a box.
    return typeof value === 'object' && value !== null && 'status' in value ? value as { readonly status: string; readonly name?: string } : { status: 'gone' };
  };
  /** Nothing has happened yet when it gives back a problem. */
  const look = async (ref: string): Promise<string | undefined> => {
    let seen = await run(ref).catch(() => ({ status: 'gone', name: undefined }));
    for (const from = Date.now(); seen.status === 'disabled' && Date.now() - from < BUTTON_WAIT_MS;) {
      await new Promise<void>((resolve) => { setTimeout(resolve, BUTTON_CHECK_MS); });
      seen = await run(ref).catch(() => ({ status: 'gone', name: undefined }));
    }
    if (seen.status !== 'ok') return `${ref} ${PROBLEMS[seen.status as Exclude<Look, 'ok'>]}`;
    return noteNewName(host, page, ref, seen.name);
  };
  /** The page can go on at once and take its answer with it. Then it is done as well. */
  const act = (ref: string, action: string): Promise<string> => run(ref, action).then(({ status }) => status, (err: unknown) => {
    if (err instanceof PageHeldError || err instanceof PageBoxOpenError) throw err;
    return err instanceof UserHasBrowserError ? 'taken' : 'ok';
  });

  if (step.field) {
    const { ref, text } = step.field;
    const problem = await look(ref);
    if (problem !== undefined) return stop(problem);
    const status = await act(ref, typing(text));
    if (status === 'noField') return stop(`Nothing can be typed into ${ref}.`);
    if (status === 'rejected') return stop(`${ref} did not take what was typed. A field for a date takes it as 2026-01-31.`);
    if (status !== 'ok') return stop(`${ref} ${PROBLEMS[status as Exclude<Look, 'ok'>]}`);
    done.isTyped = true;
  }
  if (step.choice) {
    const { ref, option } = step.choice;
    const problem = await look(ref);
    if (problem !== undefined) return stop(problem);
    const status = await act(ref, choosing(option));
    if (status.startsWith('noOption')) {
      const options = (JSON.parse(status.slice('noOption'.length)) as string[]).map((each) => `"${each}"`).join(', ');
      return stop(host.scrubForPage(`${ref} has no choice "${option}". The choices are: ${options || 'none'}.`, pageId, page.sessionId));
    }
    if (status === 'noChoice') return stop(`${ref} is no ${option === undefined ? 'choice that can be marked' : 'list to choose from'}.`);
    if (status !== 'ok') return stop(`The choice ${ref} could not be made. ${LOOK_AGAIN}`);
    done.isChosen = true;
  }
  if (step.button) {
    const { ref } = step.button;
    const problem = await look(ref);
    if (problem !== undefined) {
      // Some banks go on by themselves as soon as the code is in, and then the field is gone too.
      const isGoneOn = step.field !== undefined && (await run(step.field.ref).catch(() => ({ status: 'gone' }))).status === 'gone';
      return isGoneOn ? done : stop(problem);
    }
    const status = await act(ref, `${PRESS_BY_SCRIPT_HELPER} pressByScript(el); return 'ok';`);
    if (status !== 'ok') return stop(`${ref} ${PROBLEMS[status as Exclude<Look, 'ok'>]}`);
    done.isPressed = true;
  }
  return done;
}
