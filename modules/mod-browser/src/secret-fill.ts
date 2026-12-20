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
const MASK_SEPARATOR = '[\\s\\u00A0.\\-\\u2010-\\u2015\\u2212_\\u00AD\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF\\p{Cf}]';
const MASKED_DIGITS_ONLY_RE = new RegExp(`^(?:\\d|${MASK_SEPARATOR})+$`, 'u');
const DIGIT_RUN_RE = new RegExp(`\\d(?:${MASK_SEPARATOR}*\\d)*`, 'gu');

function digitRuns(text: string): Array<{ readonly run: string; readonly digits: string }> {
  const runs: Array<{ readonly run: string; readonly digits: string }> = [];
  for (const match of text.matchAll(DIGIT_RUN_RE)) {
    const run = match[0];
    runs.push({ run, digits: run.replace(/[^\d]/g, '') });
  }
  return runs;
}

/**
 * Default standalone `CardFieldGuard` implementation used when `mod-browser` runs
 * without an external `CardMaterialRedactor` injected by the daemon.
 */
export class DefaultCardFieldGuard implements CardFieldGuard {
  private readonly liveByPage = new Map<string, Set<string>>();

  private key(sessionId: string, pageId: string): string {
    return `${sessionId}::${pageId}`;
  }

  arm(sessionId: string, pageId: string, secrets: readonly string[]): void {
    const k = this.key(sessionId, pageId);
    const set = this.liveByPage.get(k) ?? new Set<string>();
    for (const raw of secrets) {
      const trimmed = raw.trim();
      if (trimmed.length < 3) continue;
      set.add(trimmed);
      if (MASKED_DIGITS_ONLY_RE.test(trimmed)) {
        const digitsOnly = trimmed.replace(/[^\d]/g, '');
        if (digitsOnly.length >= 12) {
          set.add(digitsOnly);
          set.add(digitsOnly.replace(/(.{4})(?=.)/g, '$1 '));
          set.add(digitsOnly.replace(/(.{4})(?=.)/g, '$1-'));
        }
      }
    }
    if (set.size > 0) this.liveByPage.set(k, set);
  }

  disarm(sessionId: string, pageId: string): void {
    this.liveByPage.delete(this.key(sessionId, pageId));
  }

  disarmSession(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const k of [...this.liveByPage.keys()]) {
      if (k.startsWith(prefix)) this.liveByPage.delete(k);
    }
  }

  hasLiveMaterial(sessionId: string, pageId: string): boolean {
    const set = this.liveByPage.get(this.key(sessionId, pageId));
    return Boolean(set && set.size > 0);
  }

  private collectSecrets(sessionId?: string, pageId?: string): string[] {
    const out = new Set<string>();
    if (sessionId && pageId) {
      const exact = this.liveByPage.get(this.key(sessionId, pageId));
      if (exact) for (const s of exact) out.add(s);
    } else if (sessionId) {
      const prefix = `${sessionId}::`;
      for (const [k, set] of this.liveByPage.entries()) {
        if (k.startsWith(prefix)) for (const s of set) out.add(s);
      }
    } else {
      for (const set of this.liveByPage.values()) {
        for (const s of set) out.add(s);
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
    const longDigitSecrets: string[] = [];
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (/^\d{3,4}$/.test(secret)) {
        if (DefaultCardFieldGuard.cvvBoundaryRegex(secret).test(text)) return true;
        if (stripped !== text && DefaultCardFieldGuard.cvvBoundaryRegex(secret).test(stripped)) return true;
      } else if (secret.length >= 3) {
        if (text.includes(secret) || (stripped !== text && stripped.includes(secret))) return true;
        if (MASKED_DIGITS_ONLY_RE.test(secret)) {
          const secretDigits = secret.replace(/[^\d]/g, '');
          if (secretDigits.length >= 12) longDigitSecrets.push(secretDigits);
        }
      }
    }
    if (longDigitSecrets.length > 0) {
      for (const { digits } of digitRuns(text)) {
        if (digits.length >= 12 && longDigitSecrets.some((s) => digits.includes(s))) {
          return true;
        }
      }
    }
    return false;
  }

  redact(text: string, sessionId?: string, pageId?: string): string {
    if (!text) return text;
    let out = redactLocalText(text);
    const longDigitSecrets: string[] = [];
    const cvvSecrets: string[] = [];
    const hasInvisible = INVISIBLE_FORMAT_TEST_RE.test(out);
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (/^\d{3,4}$/.test(secret)) {
        cvvSecrets.push(secret);
      } else if (secret.length >= 3) {
        out = out.split(secret).join('[REDACTED_CARD_FIELD]');
        if (hasInvisible && secret.length <= 256) {
          out = out.replace(DefaultCardFieldGuard.flexInvisibleRegex(secret, 'gu'), '[REDACTED_CARD_FIELD]');
        }
        if (MASKED_DIGITS_ONLY_RE.test(secret)) {
          const digits = secret.replace(/[^\d]/g, '');
          if (digits.length >= 12) longDigitSecrets.push(digits);
        }
      }
    }
    if (longDigitSecrets.length > 0) {
      for (const { run, digits } of digitRuns(out)) {
        if (digits.length >= 12 && longDigitSecrets.some((s) => digits.includes(s))) {
          out = out.split(run).join('[REDACTED_CARD_FIELD]');
        }
      }
    }
    for (const cvv of cvvSecrets) {
      // Currency-safe standalone 3- or 4-digit CVV/CVC: never corrupts £742, €742,00, $1,742, or $1234.56
      out = out.replace(DefaultCardFieldGuard.cvvBoundaryRegex(cvv, 'gu'), '[REDACTED_CVV]');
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
