/**
 * Isolated encrypted card material store lifted from v3 `platform/payments/card-material.ts`.
 *
 * SECURITY INVARIANTS:
 * - Raw PAN and CVV are NEVER stored in SQLite payment profile rows, NEVER echoed in RPC responses,
 *   NEVER included in thrown Error messages, and NEVER sent to any LLM or decision model.
 * - Persistent card numbers + holder names live ONLY in the encrypted `CardSecretPort` under `payments.card.<profileId>`.
 * - Security codes (CVV/CVC) can be held purely ephemerally in memory per `(sessionId, profileId)` with automatic expiry
 *   and explicit clear after fill.
 */

export const PAYMENT_CARD_SECRET_PREFIX = 'payments.card.';

export interface CardSecretPort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
}

export interface CardMaterialRecord {
  readonly number: string;
  readonly cardholderName: string;
  readonly expMonth: number;
  readonly expYear: number;
  readonly postalCode?: string | undefined;
  readonly securityCode?: string | undefined;
}

export interface CardMaterialSummary {
  readonly profileId: string;
  readonly hasStoredCard: boolean;
  readonly hasEphemeralSecurityCode: boolean;
  readonly last4?: string | undefined;
  readonly expMonth?: number | undefined;
  readonly expYear?: number | undefined;
}

interface StoredCardBlob {
  readonly number: string;
  readonly cardholderName: string;
  readonly expMonth: number;
  readonly expYear: number;
  readonly postalCode?: string | undefined;
}

function normalizeDigits(raw: string): string {
  return raw.replace(/[\s-]/g, '');
}

function isValidPanDigits(digits: string): boolean {
  return /^\d{12,19}$/.test(digits);
}

function isValidSecurityCode(code: string): boolean {
  return /^\d{3,4}$/.test(code);
}

export class CardMaterialStore {
  private readonly ephemeralCvv = new Map<string, { readonly code: string; readonly expiresAt: number }>();

  constructor(private readonly secretStore?: CardSecretPort) {}

