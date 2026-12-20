import { redactLocalText } from '@goodvibes/redaction';

/**
 * Shared structural guard contract between `mod-browser` and `mod-payments`.
 * When armed on `(sessionId, pageId)`, `mod-browser` refuses visual capture (`screenshot`),
 * arbitrary DOM evaluation (`evaluate`), and raw page text reads, and scrubs every snapshot
 * string through `redact(...)` so live card/secret material can NEVER leak back to the model.
 */
export interface CardFieldGuard {
  hasLiveMaterial(sessionId: string, pageId: string): boolean;
  redact(text: string, sessionId?: string, pageId?: string): string;
  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean;
  arm(sessionId: string, pageId: string, secrets: readonly string[]): void;
  disarm(sessionId: string, pageId: string): void;
  disarmSession(sessionId: string): void;
}

const INVISIBLE_FORMAT_RE = /[\p{Cf}\u00AD]/gu;
const INVISIBLE_FORMAT_TEST_RE = /[\p{Cf}\u00AD]/u;
const INVISIBLE_FORMAT_OPT = '[\\p{Cf}\\u00AD]*';
const PERCENT_SEP_RE = /%(?:25)?(?:20|2[dDbBfFcCeE]|5[fF]|7[cC])/gi;
const MASK_SEP_CHAR = '[\\s\\u00A0.\\-\\u2010-\\u2015\\u2212_+/|,\\u00AD\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF\\p{Cf}]';
const MASK_SEP_ATOM = `(?:%(?:25)?(?:20|2[dDbBfFcCeE]|5[fF]|7[cC])|${MASK_SEP_CHAR})`;
const MASKED_DIGITS_ONLY_RE = new RegExp(`^(?:\\d|${MASK_SEP_ATOM})+$`, 'iu');
const DIGIT_RUN_RE = new RegExp(`\\d(?:${MASK_SEP_ATOM}{0,3}\\d)*`, 'giu');
const MASK_SEP_RUN_RE = new RegExp(`(?:${MASK_SEP_ATOM})+`, 'giu');
const IPV4_QUAD_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function stripPanDelimitersToDigits(raw: string): string {
  return raw.replace(PERCENT_SEP_RE, '').replace(/[^\d]/g, '');
}

function isLuhnValidPan(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

interface DigitSegment {
  readonly start: number;
  readonly end: number;
  readonly digits: string;
}

function splitDigitRunSegments(run: string): DigitSegment[] {
  const segs: DigitSegment[] = [];
  MASK_SEP_RUN_RE.lastIndex = 0;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = MASK_SEP_RUN_RE.exec(run)) !== null) {
    if (m.index > cursor) {
      const seg = run.slice(cursor, m.index);
      if (/^\d+$/.test(seg)) {
        segs.push({ start: cursor, end: m.index, digits: seg });
      }
    }
    cursor = m.index + m[0].length;
  }
  if (cursor < run.length) {
    const seg = run.slice(cursor);
    if (/^\d+$/.test(seg)) {
      segs.push({ start: cursor, end: run.length, digits: seg });
    }
  }
  return segs;
}

function redactDigitRunPans(
  input: string,
  longDigitSecrets: readonly string[],
): string {
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  for (const match of input.matchAll(DIGIT_RUN_RE)) {
    const run = match[0];
    const matchStart = match.index ?? 0;
    const digits = stripPanDelimitersToDigits(run);
    if (digits.length < 12) continue;
    if (longDigitSecrets.some((s) => digits.includes(s))) {
      spans.push({ start: matchStart, end: matchStart + run.length });
      continue;
    }
    if (digits.length < 13) continue;
    const segs = splitDigitRunSegments(run);
    for (let i = 0; i < segs.length; i += 1) {
      let accDigits = '';
      for (let j = i; j < segs.length; j += 1) {
        accDigits += segs[j]!.digits;
        if (accDigits.length > 19) break;
        if (accDigits.length >= 13) {
          const subStart = segs[i]!.start;
          const subEnd = segs[j]!.end;
          const subRun = run.slice(subStart, subEnd);
          if (!IPV4_QUAD_RE.test(subRun) && isLuhnValidPan(accDigits)) {
            spans.push({ start: matchStart + subStart, end: matchStart + subEnd });
          }
        }
      }
    }
  }
  if (spans.length === 0) return input;
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const s of spans) {
    const prev = merged[merged.length - 1];
    if (!prev || s.start > prev.end) {
      merged.push({ start: s.start, end: s.end });
    } else if (s.end > prev.end) {
      prev.end = s.end;
    }
  }
  let out = '';
  let cursor = 0;
  for (const iv of merged) {
    if (iv.start > cursor) out += input.slice(cursor, iv.start);
    out += '[REDACTED_CARD_FIELD]';
    cursor = iv.end;
  }
  if (cursor < input.length) out += input.slice(cursor);
  return out;
}

