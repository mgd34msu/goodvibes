/** A form is emptied once GoodVibes has taken what stood in it. Over a slow line the next entry may be typed by then, and that one stays. */
import { lastTypedAt } from './keypress-guard.ts';

/** What a field holds once `sent` has been taken from it. For a setter of React: `setTitle(emptied(title))`. */
export type Emptied = <T extends string>(sent: T) => (now: T) => T | '';

/** To be called when the button is pressed. */
export function emptiedSince(): Emptied {
  const pressedAt = performance.now();
  return (sent) => {
    // The next entry can be equal to the one that was sent
    const isTypedAgain = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')]
      .some((field) => field.value === sent && lastTypedAt(field) > pressedAt);
    return (now) => (now === sent && !isTypedAgain ? '' : now);
  };
}
