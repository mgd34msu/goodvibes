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
    const clean = secrets.map((s) => s.trim()).filter((s) => s.length >= 3);
    if (clean.length === 0) return;
    const k = this.key(sessionId, pageId);
    const set = this.liveByPage.get(k) ?? new Set<string>();
    for (const s of clean) set.add(s);
    this.liveByPage.set(k, set);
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

  containsLiveMaterial(text: string, sessionId?: string, pageId?: string): boolean {
    if (!text) return false;
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (secret.length >= 4 && text.includes(secret)) return true;
    }
    return false;
  }

  redact(text: string, sessionId?: string, pageId?: string): string {
    if (!text) return text;
    let out = redactLocalText(text);
    for (const secret of this.collectSecrets(sessionId, pageId)) {
      if (secret.length >= 4) {
        out = out.split(secret).join('[REDACTED_CARD_FIELD]');
      } else if (secret.length === 3 && /^\d{3}$/.test(secret)) {
        // Standalone 3-digit CVV: never blank prices like `$41.23` or `742.00`
        out = out.replace(new RegExp(`(?<![\\d.$])${secret}(?!\\d|\\.\\d)`, 'g'), '[REDACTED_CVV]');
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
  readonly failedField?: string | undefined;
  readonly reason?: string | undefined;
}

export interface SecretFillDriver {
  probeSelector(selector: string): Promise<boolean>;
  typeIntoSelector(selector: string, value: string): Promise<boolean>;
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
    return { ok: false, filled: [], reason: 'No secret fields supplied' };
  }

  // Phase 1: Preflight probe every selector before typing any character
  for (const entry of entries) {
    let found = false;
    try {
      found = await driver.probeSelector(entry.selector);
    } catch {
      return {
        ok: false,
        filled: [],
        failedField: entry.fieldName,
        reason: `Target input for "${entry.fieldName}" could not be probed`,
      };
    }
    if (!found) {
      return {
        ok: false,
        filled: [],
        failedField: entry.fieldName,
        reason: `Target input for "${entry.fieldName}" was not found on page`,
      };
    }
  }

  // Phase 2: Fill sequentially, scrubbing any driver error completely
  const filled: string[] = [];
  for (const entry of entries) {
    try {
      const ok = await driver.typeIntoSelector(entry.selector, entry.value);
      if (!ok) {
        return {
          ok: false,
          filled,
          failedField: entry.fieldName,
          reason: `Target input for "${entry.fieldName}" rejected fill`,
        };
      }
      filled.push(entry.fieldName);
    } catch {
      return {
        ok: false,
        filled,
        failedField: entry.fieldName,
        reason: `Driver error while filling "${entry.fieldName}" (details withheld for secret containment)`,
      };
    }
  }

  return { ok: true, filled };
}
