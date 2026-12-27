/** What a field on the page is called, and whether what is typed there may be shown or written down. */
import type { Field } from './page-place.ts';

export function labelOf(field: Field): string {
  // The browser gives no labels for a field on a tab that isn't shown any more
  const label = field.labels?.[0] ?? field.closest('label');
  const text = field.getAttribute('aria-label') || label?.querySelector('span')?.textContent || label?.textContent || field.getAttribute('placeholder') || field.name;
  return text.replace(/\s+/g, ' ').trim().slice(0, 80);
}

const SECRET = /\b(?:passwords?|passcode|passphrase|secrets?|pem|cvv|card number|value of)\b/i;
const MAY_BE_SECRET = /\b(?:keys?|tokens?|(?<!postal )codes?|credentials?|payload|json)\b/i;
/** Only what a key is called or where it belongs. */
const NAMES_SECRET = /\b(?:name|id|surface|fingerprints?|header|belongs)\b|^key (?:\(e\.g\.|file\b)|\.json\b/i;

/**
 * Also a key that is pasted into an ordinary field, by what the field is called or by what it looks like, and what stands
 * on a card, as `data-secret` says.
 */
export function isSecret(field: Field): boolean {
  if (field.type === 'password' || /cc-|password|one-time-code/.test(field.autocomplete) || field.closest('[data-secret]')) return true;
  if (field instanceof HTMLInputElement && /(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{20}/i.test(field.value)) return true;
  const label = labelOf(field);
  return field.type !== 'number' && (SECRET.test(`${label} ${field.name}`) || (MAY_BE_SECRET.test(`${label} ${field.name}`) && !NAMES_SECRET.test(label)));
}
