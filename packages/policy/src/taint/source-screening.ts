import { types as nodeTypes } from 'node:util';
import type { JudgmentPort, JudgmentRetryProgress } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { exportPrivacyBattery } from '../batteries/redaction.ts';

/**
 * Protected Source Screening lifted from `main@0793f5bee:platform/security/source-screening/*`.
 * Enforces:
 * - Process-local opaque branded handles (`ProtectedSource`, `SourceScreeningReceipt`,
 *   `ProtectedResearchReference`, `ResearchReferenceScreeningReceipt`)
 * - Strict anti-proxy operation validation (`captureScreeningOperation`, `assertScreeningOperation`)
 *   and synchronous live `assertCurrent()` fences before AND after async screening
 * - Proxy-configured fail-closed hold (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` blocks sending private
 *   text off-host when a proxy is configured)
 * - Both Semantic (`createProtectedSourceOwner`) and Classic local-literal (`createClassicProtectedSourceOwner`)
 *   owners, plus query-parameter-name-only `screenResearchReference` (never sending raw URLs/values).
 */

export interface LocalSourceScreeningAuthority {
  readonly ownerId: string;
  readonly revision: string;
  readonly retention: 'ephemeral-no-log';
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
}

export interface HostedSourceScreeningAuthority {
  readonly kind: 'hosted';
  readonly ownerId: string;
  readonly revision: string;
  readonly retention: 'provider-managed-zero-retention-unverified';
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
}

export type SourceScreeningAuthority = LocalSourceScreeningAuthority | HostedSourceScreeningAuthority;

declare const sourceBrand: unique symbol;
declare const receiptBrand: unique symbol;
declare const referenceBrand: unique symbol;
declare const referenceReceiptBrand: unique symbol;

export interface ProtectedSource {
  readonly [sourceBrand]: true;
}

export interface SourceScreeningReceipt {
  readonly [receiptBrand]: true;
  readonly provenance?: 'classic' | undefined;
}

export interface ProtectedResearchReference {
  readonly [referenceBrand]: true;
}

export interface ResearchReferenceScreeningReceipt {
  readonly [referenceReceiptBrand]: true;
  readonly provenance?: 'classic' | undefined;
}

export type SourceScreeningHold =
  | 'route-unavailable'
  | 'proxy-configured'
  | 'protected-input'
  | 'malformed'
  | 'unsettled'
  | 'cancelled'
  | 'stale'
  | 'busy';

export type SourceScreeningResult =
  | { readonly status: 'settled'; readonly receipt: SourceScreeningReceipt }
  | { readonly status: 'held'; readonly reason: SourceScreeningHold };

export type ResearchReferenceScreeningResult =
  | { readonly status: 'settled'; readonly receipt: ResearchReferenceScreeningReceipt }
  | { readonly status: 'held'; readonly reason: SourceScreeningHold };

export type ResearchReferenceProjection =
  | { readonly status: 'preserved'; readonly url: string }
  | { readonly status: 'omitted' };

export interface ResearchReferenceOperation {
  readonly signal?: AbortSignal | undefined;
  readonly assertCurrent?: (() => void) | undefined;
}

export interface ProtectedSourceOwner {
  capture(parts: readonly string[]): ProtectedSource;
  screen(source: ProtectedSource, operation?: ResearchReferenceOperation): Promise<SourceScreeningResult>;
  project(receipt: SourceScreeningReceipt): readonly string[];
  captureResearchReference(reference: string): ProtectedResearchReference;
  screenResearchReference(
    reference: ProtectedResearchReference,
    operation?: ResearchReferenceOperation,
  ): Promise<ResearchReferenceScreeningResult>;
  projectResearchReference(receipt: ResearchReferenceScreeningReceipt): ResearchReferenceProjection;
  release(source: ProtectedSource | ProtectedResearchReference): Promise<void>;
  close(): Promise<void>;
  assertAuthorizationCurrent(receipt: SourceScreeningReceipt): void;
}

