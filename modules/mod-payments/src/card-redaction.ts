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

/**
 * Payment-grade live card material redactor lifted from v3 `platform/payments/card-redaction.ts`.
 * - Longest-first literal stripping (handles raw PAN and spaced/dashed reformattings like `4111 1111 ...`).
 * - Standalone short-digit CVV regex that NEVER corrupts prices like `$41.23` or `742.00`.
 */
export class CardMaterialRedactor implements CardFieldGuard {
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
      const digitsOnly = trimmed.replace(/[\s-]/g, '');
      if (digitsOnly.length >= 12 && /^\d+$/.test(digitsOnly)) {
        set.add(digitsOnly);
        // Also track 4-digit grouped representations so reformatted card inputs are stripped
        const groupedSpace = digitsOnly.replace(/(.{4})(?=.)/g, '$1 ');
        const groupedDash = digitsOnly.replace(/(.{4})(?=.)/g, '$1-');
        set.add(groupedSpace);
        set.add(groupedDash);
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

  /** Return all currently armed long secret strings (PANs, >= 6 chars) for daemon-wide event/tool redaction. */
  allLiveSecretValues(): string[] {
    const out = new Set<string>();
    for (const set of this.liveByPage.values()) {
      for (const s of set) {
        if (s.length >= 6) out.add(s);
      }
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
    return [...out].sort((a, b) => b.length - a.length);
  }

  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean {
    if (!text) return false;
    const normalized = text.replace(/[\s-]/g, '');
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (secret.length >= 6) {
        if (text.includes(secret)) return true;
        const secretDigits = secret.replace(/[\s-]/g, '');
        if (secretDigits.length >= 12 && normalized.includes(secretDigits)) return true;
      } else if (/^\d{3,4}$/.test(secret)) {
        const re = new RegExp(`(?<![\\d.$])${secret}(?!\\d|\\.\\d)`);
        if (re.test(text)) return true;
      }
    }
    return false;
  }

  redact(text: string, sessionId?: string, pageId?: string): string {
    if (!text) return text;
    let out = redactLocalText(text);
    const secrets = this.collectSecrets(sessionId, pageId);
    for (const secret of secrets) {
      if (secret.length >= 6) {
        out = out.split(secret).join('[REDACTED_CARD_FIELD]');
        const digits = secret.replace(/[\s-]/g, '');
        if (digits.length >= 12 && /^\d+$/.test(digits)) {
          // Catch arbitrary spacing/dash formatting between PAN digits
          const flexPattern = digits.split('').join('[\\s-]?');
          out = out.replace(new RegExp(flexPattern, 'g'), '[REDACTED_CARD_FIELD]');
        }
      } else if (/^\d{3,4}$/.test(secret)) {
        // Standalone short-digit CVV/CVC: never blank prices like `$41.23` or `742.00`
        out = out.replace(new RegExp(`(?<![\\d.$])${secret}(?!\\d|\\.\\d)`, 'g'), '[REDACTED_CVV]');
      }
    }
    return out;
  }
}
