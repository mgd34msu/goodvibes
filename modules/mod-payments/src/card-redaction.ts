import { redactLocalText } from '@goodvibes/redaction';

/**
 * Shared structural guard interface matching `mod-browser`'s `CardFieldGuard`.
 * Kept structurally identical so `mod-payments` and `mod-browser` have ZERO import coupling;
 * the daemon instantiates ONE `CardMaterialRedactor` and injects it into both modules so
 * `engine.cardFieldGuard() === redactor` object-identity verification succeeds.
 */
export interface CardFieldGuard {
  hasLiveMaterial(sessionId: string, pageId: string): boolean;
  redact(text: string, sessionId?: string, pageId?: string): string;
  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean;
  arm(sessionId: string, pageId: string, secrets: readonly string[]): void;
  disarm(sessionId: string, pageId: string): void;
  disarmSession(sessionId: string): void;
}

const MASK_SEPARATOR = '[\\s\\u00A0.\\-\\u2010-\\u2015\\u2212_]';
const MASKED_DIGITS_ONLY_RE = new RegExp(`^(?:\\d|${MASK_SEPARATOR})+$`);
const DIGIT_RUN_RE = new RegExp(`\\d(?:${MASK_SEPARATOR}*\\d)*`, 'g');

function digitRuns(text: string): Array<{ readonly run: string; readonly digits: string }> {
  const runs: Array<{ readonly run: string; readonly digits: string }> = [];
  for (const match of text.matchAll(DIGIT_RUN_RE)) {
    const run = match[0];
    runs.push({ run, digits: run.replace(/[^\d]/g, '') });
  }
  return runs;
}

/**
 * Payment-grade live card material redactor lifted from v3 `platform/payments/card-redaction.ts`.
 * - Longest-first literal stripping + `digitRuns` mask-separator containment (spaces, NBSP, dots,
 *   ASCII/Unicode dashes, minus sign, underscores, and mixed masks).
 * - Standalone short-digit CVV regex that NEVER corrupts prices like `$41.23` or `742.00`.
 */
export class CardMaterialRedactor implements CardFieldGuard {
  private readonly liveByPage = new Map<string, Set<string>>();
  private storedSecretProviders: Array<() => readonly string[]> = [];

  /** Register a provider for stored card PAN variants so daemon-wide redaction catches stored cards even before checkout fill. */
  registerStoredSecretProvider(provider: () => readonly string[]): () => void {
    this.storedSecretProviders.push(provider);
    return () => {
      this.storedSecretProviders = this.storedSecretProviders.filter((p) => p !== provider);
    };
  }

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
          // Also track 4-digit grouped representations so reformatted card inputs are stripped
          const groupedSpace = digitsOnly.replace(/(.{4})(?=.)/g, '$1 ');
          const groupedDash = digitsOnly.replace(/(.{4})(?=.)/g, '$1-');
          set.add(groupedSpace);
          set.add(groupedDash);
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

  /** Return all currently armed and stored long secret strings (PANs, >= 6 chars) for daemon-wide event/tool redaction. */
  allLiveSecretValues(): string[] {
    const out = new Set<string>();
    for (const set of this.liveByPage.values()) {
      for (const s of set) {
        if (s.length >= 6) out.add(s);
      }
    }
    for (const provider of this.storedSecretProviders) {
      try {
        for (const s of provider()) {
          if (s.length >= 6) out.add(s);
        }
      } catch { /* never let a redaction provider throw */ }
    }
    return [...out];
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
    // Always protect stored PANs (>= 6 chars, never short digits) even before fillCard or after disarm
    for (const provider of this.storedSecretProviders) {
      try {
        for (const s of provider()) {
          if (s.length >= 6) out.add(s);
        }
      } catch { /* never let a redaction provider throw */ }
    }
    return [...out].sort((a, b) => b.length - a.length);
  }

  private static escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private static cvvBoundaryRegex(secret: string, flags = ''): RegExp {
    const escaped = CardMaterialRedactor.escapeRegex(secret);
    return new RegExp(`(?<![\\d$€£¥₹₩]|\\d[.,])${escaped}(?!\\d|[.,]\\d)`, flags);
  }

  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean {
    if (!text) return false;
    const longDigitSecrets: string[] = [];
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (/^\d{3,4}$/.test(secret)) {
        if (CardMaterialRedactor.cvvBoundaryRegex(secret).test(text)) return true;
      } else if (secret.length >= 3) {
        if (text.includes(secret)) return true;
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
    const secrets = this.collectSecrets(sessionId, pageId);
    const longDigitSecrets: string[] = [];
    const cvvSecrets: string[] = [];
    for (const secret of secrets) {
      if (/^\d{3,4}$/.test(secret)) {
        cvvSecrets.push(secret);
      } else if (secret.length >= 3) {
        out = out.split(secret).join('[REDACTED_CARD_FIELD]');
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
      out = out.replace(CardMaterialRedactor.cvvBoundaryRegex(cvv, 'g'), '[REDACTED_CVV]');
    }
    return out;
  }
}
