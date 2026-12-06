/**
 * verification-extraction.ts, pulling ONE artifact out of a matched message.
 *
 * Split out of `verification-expectations.ts`, which had reached the
 * eight-hundred-line cap exactly, so the fix that stopped a read from reaping
 * an expectation could not be written there without breaking the gate. The
 * boundary is not arbitrary: everything here is about the CONTENT of a message
 * that has already been matched, and nothing here can open, close, match or
 * expire an expectation. The book keeps the decisions; this keeps the parsing.
 *
 * The rules the split preserves, restated because they are the point:
 *
 *  - a link is followed only when its host validates against the signup
 *    domain, by label boundary and never by substring;
 *  - a message whose links all point elsewhere is a REFUSAL naming both hosts,
 *    not a fallback to whatever code happens to be in the body;
 *  - everything not extracted comes back as an `UntrustedContentEnvelope`,
 *    labelled and inert, and no decision path reads it.
 *
 * The two types it needs from the book, `CandidateEmail` and
 * `VerificationExpectation`, are imported `type`-only, so the module graph has
 * exactly one runtime edge and it runs this way: the book imports the parsing,
 * never the reverse.
 */

import { normalizeDomain, normalizeEmailAddress } from './signup-address.js';
import {
  labelUntrustedContent,
  type UntrustedContentEnvelope,
} from '../security/untrusted-content.js';
import type { CandidateEmail, VerificationExpectation } from './verification-expectations.js';

export type VerificationArtifact =
  | { readonly kind: 'link'; readonly url: string; readonly linkHost: string }
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'none'; readonly reason: string }
  | {
      readonly kind: 'refused';
      readonly reason: 'link-host-mismatch' | 'insecure-link';
      readonly linkHost: string;
      readonly expectedDomain: string;
      readonly message: string;
    };

