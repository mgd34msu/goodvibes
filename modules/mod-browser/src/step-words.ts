/** What a step of the agent on a page does, in words: for its row in the chat, for the card, and for what judges it. */
import { firstChars, shortTitle, type CallTarget } from '@goodvibes/contracts';
import { stripInvisibleFormatChars } from './order-submission.ts';
import type { PageBox } from './page-dialog.ts';
import { isFormSubmittingAction, type BrowserControlSnapshot } from './snapshot.ts';
import type { BrowserRefAction } from './url-guard.ts';

const MOST_NAME_CHARS = 80;
/** Enough for the text of a mail. */
const MOST_TEXT_CHARS = 2_000;

/** What is known of the page before the step, from the last look at it. */
export interface PageOfStep {
  /** Without what stands behind a `?`, which can hold a key. */
  readonly address: string;
  readonly control?: BrowserControlSnapshot | undefined;
  /** What the first button is called that sends the form of the control, as Enter in a field does. */
  readonly sendsWith?: string | undefined;
  readonly box?: PageBox | undefined;
}

export interface StepOnPage {
  readonly pageId: string;
  readonly action: BrowserRefAction | 'answer';
  readonly ref?: string | undefined;
  readonly selector?: string | undefined;
  readonly text?: string | undefined;
  readonly saved?: string | undefined;
  readonly value?: string | undefined;
  readonly key?: string | undefined;
  readonly deltaY?: number | undefined;
  readonly accept?: boolean | undefined;
}

interface StepInWords {
  /** With what is typed. */
  readonly label: string;
  readonly target: CallTarget | undefined;
}

const oneLine = (text: string): string => stripInvisibleFormatChars(text).replace(/\s+/g, ' ').trim();
/** A page gives its buttons any name, which must not read like the words around it. */
const named = (name: string): string => `"${shortTitle(oneLine(name), MOST_NAME_CHARS).replaceAll('"', '\'')}"`;

function typed(text: string): string {
  const line = oneLine(text);
  return line.length <= MOST_TEXT_CHARS ? `"${line}"` : `"${firstChars(line, MOST_TEXT_CHARS)}…" (${line.length.toLocaleString('en-US')} characters in all)`;
}

const isField = ({ role, tag, inputType = 'text' }: BrowserControlSnapshot): boolean => tag === 'textarea'
  || (tag === 'input' && !['submit', 'button', 'reset', 'image', 'checkbox', 'radio'].includes(inputType))
  || ['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(role);

/** What it does, without the text that goes into a field. */
function doing({ action, saved, text, value, key, deltaY, accept }: StepOnPage, it: string, { control, box }: Partial<PageOfStep>): string {
  switch (action) {
    case 'click': return `Click ${it}`;
    case 'type':
    case 'paste': {
      if (saved !== undefined) return `${action === 'type' ? 'Type' : 'Paste'} the saved ${named(saved)} into ${it}`;
      return action === 'type' && !text ? `Empty ${it}` : `${action === 'type' ? 'Type' : 'Paste'} into ${it}`;
    }
    case 'select': return `Choose ${named(value ?? text ?? '')} in ${it}`;
    case 'press': return `Press ${key ?? 'Enter'} ${control && isField(control) ? 'in' : 'on'} ${it}`;
    case 'scroll': return control ? `Scroll to ${it}` : `Scroll ${(deltaY ?? 0) < 0 ? 'up' : 'down'}`;
    case 'answer': {
      if (box?.type === 'alert') return `Close the message ${named(box.message)}`;
      if (box?.type === 'beforeunload') return accept ? 'Leave the page' : 'Stay on the page';
      return `Answer ${box ? named(box.message) : 'the question of the page'} with ${accept ? 'OK' : 'Cancel'}`;
    }
  }
}

export function describeStep(step: StepOnPage, page: PageOfStep | undefined): StepInWords {
  const { pageId, action, ref, selector, text, saved, key, accept } = step;
  const control = page?.control;
  const handle = ref ?? selector ?? '';
  const name = control?.name.trim() ?? '';
  const it = name ? named(name) : control ? `${handle}, which has no name,` : handle;
  const url = page && URL.canParse(page.address) ? new URL(page.address) : undefined;
  const where = `${url?.host ? ` on ${url.host}` : ''}${control?.frame ? `, in the frame from ${control.frame}` : ''}`;
  const words = `${doing(step, it, page ?? {})}${where}`;
  const sends = control !== undefined && action !== 'answer' && isFormSubmittingAction(control, action, action === 'press' ? key ?? 'Enter' : undefined);
  const isText = (action === 'type' || action === 'paste' || (action === 'answer' && accept)) && saved === undefined && Boolean(text);
  return {
    label: !isText ? words : control?.sensitive ? `${words}. What is typed isn't shown here` : `${words}: ${typed(text!)}`,
    target: url && {
      // Two controls without a name are only told apart by their place.
      id: name || action === 'answer' ? words : JSON.stringify([words, pageId, handle]),
      words,
      about: {
        step: action,
        ...(control ? { control: `${control.role} ${name || 'without a name'}` } : {}),
        ...(sends ? { sends: control.submits || !page?.sendsWith ? 'a form' : `a form, as with its button ${named(page.sendsWith)}` } : {}),
        page: url.toString(),
      },
    },
  };
}
