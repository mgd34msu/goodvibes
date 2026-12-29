/** What keeps the card data that is filled into a page from the agent. Without one given by the service, the module has its own. */
export { CardMaterialRedactor as DefaultCardFieldGuard, type CardDataHider, type CardFieldGuard } from '@goodvibes/redaction';

export interface SecretFillTarget {
  readonly fieldName: string;
  readonly selector: string;
  readonly value: string;
  /** Set for a field in a frame of the page: its ref in the last snapshot, and the address the frame had when it was looked at. */
  readonly frame?: FrameOfField | undefined;
}

export interface FrameOfField {
  readonly ref: string;
  readonly url: string;
}

/** Of a field in a frame: the frame shows another page by now, or nobody can see the field. */
export type FieldProblem = 'moved' | 'unseen';

export interface SecretFillBatchResult {
  readonly ok: boolean;
  readonly filled: readonly string[];
  readonly typedAny?: boolean | undefined;
  readonly failedField?: string | undefined;
  readonly reason?: string | undefined;
  readonly problem?: FieldProblem | undefined;
}

export interface SecretFillDriver {
  probeSelector(selector: string, fieldName?: string, frame?: FrameOfField): Promise<boolean | FieldProblem>;
  typeIntoSelector(selector: string, value: string, fieldName?: string, frame?: FrameOfField): Promise<boolean | FieldProblem>;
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
    let found: boolean | FieldProblem = false;
    try {
      found = await driver.probeSelector(entry.selector, entry.fieldName, entry.frame);
    } catch {
      return {
        ok: false,
        filled: [],
        typedAny: false,
        failedField: entry.fieldName,
        reason: `Target input for "${entry.fieldName}" could not be probed`,
      };
    }
    if (found !== true) {
      return {
        ok: false,
        filled: [],
        typedAny: false,
        failedField: entry.fieldName,
        reason: `Target input for "${entry.fieldName}" was not found on page`,
        ...(found ? { problem: found } : {}),
      };
    }
  }

  // Phase 2: Fill sequentially, scrubbing any driver error completely
  const filled: string[] = [];
  for (const entry of entries) {
    try {
      const typed = await driver.typeIntoSelector(entry.selector, entry.value, entry.fieldName, entry.frame);
      if (typed !== true) {
        return {
          ok: false,
          filled,
          typedAny: true,
          failedField: entry.fieldName,
          reason: `Target input for "${entry.fieldName}" rejected fill`,
          ...(typed ? { problem: typed } : {}),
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