function safeDecodePercentRun(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    let out = '';
    for (let i = 0; i < run.length; ) {
      let decoded: string | null = null;
      for (const bytes of [4, 3, 2, 1]) {
        const end = i + bytes * 3;
        if (end > run.length) continue;
        try {
          decoded = decodeURIComponent(run.slice(i, end));
          i = end;
          break;
        } catch {
          // try shorter UTF-8 byte sequence
        }
      }
      if (decoded !== null) {
        out += decoded;
      } else {
        out += run.slice(i, i + 3);
        i += 3;
      }
    }
    return out;
  }
}

function safeDecodePercent(value: string, maxPasses = 3): string {
  let cur = value;
  for (let i = 0; i < maxPasses; i += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(cur)) break;
    const next = cur.replace(/(?:%[0-9a-fA-F]{2})+/g, safeDecodePercentRun);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function addPanGroupedVariants(set: Set<string>, digitsOnly: string): void {
  const delims = [' ', '-', '+', '/', '%20', '%2D'] as const;
  for (const delim of delims) {
    set.add(digitsOnly.replace(/(.{4})(?=.)/g, `$1${delim}`));
  }
  if (digitsOnly.length === 15) {
    const parts = [digitsOnly.slice(0, 4), digitsOnly.slice(4, 10), digitsOnly.slice(10, 15)];
    for (const delim of delims) {
      set.add(parts.join(delim));
    }
  }
  if (digitsOnly.length === 14) {
    const parts = [digitsOnly.slice(0, 4), digitsOnly.slice(4, 10), digitsOnly.slice(10, 14)];
    for (const delim of delims) {
      set.add(parts.join(delim));
    }
  }
}

function digitRuns(text: string): Array<{ readonly run: string; readonly digits: string }> {
  const runs: Array<{ readonly run: string; readonly digits: string }> = [];
  for (const match of text.matchAll(DIGIT_RUN_RE)) {
    const run = match[0];
    runs.push({ run, digits: stripPanDelimitersToDigits(run) });
  }
  return runs;
}

/**
 * Default standalone `CardFieldGuard` implementation used when `mod-browser` runs
 * without an external `CardMaterialRedactor` injected by the daemon.
 */
export class DefaultCardFieldGuard implements CardFieldGuard {
  private readonly liveByPage = new Map<string, { readonly sessionId: string; readonly pageId: string; readonly secrets: Set<string> }>();

  private key(sessionId: string, pageId: string): string {
    return `${sessionId}::${pageId}`;
  }

  arm(sessionId: string, pageId: string, secrets: readonly string[]): void {
    const k = this.key(sessionId, pageId);
    const existing = this.liveByPage.get(k);
    const set = existing?.secrets ?? new Set<string>();
    for (const raw of secrets) {
      const trimmed = raw.trim();
      if (trimmed.length < 3) continue;
      set.add(trimmed);
      if (MASKED_DIGITS_ONLY_RE.test(trimmed)) {
        const digitsOnly = stripPanDelimitersToDigits(trimmed);
        if (digitsOnly.length >= 12) {
          set.add(digitsOnly);
          addPanGroupedVariants(set, digitsOnly);
        }
      }
    }
    if (set.size > 0) this.liveByPage.set(k, { sessionId, pageId, secrets: set });
  }

  disarm(sessionId: string, pageId: string): void {
    this.liveByPage.delete(this.key(sessionId, pageId));
  }

  disarmSession(sessionId: string): void {
    for (const [k, entry] of [...this.liveByPage.entries()]) {
      if (entry.sessionId === sessionId) this.liveByPage.delete(k);
    }
  }

  hasLiveMaterial(sessionId: string, pageId: string): boolean {
    const entry = this.liveByPage.get(this.key(sessionId, pageId));
    return Boolean(entry && entry.secrets.size > 0);
  }

  private collectSecrets(sessionId?: string, pageId?: string): string[] {
    const out = new Set<string>();
    if (sessionId && pageId) {
      const exact = this.liveByPage.get(this.key(sessionId, pageId));
      if (exact) for (const s of exact.secrets) out.add(s);
    } else if (sessionId) {
      for (const entry of this.liveByPage.values()) {
        if (entry.sessionId === sessionId) for (const s of entry.secrets) out.add(s);
      }
    } else if (pageId) {
      for (const entry of this.liveByPage.values()) {
        if (entry.pageId === pageId) {
          for (const s of entry.secrets) out.add(s);
        } else {
          // Never leak short-digit CVVs or short tokens from unrelated pages onto another page;
          // retain only full PAN-length (>= 12 chars) live secrets for cross-tab PAN exfiltration defense.
          for (const s of entry.secrets) {
            if (s.length >= 12) out.add(s);
          }
        }
      }
    } else {
      for (const entry of this.liveByPage.values()) {
        for (const s of entry.secrets) out.add(s);
      }
    }
    return [...out].sort((a, b) => b.length - a.length);
  }

  private static escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private static flexInvisibleRegex(secret: string, flags = 'u'): RegExp {
    const joined = [...secret].map((ch) => DefaultCardFieldGuard.escapeRegex(ch)).join(INVISIBLE_FORMAT_OPT);
    return new RegExp(joined, flags);
  }

  private static cvvBoundaryRegex(secret: string, flags = 'u'): RegExp {
    const flex = [...secret].map((ch) => DefaultCardFieldGuard.escapeRegex(ch)).join(INVISIBLE_FORMAT_OPT);
    const mergedFlags = flags.includes('u') ? flags : `${flags}u`;
    return new RegExp(`(?<![\\d$€£¥₹₩]|\\d[.,])${flex}(?!\\d|[.,]\\d)`, mergedFlags);
  }

  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean {
    if (!text) return false;
    const stripped = INVISIBLE_FORMAT_TEST_RE.test(text) ? text.replace(INVISIBLE_FORMAT_RE, '') : text;
    const decodedRaw = safeDecodePercent(stripped);
    const decoded = INVISIBLE_FORMAT_TEST_RE.test(decodedRaw) ? decodedRaw.replace(INVISIBLE_FORMAT_RE, '') : decodedRaw;
    const candidates = [text];
    if (stripped !== text) candidates.push(stripped);
    if (decodedRaw !== stripped && decodedRaw !== text) candidates.push(decodedRaw);
    if (decoded !== decodedRaw && decoded !== stripped && decoded !== text) candidates.push(decoded);
    const longDigitSecrets: string[] = [];
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (/^\d{3,4}$/.test(secret)) {
        for (const cand of candidates) {
          if (DefaultCardFieldGuard.cvvBoundaryRegex(secret).test(cand)) return true;
        }
      } else if (secret.length >= 3) {
        if (candidates.some((cand) => cand.includes(secret))) return true;
        if (MASKED_DIGITS_ONLY_RE.test(secret)) {
          const secretDigits = stripPanDelimitersToDigits(secret);
          if (secretDigits.length >= 12) longDigitSecrets.push(secretDigits);
        }
      }
    }
    if (longDigitSecrets.length > 0) {
      for (const cand of candidates) {
        for (const { digits } of digitRuns(cand)) {
          if (digits.length >= 12 && longDigitSecrets.some((s) => digits.includes(s))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  redact(text: string, sessionId?: string, pageId?: string): string {
    if (!text) return text;
    let out = redactLocalText(text);
    const secrets = this.collectSecrets(sessionId, pageId);
    const longDigitSecrets: string[] = [];
    const literalSecrets: string[] = [];
    const cvvSecrets: string[] = [];
    for (const secret of secrets) {
      if (/^\d{3,4}$/.test(secret)) {
        cvvSecrets.push(secret);
      } else if (secret.length >= 3) {
        literalSecrets.push(secret);
        if (MASKED_DIGITS_ONLY_RE.test(secret)) {
          const digits = stripPanDelimitersToDigits(secret);
          if (digits.length >= 12) longDigitSecrets.push(digits);
        }
      }
    }
    const applyRedactionPass = (input: string): string => {
      let cur = input;
      const hasInvisible = INVISIBLE_FORMAT_TEST_RE.test(cur);
      for (const secret of literalSecrets) {
        cur = cur.split(secret).join('[REDACTED_CARD_FIELD]');
        if (hasInvisible && secret.length <= 256) {
          cur = cur.replace(DefaultCardFieldGuard.flexInvisibleRegex(secret, 'gu'), '[REDACTED_CARD_FIELD]');
        }
      }
      cur = redactDigitRunPans(cur, longDigitSecrets);
      for (const cvv of cvvSecrets) {
        // Currency-safe standalone 3- or 4-digit CVV/CVC: never corrupts £742, €742,00, $1,742, or $1234.56
        cur = cur.replace(DefaultCardFieldGuard.cvvBoundaryRegex(cvv, 'gu'), '[REDACTED_CVV]');
      }
      return cur;
    };

    out = applyRedactionPass(out);
    if (/%[0-9a-fA-F]{2}/.test(out)) {
      const decoded = safeDecodePercent(out);
      if (decoded !== out) {
        const decodedRedacted = applyRedactionPass(decoded);
        if (decodedRedacted !== decoded) {
          out = decodedRedacted;
        }
      }
    }
    return out;
  }
}

export interface SecretFillTarget {
  readonly fieldName: string;
  readonly selector: string;
  readonly value: string;
}

export interface SecretFillBatchResult {
  readonly ok: boolean;
  readonly filled: readonly string[];
  readonly typedAny?: boolean | undefined;
  readonly failedField?: string | undefined;
  readonly reason?: string | undefined;
}

export interface SecretFillDriver {
  probeSelector(selector: string, fieldName?: string): Promise<boolean>;
  typeIntoSelector(selector: string, value: string, fieldName?: string): Promise<boolean>;
}

/**
 * Atomic secret-fill batch helper:
 * 1. Resolves and verifies EVERY target selector BEFORE typing a single character.
 * 2. Discards all raw driver error strings so secret values or lengths can NEVER echo.
 * 3. Returns ONLY field names (`filled`, `failedField`) and generic status reasons.
 */
export async function executeSecretFillBatch(
  driver: SecretFillDriver,
  entries: readonly SecretFillTarget[],
): Promise<SecretFillBatchResult> {
  if (entries.length === 0) {
    return { ok: false, filled: [], typedAny: false, reason: 'No secret fields supplied' };
  }

  // Phase 1: Preflight probe every selector before typing any character
  for (const entry of entries) {
    let found = false;
    try {
      found = await driver.probeSelector(entry.selector, entry.fieldName);
    } catch {
      return {
        ok: false,
        filled: [],
        typedAny: false,
        failedField: entry.fieldName,
        reason: `Target input for "${entry.fieldName}" could not be probed`,
      };
    }
    if (!found) {
      return {
        ok: false,
        filled: [],
        typedAny: false,
        failedField: entry.fieldName,
        reason: `Target input for "${entry.fieldName}" was not found on page`,
      };
    }
  }

  // Phase 2: Fill sequentially, scrubbing any driver error completely
  const filled: string[] = [];
  for (const entry of entries) {
    try {
      const ok = await driver.typeIntoSelector(entry.selector, entry.value, entry.fieldName);
      if (!ok) {
        return {
          ok: false,
          filled,
          typedAny: true,
          failedField: entry.fieldName,
          reason: `Target input for "${entry.fieldName}" rejected fill`,
        };
      }
      filled.push(entry.fieldName);
    } catch {
      return {
        ok: false,
        filled,
        typedAny: true,
        failedField: entry.fieldName,
        reason: `Driver error while filling "${entry.fieldName}" (details withheld for secret containment)`,
      };
    }
  }

  return { ok: true, filled, typedAny: true };
}