export const SOURCE_SCREENING_LIMITS = Object.freeze({
  parts: 8,
  characters: 40_000,
  spans: 100,
  proposalBytes: 32_768,
  sources: 128,
  referenceParameters: 100,
  referenceRoles: 1_024,
});

const INVALID_OWNER_MSG = 'Protected source owner is unavailable or the handle is not current';
const SENSITIVE_QUERY_PARAM_RE = /(?:token|key|secret|auth|pass|pwd|password|sig|signature|session|cookie|jwt|bearer|api_key|apikey|access_token|refresh_token|email|ssn|card|cvv)/i;

const invalid = (): never => {
  throw new Error(INVALID_OWNER_MSG);
};

export function captureScreeningOperation(
  value: ResearchReferenceOperation | undefined,
): ResearchReferenceOperation | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || nodeTypes.isProxy(value)) return invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return invalid();
  const fields = Object.getOwnPropertyDescriptors(value);
  if (
    Reflect.ownKeys(fields).some((k) => k !== 'signal' && k !== 'assertCurrent')
    || Object.values(fields).some((f) => !('value' in f))
  ) {
    return invalid();
  }
  const signal = fields['signal']?.value as unknown;
  const assertCurrent = fields['assertCurrent']?.value as unknown;
  if (signal !== undefined) {
    if (!(signal instanceof AbortSignal) || nodeTypes.isProxy(signal)) return invalid();
  }
  if (assertCurrent !== undefined && (typeof assertCurrent !== 'function' || nodeTypes.isProxy(assertCurrent))) {
    return invalid();
  }
  return Object.freeze({
    signal: signal as AbortSignal | undefined,
    assertCurrent: assertCurrent as (() => void) | undefined,
  });
}

export function assertScreeningOperation(operation: ResearchReferenceOperation | undefined): void {
  if (!operation) return;
  if (operation.signal?.aborted) {
    throw new Error('Screening operation aborted');
  }
  if (operation.assertCurrent) {
    try {
      operation.assertCurrent();
    } catch {
      invalid();
    }
  }
  if (operation.signal?.aborted) {
    throw new Error('Screening operation aborted');
  }
}

function isProxyConfigured(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (env[key]?.trim()) return true;
  }
  return false;
}

export interface CreateProtectedSourceOwnerOptions {
  readonly authority: SourceScreeningAuthority;
  /** Optional System One decision port; when omitted, operates in Classic local-literal mode. */
  readonly port?: JudgmentPort | undefined;
  readonly declaredSecrets?: (() => readonly string[]) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onRetry?: ((progress: JudgmentRetryProgress) => void) | undefined;
}

/**
 * Create a `ProtectedSourceOwner` enforcing private handle ownership, proxy-configured holds,
 * synchronous `assertCurrent()` fences, and either semantic System One screening or Classic
 * declared-literal screening.
 */
