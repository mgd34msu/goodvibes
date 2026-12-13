/**
 * public-suffix.ts — registrable domain (eTLD+1) resolution backed by a bundled
 * snapshot of both sections of Mozilla's Public Suffix List (ICANN + PRIVATE).
 *
 * Every naive host comparison fails to real attacks:
 *   - `endsWith('google.com')` passes `google.com.evil.example`
 *   - `includes('google.com')` passes `google.com.evil.example`
 *   - taking the last 2 labels gets `co.uk`, `ltd.uk`, `eu.org`, `myshopify.com`,
 *     `github.io`, `vercel.app`, etc. wrong and collapses distinct registrants.
 *
 * The bundled snapshot holds both ICANN (registry-delegated) and PRIVATE
 * (multi-tenant hosting platforms where each tenant is a distinct registrant)
 * rules, plus a tiny supplemental list of well-known multi-tenant hosts not yet
 * listed upstream (`weebly.com`, `amazonaws.com`, `storage.googleapis.com`).
 */

import {
  PUBLIC_SUFFIX_EXCEPTIONS,
  PUBLIC_SUFFIX_MULTI_LABEL,
  PUBLIC_SUFFIX_PRIVATE_EXCEPTIONS,
  PUBLIC_SUFFIX_PRIVATE_MULTI_LABEL,
  PUBLIC_SUFFIX_PRIVATE_WILDCARD_PARENTS,
  PUBLIC_SUFFIX_WILDCARD_PARENTS,
} from './generated/public-suffix-data.ts';

/** One section's bundled rules. */
export interface BundledPublicSuffixRules {
  readonly multiLabel: ReadonlySet<string>;
  readonly wildcardParents: ReadonlySet<string>;
  readonly exceptions: ReadonlySet<string>;
}

/** The bundled rules of both sections of the Mozilla Public Suffix List. */
export interface BundledPublicSuffixSnapshot {
  readonly icann: BundledPublicSuffixRules;
  readonly private: BundledPublicSuffixRules;
}

const BUNDLED_RULES: BundledPublicSuffixSnapshot = {
  icann: {
    multiLabel: new Set(PUBLIC_SUFFIX_MULTI_LABEL),
    wildcardParents: new Set(PUBLIC_SUFFIX_WILDCARD_PARENTS),
    exceptions: new Set(PUBLIC_SUFFIX_EXCEPTIONS),
  },
  private: {
    multiLabel: new Set(PUBLIC_SUFFIX_PRIVATE_MULTI_LABEL),
    wildcardParents: new Set(PUBLIC_SUFFIX_PRIVATE_WILDCARD_PARENTS),
    exceptions: new Set(PUBLIC_SUFFIX_PRIVATE_EXCEPTIONS),
  },
};

/**
 * Supplemental multi-tenant hosting domains that give each customer its own
 * subdomain (or share a multi-tenant root) even when absent from Mozilla's
 * upstream PRIVATE section snapshot.
 */
const SUPPLEMENTAL_PRIVATE_MULTI_LABEL: readonly string[] = [
  'weebly.com',
  'amazonaws.com',
  'storage.googleapis.com',
];

const NON_ASCII = /[^\x00-\x7f]/;

/**
 * Normalize a host or suffix to lowercase ASCII / punycode (`xn--`), or `null`
 * if invalid. ASCII inputs are lowercased without URL parsing.
 */
function asciiHost(value: string): string | null {
  const lowered = value.toLowerCase();
  if (/[\s/?#:@\\*[\]]/.test(lowered)) return null;
  if (!NON_ASCII.test(lowered)) return lowered;
  try {
    const hostname = new URL(`http://${lowered}`).hostname;
    return hostname.length > 0 && !NON_ASCII.test(hostname) ? hostname : null;
  } catch {
    return null;
  }
}

function withAsciiForms(entries: Iterable<string>): ReadonlySet<string> {
  const set = new Set<string>();
  for (const entry of entries) {
    set.add(entry);
    if (NON_ASCII.test(entry)) {
      const ascii = asciiHost(entry);
      if (ascii) set.add(ascii);
    }
  }
  return set;
}

const MULTI_LABEL_LOOKUP: ReadonlySet<string> = withAsciiForms([
  ...BUNDLED_RULES.icann.multiLabel,
  ...BUNDLED_RULES.private.multiLabel,
  ...SUPPLEMENTAL_PRIVATE_MULTI_LABEL,
]);

const WILDCARD_PARENT_SET: ReadonlySet<string> = withAsciiForms([
  ...BUNDLED_RULES.icann.wildcardParents,
  ...BUNDLED_RULES.private.wildcardParents,
]);

const SUFFIX_EXCEPTIONS: ReadonlySet<string> = withAsciiForms([
  ...BUNDLED_RULES.icann.exceptions,
  ...BUNDLED_RULES.private.exceptions,
]);

/** Return the pure bundled Mozilla PSL snapshot by section (ICANN and PRIVATE). */
export function bundledPublicSuffixRules(): BundledPublicSuffixSnapshot {
  return BUNDLED_RULES;
}

/** True when `host` has no registrant: it is itself a public suffix, a single label, an IP literal, or malformed. */
export function isPublicSuffix(host: string): boolean {
  return registrableDomain(host) === null;
}

/**
 * Return the registrable domain (eTLD+1) of `host`, or `null` when `host` has
 * no registrant (it is itself a public suffix, single label, IP literal, or
 * malformed).
 *
 * `null` is strictly a refusal, never a fallback to the whole host.
 */
export function registrableDomain(host: string): string | null {
  const trimmed = host.trim().replace(/\.+$/, '');
  if (trimmed.length === 0) return null;
  const normalized = asciiHost(trimmed.normalize('NFKC'));
  if (normalized === null || normalized.length === 0 || normalized.length > 253) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalized)) return null;
  const labels = normalized.split('.');
  if (labels.length < 2 || labels.some((label) => label.length === 0)) return null;
  const tld = labels[labels.length - 1] ?? '';
  if (!/[a-z]/.test(tld) && !tld.startsWith('xn--')) return null;

  // PSL order: an `!exception` rule wins over every other rule. `!city.kobe.jp`
  // makes `city.kobe.jp` the registrable domain of itself and every host below it.
  for (let start = 0; start < labels.length; start += 1) {
    const candidate = labels.slice(start).join('.');
    if (SUFFIX_EXCEPTIONS.has(candidate)) return candidate;
  }

  // Otherwise the longest matching rule is the suffix, so `co.uk` beats `uk` and
  // `s3.amazonaws.com` beats `amazonaws.com`. A wildcard `*.p` makes every
  // `<label>.p` a suffix: a host one label below `p` is itself a suffix.
  for (let start = 0; start < labels.length; start += 1) {
    const candidate = labels.slice(start).join('.');
    const wildcard = start + 1 < labels.length && WILDCARD_PARENT_SET.has(labels.slice(start + 1).join('.'));
    if (wildcard || (start < labels.length - 1 && MULTI_LABEL_LOOKUP.has(candidate))) {
      if (start === 0) return null;
      return labels.slice(start - 1).join('.');
    }
  }

  // Fallback: single-label suffix (`com`, `dev`, `app`, any new gTLD).
  return labels.slice(-2).join('.');
}

/** True when both hosts share the same non-null registrable domain. */
export function sameRegistrableDomain(left: string, right: string): boolean {
  const a = registrableDomain(left);
  const b = registrableDomain(right);
  return a !== null && b !== null && a === b;
}
