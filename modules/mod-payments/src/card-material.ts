/**
 * Isolated encrypted card material store.
 *
 * SECURITY INVARIANTS:
 * - Raw PAN and CVV are NEVER stored in SQLite payment profile rows, NEVER echoed in RPC responses,
 *   NEVER included in thrown Error messages, and NEVER sent to any LLM or decision model.
 * - Card number, holder name, expiry and security code (CVV/CVC) live ONLY in the encrypted `CardSecretPort`, together
 *   in one entry under `payments.card.<profileId>`. They stay there until the card is stored anew or deleted.
 * - A card stored without a security code works; the code can be added to it later.
 */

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
  readonly hasSecurityCode: boolean;
  readonly last4?: string | undefined;
  readonly expMonth?: number | undefined;
  readonly expYear?: number | undefined;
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
  /** Called when a card's number or CVV was stored or deleted. */
  onListChanged: (() => void) | undefined;

  constructor(private readonly secretStore?: CardSecretPort) {}

  private validateProfileId(profileId: string): string {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(profileId)) {
      throw new Error('Invalid payment profile identifier');
    }
    return profileId;
  }

  private write(safeId: string, card: CardMaterialRecord): CardMaterialSummary {
    if (!this.secretStore) {
      throw new Error('Encrypted secret vault is not configured for payment card material');
    }
    this.secretStore.set(`payments.card.${safeId}`, JSON.stringify(card));
    this.onListChanged?.();
    return this.summarize(safeId);
  }

  /**
   * Persist card material into the encrypted secret vault (NEVER into SQLite).
   * Returns only non-secret summary metadata (`last4`, expiry).
   */
  setCardMaterial(profileId: string, input: CardMaterialRecord): CardMaterialSummary {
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
    const given = input.securityCode?.trim();
    if (given && !isValidSecurityCode(given)) {
      throw new Error('Security code format is invalid');
    }
    // The same card stored again without its code, for example with a corrected name, keeps the one it has.
    const before = given ? null : this.readForFill(safeId);
    const sameCard = before?.number === number && before.expMonth === input.expMonth && before.expYear === input.expYear;
    const securityCode = given || (sameCard ? before.securityCode : undefined);
    const postalCode = input.postalCode?.trim();
    return this.write(safeId, {
      number,
      cardholderName,
      expMonth: input.expMonth,
      expYear: input.expYear,
      ...(postalCode ? { postalCode } : {}),
      ...(securityCode ? { securityCode } : {}),
    });
  }

  /** Store the security code of a card that is stored already, in place of one it has. */
  setSecurityCode(profileId: string, rawCode: string): CardMaterialSummary {
    const safeId = this.validateProfileId(profileId);
    const securityCode = rawCode.trim();
    if (!isValidSecurityCode(securityCode)) {
      throw new Error('Security code format is invalid');
    }
    const card = this.readForFill(safeId);
    if (!card) {
      throw new Error('No card number is stored for this card yet, so its CVV has no use. Store the card first.');
    }
    return this.write(safeId, { ...card, securityCode });
  }

  /**
   * Internal-only read used exclusively by `fillCard(...)` inside the checkout driver.
   * NEVER expose the return value across RPC or model boundaries.
   */
  readForFill(profileId: string): CardMaterialRecord | null {
    if (!this.secretStore) return null;
    const safeId = this.validateProfileId(profileId);
    const raw = this.secretStore.get(`payments.card.${safeId}`);
    if (!raw) return null;
    let parsed: CardMaterialRecord;
    try {
      parsed = JSON.parse(raw) as CardMaterialRecord;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed.number !== 'string' || !isValidPanDigits(parsed.number)) {
      return null;
    }
    const { securityCode } = parsed;
    return {
      number: parsed.number,
      cardholderName: parsed.cardholderName,
      expMonth: parsed.expMonth,
      expYear: parsed.expYear,
      ...(parsed.postalCode ? { postalCode: parsed.postalCode } : {}),
      ...(typeof securityCode === 'string' && isValidSecurityCode(securityCode) ? { securityCode } : {}),
    };
  }

  /** Whether a text is the number of the card, its CVV or the date it expires. */
  isOfCard(profileId: string, text: string): boolean {
    if (!/^[\d\s./-]+$/.test(text)) return false;
    const card = this.readForFill(profileId);
    if (!card) return false;
    const digits = text.replace(/\D+/g, '');
    const year = String(card.expYear);
    const expiry = [String(card.expMonth), String(card.expMonth).padStart(2, '0')]
      .flatMap((month) => [year, year.slice(-2)].flatMap((each) => [month + each, each + month]));
    return [normalizeDigits(card.number), card.securityCode, ...expiry].includes(digits);
  }

  summarize(profileId: string): CardMaterialSummary {
    const mat = this.readForFill(profileId);
    if (!mat) {
      return { profileId, hasStoredCard: false, hasSecurityCode: false };
    }
    return {
      profileId,
      hasStoredCard: true,
      hasSecurityCode: mat.securityCode !== undefined,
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
    if (!this.secretStore) return false;
    const isDeleted = this.secretStore.delete(`payments.card.${safeId}`);
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
  }
}