  private validateProfileId(profileId: string): string {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(profileId)) {
      throw new Error('Invalid payment profile identifier');
    }
    return profileId;
  }

  private ephemeralKey(sessionId: string, profileId: string): string {
    return `${sessionId}::${profileId}`;
  }

  /**
   * Persist card material into the encrypted secret vault (NEVER into SQLite).
   * Returns only non-secret summary metadata (`last4`, expiry).
   */
  setCardMaterial(profileId: string, input: CardMaterialRecord): CardMaterialSummary {
    if (!this.secretStore) {
      throw new Error('Encrypted secret vault is not configured for payment card material');
    }
    const safeId = this.validateProfileId(profileId);
    const number = normalizeDigits(input.number);
    if (!isValidPanDigits(number)) {
      throw new Error('Card number format is invalid');
    }
    const cardholderName = input.cardholderName.trim();
    if (!cardholderName) {
      throw new Error('Cardholder name is required');
    }
    if (!Number.isInteger(input.expMonth) || input.expMonth < 1 || input.expMonth > 12) {
      throw new Error('Card expiration month is invalid');
    }
    if (!Number.isInteger(input.expYear) || input.expYear < 2024 || input.expYear > 2099) {
      throw new Error('Card expiration year is invalid');
    }
    const securityCode = input.securityCode?.trim();
    if (securityCode !== undefined && securityCode !== '') {
      throw new Error('Security codes (CVV/CVC) must never be persisted at rest; supply them ephemerally per checkout via setEphemeralSecurityCode().');
    }
    const blob: StoredCardBlob = {
      number,
      cardholderName,
      expMonth: input.expMonth,
      expYear: input.expYear,
      ...(input.postalCode?.trim() ? { postalCode: input.postalCode.trim() } : {}),
    };
    this.secretStore.set(`payments.card.${safeId}`, JSON.stringify(blob));
    return {
      profileId: safeId,
      hasStoredCard: true,
      hasEphemeralSecurityCode: false,
      last4: number.slice(-4),
      expMonth: input.expMonth,
      expYear: input.expYear,
    };
  }

  /**
   * Hold a one-time owner-supplied security code purely in memory for a checkout window.
   */
  setEphemeralSecurityCode(sessionId: string, profileId: string, rawCode: string, ttlMs = 10 * 60_000): void {
    const safeId = this.validateProfileId(profileId);
    const code = rawCode.trim();
    if (!isValidSecurityCode(code)) {
      throw new Error('Security code format is invalid');
    }
    this.ephemeralCvv.set(this.ephemeralKey(sessionId, safeId), {
      code,
      expiresAt: Date.now() + Math.max(5_000, Math.min(ttlMs, 30 * 60_000)),
    });
  }

  clearEphemeralSecurityCode(sessionId: string, profileId: string): void {
    const safeId = this.validateProfileId(profileId);
    this.ephemeralCvv.delete(this.ephemeralKey(sessionId, safeId));
  }

  clearSessionSecurityCodes(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const k of [...this.ephemeralCvv.keys()]) {
      if (k.startsWith(prefix)) this.ephemeralCvv.delete(k);
    }
  }

  clearAllEphemeralSecurityCodes(): void {
    this.ephemeralCvv.clear();
  }

  /**
   * Internal-only read used exclusively by `fillCard(...)` inside the checkout driver.
   * NEVER expose the return value across RPC or model boundaries.
   */
  readForFill(profileId: string, sessionId?: string): CardMaterialRecord | null {
    if (!this.secretStore) return null;
    const safeId = this.validateProfileId(profileId);
    const raw = this.secretStore.get(`payments.card.${safeId}`);
    if (!raw) return null;
    let parsed: StoredCardBlob;
    try {
      parsed = JSON.parse(raw) as StoredCardBlob;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed.number !== 'string' || !isValidPanDigits(parsed.number)) {
      return null;
    }
    // Security codes are strictly ephemeral in memory (never read back from persisted vault blobs)
    let securityCode: string | undefined;
    if (sessionId) {
      const ek = this.ephemeralKey(sessionId, safeId);
      const entry = this.ephemeralCvv.get(ek);
      if (entry) {
        if (entry.expiresAt > Date.now()) {
          securityCode = entry.code;
        } else {
          this.ephemeralCvv.delete(ek);
        }
      }
    }
    return {
      number: parsed.number,
      cardholderName: parsed.cardholderName,
      expMonth: parsed.expMonth,
      expYear: parsed.expYear,
      ...(parsed.postalCode ? { postalCode: parsed.postalCode } : {}),
      ...(securityCode ? { securityCode } : {}),
    };
  }

  summarize(profileId: string, sessionId?: string): CardMaterialSummary {
    const mat = this.readForFill(profileId, sessionId);
    const hasEphemeral = sessionId ? this.hasValidEphemeralCode(sessionId, profileId) : false;
    if (!mat) {
      return { profileId, hasStoredCard: false, hasEphemeralSecurityCode: hasEphemeral };
    }
    return {
      profileId,
      hasStoredCard: true,
      hasEphemeralSecurityCode: hasEphemeral,
      last4: mat.number.slice(-4),
      expMonth: mat.expMonth,
      expYear: mat.expYear,
    };
  }

  /**
   * Collect all stored PAN values (raw + spaced + dashed variants) for daemon-wide redaction
   * across known payment profile IDs. Never returns short CVVs or mutates state.
   */
  collectRedactionValues(profileIds: readonly string[]): string[] {
    if (!this.secretStore) return [];
    const out = new Set<string>();
    for (const profileId of profileIds) {
      let mat: CardMaterialRecord | null = null;
      try {
        mat = this.readForFill(profileId);
      } catch {
        continue;
      }
      if (!mat) continue;
      const digits = mat.number.replace(/[\s-]/g, '');
      if (digits.length >= 12 && /^\d+$/.test(digits)) {
        out.add(digits);
        const delims = [' ', '-', '+', '/', '%20', '%2D'] as const;
        for (const delim of delims) {
          out.add(digits.replace(/(.{4})(?=.)/g, `$1${delim}`));
        }
        // AMEX 15-digit 4-6-5 grouping
        if (digits.length === 15) {
          const parts = [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)];
          for (const delim of delims) {
            out.add(parts.join(delim));
          }
        }
        // Diners Club 14-digit 4-6-4 grouping
        if (digits.length === 14) {
          const parts = [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 14)];
          for (const delim of delims) {
            out.add(parts.join(delim));
          }
        }
      }
    }
    return [...out];
  }

  deleteCardMaterial(profileId: string): boolean {
    const safeId = this.validateProfileId(profileId);
    for (const k of [...this.ephemeralCvv.keys()]) {
      if (k.endsWith(`::${safeId}`)) this.ephemeralCvv.delete(k);
    }
    if (!this.secretStore) return false;
    return this.secretStore.delete(`payments.card.${safeId}`);
  }

  private hasValidEphemeralCode(sessionId: string, profileId: string): boolean {
    const ek = this.ephemeralKey(sessionId, profileId);
    const entry = this.ephemeralCvv.get(ek);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      this.ephemeralCvv.delete(ek);
      return false;
    }
    return true;
  }
}
