/**
 * A button that is pressed twice does what it is for once. That can take several calls, one after the other: a chat is made
 * and then opened, a message is taken back and then sent again. So what a press asks for is kept together with what it asks
 * for after each answer. When the same button is pressed meanwhile and asks for the same, it gets the answers of the first
 * press, up to the last of them. So does the second half of a double click, also when all of it is done already.
 * Once something was typed or chosen there again, the next press is for another one, also when that is equal.
 */
import { controlOf } from './click-place.ts';
import { changeNumber, isSecondClick, pressNumber } from './one-press.ts';

/** Is told what GoodVibes refused of what a press asked for. */
type OnRefused = (client: object, params: unknown, err: unknown) => void;
let noteEntry: (() => OnRefused | undefined) | undefined;
/** Has `note` look at what is typed on the page at every press that asks GoodVibes for something. */
export function watchEntries(note: () => OnRefused | undefined): void {
  noteEntry = note;
}

interface Asked {
  readonly client: object;
  readonly method: string;
  readonly params: unknown;
  readonly press: number;
  readonly button: EventTarget | null;
  /** How often something was typed or chosen before it. */
  readonly changes: number;
  readonly onRefused: OnRefused | undefined;
  readonly answer: Promise<unknown>;
  /** What was asked for when the answer was there. */
  readonly next: Asked[];
  isAnswered: boolean;
  /** Another press goes along with it. */
  isShared: boolean;
}

/** A key can be pressed twice in the terminal, and both count. */
const MEANT_TWICE: ReadonlySet<string> = new Set(['pty.write']);

/** What the presses asked for that are not done yet, and what the last one did. */
let pressed: readonly Asked[] = [];
/** The answer that is being handed over, until the browser goes on with something else. */
let handedOver: { readonly asked: Asked; readonly event: Event | undefined } | undefined;

const isUnderWay = (asked: Asked): boolean => !asked.isAnswered || asked.next.some(isUnderWay);
const withNext = (asked: Asked): readonly Asked[] => [asked, ...asked.next.flatMap(withNext)];

const isPress = (event: Event | undefined): event is Event =>
  event?.type === 'click' || event?.type === 'submit' || (event?.type === 'keydown' && (event as KeyboardEvent).key === 'Enter');

/** What was pressed. Enter in a field of a form and a click on the button of that form are the same. */
function buttonOf({ target }: Event): EventTarget | null {
  const control = controlOf(target);
  const isOfForm = control instanceof HTMLInputElement || (control instanceof HTMLButtonElement && control.type === 'submit');
  return (isOfForm ? control.form : null) ?? control ?? target;
}

function handOver<T>(asked: Asked): Promise<T> {
  return asked.answer.finally(() => {
    const now = { asked, event: globalThis.event };
    handedOver = now;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      if (handedOver === now) handedOver = undefined;
      port1.close();
    };
    port2.postMessage(undefined);
  }) as Promise<T>;
}

/** Asks by `ask`, unless the same button was pressed before and is at the same. `client` is the one without its cover. */
export function askOnce<T>(client: object, method: string, params: unknown, ask: () => Promise<T>): Promise<T> {
  const { event } = globalThis;
  const before = handedOver?.event === event ? handedOver?.asked : undefined;
  if ((!before && !isPress(event)) || MEANT_TWICE.has(method)) return ask();
  const press = before?.press ?? pressNumber();
  const button = before ? before.button : event ? buttonOf(event) : null;
  const changes = before ? before.changes : changeNumber(button);
  const isSame = (one: Asked): boolean =>
    one.client === client && one.method === method && JSON.stringify(one.params) === JSON.stringify(params);
  const same = before
    ? (before.isShared ? before.next.find(isSame) : undefined)
    // What the first press has done already, the second one may leave out: it begins at a later call
    : pressed.flatMap(withNext).find((one) => one.button === button && one.changes === changes && (isUnderWay(one) || (one.press === press && isSecondClick())) && isSame(one));
  if (same) {
    same.isShared = true;
    return handOver(same);
  }
  const onRefused = before ? before.onRefused : noteEntry?.();
  const asked: Asked = { client, method, params, press, button, changes, onRefused, answer: ask(), next: [], isAnswered: false, isShared: false };
  asked.answer.then(() => { asked.isAnswered = true; }, (err: unknown) => {
    asked.isAnswered = true;
    onRefused?.(client, params, err);
  });
  if (before) before.next.push(asked);
  else pressed = [...pressed.filter((one) => isUnderWay(one) || one.press === press), asked];
  return handOver(asked);
}
