/**
 * Under which names the browser keeps what was typed or begun on one computer, whose id comes after each of them. Signing
 * out has to forget it at once, so this is here from the start; the forms, the mails and the commits come with their pages.
 */
import { forgetStored } from './safe-browser.ts';

export const FORMS = 'gv_form:';
export const MAILS = 'gv_unsent_mail:';
export const COMMITS = 'gv_commit:';

/** For a sign-out. */
export function forgetAllWork(): void {
  for (const prefix of [FORMS, MAILS, COMMITS]) forgetStored(prefix);
}