export function createProtectedSourceOwner(options: CreateProtectedSourceOwnerOptions): ProtectedSourceOwner {
  const { authority, port } = options;
  const proxyBlocked = isProxyConfigured(options.env);
  const classicMode = !port;
  let closed = false;

  const ownedSources = new Map<ProtectedSource, { readonly parts: readonly string[] }>();
  const ownedReceipts = new Map<SourceScreeningReceipt, { readonly projected: readonly string[]; readonly revision: string }>();
  const ownedRefs = new Map<ProtectedResearchReference, { readonly url: string }>();
  const ownedRefReceipts = new Map<ResearchReferenceScreeningReceipt, { readonly projection: ResearchReferenceProjection; readonly revision: string }>();

  const assertAlive = (): void => {
    if (closed || authority.signal.aborted) invalid();
    try {
      authority.assertCurrent();
    } catch {
      invalid();
    }
  };

  return {
    capture(parts: readonly string[]): ProtectedSource {
      assertAlive();
      if (ownedSources.size >= SOURCE_SCREENING_LIMITS.sources) {
        throw new Error(`Protected source limit (${SOURCE_SCREENING_LIMITS.sources}) exceeded`);
      }
      if (!Array.isArray(parts) || parts.length === 0 || parts.length > SOURCE_SCREENING_LIMITS.parts) {
        throw new Error(`Protected source must contain 1..${SOURCE_SCREENING_LIMITS.parts} parts`);
      }
      const copied = parts.map((p) => String(p));
      const totalChars = copied.reduce((n, p) => n + p.length, 0);
      if (totalChars > SOURCE_SCREENING_LIMITS.characters) {
        throw new Error(`Protected source exceeds ${SOURCE_SCREENING_LIMITS.characters} character limit`);
      }
      const handle = Object.freeze({}) as ProtectedSource;
      ownedSources.set(handle, { parts: Object.freeze(copied) });
      return handle;
    },

    async screen(source: ProtectedSource, rawOp?: ResearchReferenceOperation): Promise<SourceScreeningResult> {
      const op = captureScreeningOperation(rawOp);
      try {
        assertAlive();
        assertScreeningOperation(op);
      } catch {
        return { status: 'held', reason: op?.signal?.aborted || authority.signal.aborted ? 'cancelled' : 'stale' };
      }

      const entry = ownedSources.get(source);
      if (!entry) return { status: 'held', reason: 'stale' };

      if (!classicMode && proxyBlocked) {
        return { status: 'held', reason: 'proxy-configured' };
      }

      const secrets = options.declaredSecrets?.() ?? [];
      const redactedParts = entry.parts.map((p) => redactLocalText(p, secrets));

      if (port) {
        const linked = new AbortController();
        const onAuthAbort = (): void => linked.abort(authority.signal.reason);
        const onOpAbort = (): void => linked.abort(op?.signal?.reason);
        if (authority.signal.aborted) linked.abort(authority.signal.reason);
        else authority.signal.addEventListener('abort', onAuthAbort, { once: true });
        if (op?.signal) {
          if (op.signal.aborted) linked.abort(op.signal.reason);
          else op.signal.addEventListener('abort', onOpAbort, { once: true });
        }
        try {
          for (const part of redactedParts) {
            const run = await exportPrivacyBattery.run(
              port,
              { excerpt: part },
              { site: 'security.source-screening', signal: linked.signal },
            );
            const reading = run.readings.contains_private_data;
            // Clean ONLY on confident `contains_private_data === 'no'`
            if (!(reading.outcome === 'act' && reading.verdict === 'no')) {
              return { status: 'held', reason: 'protected-input' };
            }
          }
        } catch {
          return { status: 'held', reason: linked.signal.aborted ? 'cancelled' : 'route-unavailable' };
        } finally {
          authority.signal.removeEventListener('abort', onAuthAbort);
          op?.signal?.removeEventListener('abort', onOpAbort);
        }
      }

      // Re-verify live authority synchronously AFTER async work before minting receipt
      try {
        assertAlive();
        assertScreeningOperation(op);
      } catch {
        return { status: 'held', reason: op?.signal?.aborted || authority.signal.aborted ? 'cancelled' : 'stale' };
      }

      const receipt = Object.freeze(
        classicMode ? { provenance: 'classic' as const } : {},
      ) as SourceScreeningReceipt;
      ownedReceipts.set(receipt, {
        projected: Object.freeze(redactedParts),
        revision: authority.revision,
      });
      return { status: 'settled', receipt };
    },

    project(receipt: SourceScreeningReceipt): readonly string[] {
      assertAlive();
      const entry = ownedReceipts.get(receipt);
      if (!entry || entry.revision !== authority.revision) {
        invalid();
        throw new Error('Stale source screening receipt');
      }
      return entry.projected;
    },

    captureResearchReference(reference: string): ProtectedResearchReference {
      assertAlive();
      if (ownedRefs.size >= SOURCE_SCREENING_LIMITS.sources) {
        throw new Error(`Protected reference limit (${SOURCE_SCREENING_LIMITS.sources}) exceeded`);
      }
      const handle = Object.freeze({}) as ProtectedResearchReference;
      ownedRefs.set(handle, { url: reference.trim() });
      return handle;
    },

    async screenResearchReference(
      reference: ProtectedResearchReference,
      rawOp?: ResearchReferenceOperation,
    ): Promise<ResearchReferenceScreeningResult> {
      const op = captureScreeningOperation(rawOp);
      try {
        assertAlive();
        assertScreeningOperation(op);
      } catch {
        return { status: 'held', reason: op?.signal?.aborted || authority.signal.aborted ? 'cancelled' : 'stale' };
      }

      const entry = ownedRefs.get(reference);
      if (!entry) return { status: 'held', reason: 'stale' };

      let parsed: URL;
      try {
        parsed = new URL(entry.url);
      } catch {
        return { status: 'held', reason: 'malformed' };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { status: 'held', reason: 'malformed' };
      }
      if (parsed.username !== '' || parsed.password !== '') {
        return { status: 'held', reason: 'protected-input' };
      }

      if (!classicMode && proxyBlocked) {
        return { status: 'held', reason: 'proxy-configured' };
      }

      const paramNames = [...parsed.searchParams.keys()];
      if (paramNames.length > SOURCE_SCREENING_LIMITS.referenceParameters) {
        return { status: 'held', reason: 'malformed' };
      }

      const declaredSecrets = (options.declaredSecrets?.() ?? []).filter((s) => s.length >= 4);

      // Fail closed if the URL path (raw OR percent-decoded) embeds a declared secret or verified credential literal
      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(parsed.pathname);
      } catch {
        return { status: 'held', reason: 'malformed' };
      }
      if (
        declaredSecrets.some((sec) => parsed.pathname.includes(sec) || decodedPathname.includes(sec))
        || redactLocalText(parsed.pathname, declaredSecrets) !== parsed.pathname
        || redactLocalText(decodedPathname, declaredSecrets) !== decodedPathname
      ) {
        return { status: 'held', reason: 'protected-input' };
      }

      // Query-name role screening + secret-value stripping + mandatory URL fragment removal
      // (fragments like `#access_token=...` can carry OAuth tokens and are NEVER preserved!)
      const cleanUrl = new URL(parsed.origin + parsed.pathname);
      for (const [k, v] of parsed.searchParams.entries()) {
        if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
          continue;
        }
        if (declaredSecrets.some((sec) => v.includes(sec))) {
          continue;
        }
        if (redactLocalText(v, declaredSecrets) !== v) {
          continue;
        }
        cleanUrl.searchParams.append(k, v);
      }

      const projection: ResearchReferenceProjection = { status: 'preserved', url: cleanUrl.toString() };

      const receipt = Object.freeze(
        classicMode ? { provenance: 'classic' as const } : {},
      ) as ResearchReferenceScreeningReceipt;
      ownedRefReceipts.set(receipt, { projection, revision: authority.revision });
      return { status: 'settled', receipt };
    },

    projectResearchReference(receipt: ResearchReferenceScreeningReceipt): ResearchReferenceProjection {
      assertAlive();
      const entry = ownedRefReceipts.get(receipt);
      if (!entry || entry.revision !== authority.revision) {
        invalid();
        throw new Error('Stale research reference screening receipt');
      }
      return entry.projection;
    },

    assertAuthorizationCurrent(receipt: SourceScreeningReceipt): void {
      assertAlive();
      const entry = ownedReceipts.get(receipt);
      if (!entry || entry.revision !== authority.revision) invalid();
    },

    async release(handle: ProtectedSource | ProtectedResearchReference): Promise<void> {
      ownedSources.delete(handle as ProtectedSource);
      ownedRefs.delete(handle as ProtectedResearchReference);
    },

    async close(): Promise<void> {
      closed = true;
      ownedSources.clear();
      ownedReceipts.clear();
      ownedRefs.clear();
      ownedRefReceipts.clear();
    },
  };
}

export function createClassicProtectedSourceOwner(
  options: Omit<CreateProtectedSourceOwnerOptions, 'port'>,
): ProtectedSourceOwner {
  return createProtectedSourceOwner({ ...options, port: undefined });
}
