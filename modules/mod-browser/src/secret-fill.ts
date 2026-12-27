/** What keeps the card data that is filled into a page from the agent. Without one given by the service, the module has its own. */
export { CardMaterialRedactor as DefaultCardFieldGuard, type CardFieldGuard } from '@goodvibes/redaction';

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