export interface VerificationExtraction {
  /** The one actionable thing, or a refusal. Nothing else from the body reaches here. */
  readonly artifact: VerificationArtifact;
  /**
   * The rest of the message, inert and labelled. Display only.
   *
   * This is the platform's own `UntrustedContentEnvelope`, not a local shape.
   * It used to be a narrow hand-written mirror, kept while the real module was
   * elsewhere; the real one is `platform/security/untrusted-content.ts` and the
   * mirror is gone. The difference is not cosmetic: the envelope carries
   * `UNTRUSTED_CONTENT_RULE` with the text, so the standing instruction and the
   * content it applies to cannot be separated by anything downstream, which is
   * exactly what a hand-written `label` string could not guarantee.
   */
  readonly untrustedBody: UntrustedContentEnvelope;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`\])]+/gi;
const TRAILING_PUNCTUATION_CHARS = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '>', "'", '"']);

function stripTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0 && TRAILING_PUNCTUATION_CHARS.has(raw[end - 1]!)) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}
const CODE_NEAR_LABEL = /\b(?:code|pin|otp|passcode)\b[^A-Za-z0-9]{0,24}([A-Z0-9]{4,10})\b/i;
const STANDALONE_DIGIT_CODE = /(?:^|[^A-Za-z0-9$£€])(\d{6,8})(?:[^A-Za-z0-9]|$)/;
/** The bare-digit fallback only applies to a message that is about verifying at all. */
const VERIFICATION_CONTEXT = /\b(?:verif\w*|confirm\w*|activat\w*|validat\w*|code|pin|otp|passcode)\b/i;

// ──────────────────────────────────────────────────────────────────
// Host validation
// ──────────────────────────────────────────────────────────────────

/**
 * True when `host` is the registered service domain or a subdomain of it.
 *
 * Real label-boundary matching, deliberately not substring matching:
 *   github.com            vs github.com -> true
 *   mail.github.com       vs github.com -> true   (legitimate subdomain)
 *   evil-github.com       vs github.com -> false  (suffix without a label boundary)
 *   github.com.evil.com   vs github.com -> false  (registered domain is the attacker's)
 *   notgithub.com         vs github.com -> false
 */
export function hostMatchesServiceDomain(host: string, serviceDomain: string): boolean {
  const candidate = normalizeDomain(host);
  const registered = normalizeDomain(serviceDomain);
  if (!candidate || !registered) return false;
  if (candidate === registered) return true;
  return candidate.endsWith(`.${registered}`);
}

interface CandidateLink {
  readonly url: string;
  readonly host: string;
  readonly secure: boolean;
}

function collectLinks(body: string): readonly CandidateLink[] {
  const links: CandidateLink[] = [];
  const seen = new Set<string>();
  for (const raw of body.match(URL_PATTERN) ?? []) {
    const cleaned = stripTrailingPunctuation(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }
    // `new URL` is what resolves userinfo tricks such as https://github.com@evil.com/,
    // its hostname is evil.com, which is what gets validated.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (!parsed.hostname) continue;
    links.push({ url: parsed.toString(), host: normalizeDomain(parsed.hostname), secure: parsed.protocol === 'https:' });
  }
  return links;
}

// ──────────────────────────────────────────────────────────────────
// Extraction
// ──────────────────────────────────────────────────────────────────

/**
 * The message body as untrusted content, labelled by the platform module.
 *
 * `origin` names the CLAIMED sender in the same form the mail surface records
 * into the ledger, so the two agree about what a message's provenance is called.
 * The rule text comes with it, from one place.
 */
function untrustedBodyOf(email: CandidateEmail, now?: () => Date): UntrustedContentEnvelope {
  return labelUntrustedContent({
    surface: 'email',
    origin: `email:${normalizeEmailAddress(email.from) || 'unknown sender'} (claimed)`,
    text: email.body,
    ...(now === undefined ? {} : { now }),
  });
}

function extractCode(body: string): string | null {
  const labelled = CODE_NEAR_LABEL.exec(body);
  if (labelled?.[1]) return labelled[1].toUpperCase();
  // Without a labelled code, a bare number is only read as a code when the message is
  // about verification at all, otherwise any account number or amount in the body
  // would be handed back as if it were a token.
  if (!VERIFICATION_CONTEXT.test(body)) return null;
  const digits = STANDALONE_DIGIT_CODE.exec(body);
  if (digits?.[1]) return digits[1];
  return null;
}

/**
 * Pull exactly one verification artifact out of a matched message.
 *
 * Precedence: a link whose host is validated against the signup domain, then a code,
 * then nothing. If the message carries links but none of them are hosted at the signup
 * domain, the result is a refusal naming both hosts rather than a fallback to a code,
 * a message pointing somewhere else is not a message to salvage a token from.
 */
export function extractVerification(
  email: CandidateEmail,
  expectation: VerificationExpectation,
  /** Clock seam, so the envelope's `retrievedAt` is assertable under test. */
  now?: () => Date,
): VerificationExtraction {
  const untrustedBody = untrustedBodyOf(email, now);
  const links = collectLinks(email.body);
  // A signup alias was minted for one service, so a subdomain of that service
  // is still that service. A login address is one the owner already gave out,
  // so the weaker correlation is compensated by demanding the EXACT domain the
  // agent is authenticating against, no parent, no sibling subdomain.
  const onServiceDomain = (link: CandidateLink): boolean => expectation.kind === 'login'
    ? normalizeDomain(link.host) === normalizeDomain(expectation.serviceDomain)
    : hostMatchesServiceDomain(link.host, expectation.serviceDomain);
  const matching = links.find((link) => link.secure && onServiceDomain(link));

  if (matching) {
    return { artifact: { kind: 'link', url: matching.url, linkHost: matching.host }, untrustedBody };
  }

  // A plain-http link to the right host would send the token in the clear. A
  // footer or unsubscribe link of that kind must not hide a code the message
  // also carries, so only a message with no code is refused for it.
  const insecure = links.find(onServiceDomain);
  const codeBesideInsecureLink = insecure ? extractCode(email.body) : null;
  if (insecure && codeBesideInsecureLink) {
    return { artifact: { kind: 'code', code: codeBesideInsecureLink }, untrustedBody };
  }
  if (insecure) {
    return {
      artifact: {
        kind: 'refused',
        reason: 'insecure-link',
        linkHost: insecure.host,
        expectedDomain: expectation.serviceDomain,
        message: `Refused to follow a verification link: it uses plain http at "${insecure.host}", which would send the token unencrypted. Open the service's own site by hand.`,
      },
      untrustedBody,
    };
  }

  const firstLink = links[0];
  if (firstLink) {
    return {
      artifact: {
        kind: 'refused',
        reason: 'link-host-mismatch',
        linkHost: firstLink.host,
        expectedDomain: expectation.serviceDomain,
        message: `Refused to follow a verification link: the link points at "${firstLink.host}" but this signup was started at "${expectation.serviceDomain}".`,
      },
      untrustedBody,
    };
  }

  const code = extractCode(email.body);
  if (code) return { artifact: { kind: 'code', code }, untrustedBody };

  return {
    artifact: { kind: 'none', reason: 'No verification link or code was present in the message.' },
    untrustedBody,
  };
}
