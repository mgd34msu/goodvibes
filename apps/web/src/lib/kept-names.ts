/**
 * Under which names the browser keeps what was typed or begun on one computer, whose id comes after each of them. It has to
 * be forgotten at once, so this is here from the start; the forms, the mails and the commits come with their pages.
 */
import { forgetStored } from './safe-browser.ts';

export const FORMS = 'gv_form:';
export const MAILS = 'gv_unsent_mail:';
export const COMMITS = 'gv_commit:';

/** For a sign-out, or for one computer that has removed this device. */
export function forgetWorkOf(computer?: string): void {
  forgetStored(FORMS, computer);
  forgetStored(MAILS, computer);
  forgetStored(COMMITS, computer && encodeURIComponent(computer));
}
