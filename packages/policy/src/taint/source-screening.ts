import { types as nodeTypes } from 'node:util';
import type { JudgmentPort, JudgmentRetryProgress } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { askEach } from '../batteries/ask-each.ts';
import { exportPrivacyBattery } from '../batteries/redaction.ts';
import { researchReferenceParameterRoleBattery } from '../batteries/security.ts';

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

const PIECE_CHARS = 39_000;
const OVERLAP_CHARS = 1_000;

/**
 * A text in pieces that can be captured one by one, so that all of a long one is looked at. Each piece begins a little
 * before the end of the one before it, and none cuts a word in two where that can be avoided, so that nothing which
 * must not be seen is missed or shown by half.
 */
export function piecesToScreen(text: string): readonly string[] {
  const pieces: string[] = [];
  let start = 0;
  while (text.length - start > PIECE_CHARS) {
    const end = behindSpace(text, start + PIECE_CHARS);
    pieces.push(text.slice(start, end));
    start = behindSpace(text, end - OVERLAP_CHARS);
  }
  pieces.push(text.slice(start));
  return pieces;
}

/** The place behind the last white space before `at`, as long as that is near. */
function behindSpace(text: string, at: number): number {
  for (let place = at; place > at - OVERLAP_CHARS; place--) if (/\s/.test(text.charAt(place - 1))) return place;
  return at;
}

const INVALID_OWNER_MSG = 'Protected source owner is unavailable or the handle is not current';
const SENSITIVE_QUERY_PARAM_RE = /(?:^|[_-])(?:token|key|secret|auth|pass|pwd|password|sig|signature|session|sessionid|sessid|jsessionid|phpsessid|aspsessionid|sid|pat|code|cred|creds|hmac|cookie|jwt|bearer|api_key|apikey|access_token|refresh_token|csrftoken|xsrf|email|ssn|card|cvv)(?:$|[_-])/i;
const RAW_REF_UNSAFE_CHARS_RE = /[\s\\\x00-\x1f\x7f]/;

interface CapturedAuthority {
  readonly ownerId: string;
  readonly retention: 'ephemeral-no-log' | 'provider-managed-zero-retention-unverified';
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly readRevision: () => string;
}

function captureAuthority(value: SourceScreeningAuthority): CapturedAuthority {
  if (!value || typeof value !== 'object' || nodeTypes.isProxy(value)) return invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const field of ['ownerId', 'retention', 'signal', 'assertCurrent'] as const) {
    const desc = descriptors[field];
    if (!desc || !('value' in desc)) return invalid();
  }
  const revDesc = descriptors['revision'];
  if (!revDesc || (!('value' in revDesc) && typeof revDesc.get !== 'function')) return invalid();
  const ownerId = descriptors['ownerId']?.value;
  const retention = descriptors['retention']?.value;
  const signal = descriptors['signal']?.value;
  const assertCurrent = descriptors['assertCurrent']?.value;
  const readRevision = (): string => {
    const r = 'value' in revDesc ? revDesc.value : revDesc.get!.call(value);
    if (typeof r !== 'string' || !r) return invalid();
    return r;
  };
  readRevision();
  if (typeof ownerId !== 'string' || !ownerId) return invalid();
  if (retention !== 'ephemeral-no-log' && retention !== 'provider-managed-zero-retention-unverified') return invalid();
  if (!(signal instanceof AbortSignal) || nodeTypes.isProxy(signal)) return invalid();
  if (typeof assertCurrent !== 'function' || nodeTypes.isProxy(assertCurrent)) return invalid();
  return Object.freeze({
    ownerId,
    retention,
    signal,
    assertCurrent: assertCurrent as () => void,
    readRevision,
  });
}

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

function isProxyConfigured(env?: Readonly<Record<string, string | undefined>>): boolean {
  const source = env ?? process.env;
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (source[key]?.trim()) return true;
  }
  return false;
}

type ParamRole = 'ordinary' | 'sensitive' | 'unsettled';

interface OwnedSourceEntry {
  readonly parts: readonly string[];
  readonly lifetime: AbortController;
  released: boolean;
  pending?: Promise<SourceScreeningResult> | undefined;
}

interface OwnedRefEntry {
  readonly url: string;
  readonly lifetime: AbortController;
  released: boolean;
  pending?: Promise<ResearchReferenceScreeningResult> | undefined;
}

const MAX_UNSETTLED_TEXT_CACHE = SOURCE_SCREENING_LIMITS.sources * SOURCE_SCREENING_LIMITS.parts;

export interface CreateProtectedSourceOwnerOptions {
  readonly authority: SourceScreeningAuthority;
  /** Optional System One decision port; when omitted, operates in Classic local-literal mode. */
  readonly port?: JudgmentPort | undefined;
  readonly declaredSecrets?: (() => readonly string[]) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onRetry?: ((progress: JudgmentRetryProgress) => void) | undefined;
}

/**
 * Create a `ProtectedSourceOwner` enforcing private handle ownership, live proxy-configured holds,
 * synchronous `assertCurrent()` fences, concurrent `busy` & in-flight `release()` guards,
 * parameter-name-only batched `askEach` reference screening, and either semantic System One screening
 * or Classic declared-literal screening.
 */
export function createProtectedSourceOwner(options: CreateProtectedSourceOwnerOptions): ProtectedSourceOwner {
  const authority = captureAuthority(options.authority);
  const { port } = options;
  const classicMode = !port;
  let closed = false;

  const ownedSources = new Map<ProtectedSource, OwnedSourceEntry>();
  const ownedReceipts = new Map<SourceScreeningReceipt, { readonly projected: readonly string[]; readonly revision: string; readonly source: ProtectedSource }>();
  const receiptsBySource = new Map<ProtectedSource, Set<SourceScreeningReceipt>>();
  const ownedRefs = new Map<ProtectedResearchReference, OwnedRefEntry>();
  const ownedRefReceipts = new Map<ResearchReferenceScreeningReceipt, { readonly projection: ResearchReferenceProjection; readonly revision: string; readonly ref: ProtectedResearchReference }>();
  const receiptsByRef = new Map<ProtectedResearchReference, Set<ResearchReferenceScreeningReceipt>>();
  // Bounded LRU map of unsettled texts (prevents unbounded heap growth).
  const unsettledTexts = new Map<string, true>();
  // Parameter-name-only LRU role cache: `undefined` value marks an in-flight reading (`busy`).
  const paramRoleCache = new Map<string, ParamRole | undefined>();
  const activeSourceScreens = new Set<ProtectedSource>();
  const activeRefScreens = new Set<ProtectedResearchReference>();

  const rememberUnsettled = (text: string): void => {
    unsettledTexts.delete(text);
    unsettledTexts.set(text, true);
    while (unsettledTexts.size > MAX_UNSETTLED_TEXT_CACHE) {
      const oldest = unsettledTexts.keys().next().value;
      if (oldest === undefined) break;
      unsettledTexts.delete(oldest);
    }
  };

  const rememberParamRole = (parameter: string, role: ParamRole | undefined): void => {
    paramRoleCache.delete(parameter);
    paramRoleCache.set(parameter, role);
    while (paramRoleCache.size > SOURCE_SCREENING_LIMITS.referenceRoles) {
      const oldest = [...paramRoleCache].find(([, value]) => value !== undefined);
      if (!oldest) break;
      paramRoleCache.delete(oldest[0]);
    }
  };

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
      const copied: string[] = [];
      for (const p of parts) {
        if (typeof p !== 'string') {
          throw new Error('Protected source parts must be strings');
        }
        copied.push(p);
      }
      const totalChars = copied.reduce((n, p) => n + p.length, 0);
      if (totalChars > SOURCE_SCREENING_LIMITS.characters) {
        throw new Error(`Protected source exceeds ${SOURCE_SCREENING_LIMITS.characters} character limit`);
      }
      const handle = Object.freeze({}) as ProtectedSource;
      ownedSources.set(handle, {
        parts: Object.freeze(copied),
        lifetime: new AbortController(),
        released: false,
      });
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
      if (!entry || entry.released) return { status: 'held', reason: 'stale' };
      if (activeSourceScreens.has(source)) {
        return { status: 'held', reason: 'busy' };
      }

      if (!classicMode && isProxyConfigured(options.env)) {
        return { status: 'held', reason: 'proxy-configured' };
      }

      const runScreen = async (): Promise<SourceScreeningResult> => {
        let startRevision: string;
        try {
          startRevision = authority.readRevision();
        } catch {
          return { status: 'held', reason: 'stale' };
        }
        const secrets = options.declaredSecrets?.() ?? [];
        const redactedParts = entry.parts.map((p) => redactLocalText(p, secrets));

        if (port) {
          if (redactedParts.some((p) => unsettledTexts.has(p))) {
            return { status: 'held', reason: 'unsettled' };
          }
          const linked = new AbortController();
          const onAuthAbort = (): void => linked.abort(authority.signal.reason);
          const onOpAbort = (): void => linked.abort(op?.signal?.reason);
          const onEntryAbort = (): void => linked.abort(entry.lifetime.signal.reason);
          if (authority.signal.aborted) linked.abort(authority.signal.reason);
          else authority.signal.addEventListener('abort', onAuthAbort, { once: true });
          if (op?.signal) {
            if (op.signal.aborted) linked.abort(op.signal.reason);
            else op.signal.addEventListener('abort', onOpAbort, { once: true });
          }
          if (entry.lifetime.signal.aborted) linked.abort(entry.lifetime.signal.reason);
          else entry.lifetime.signal.addEventListener('abort', onEntryAbort, { once: true });

          const beforeAttempt = (): void => {
            if (entry.released || !ownedSources.has(source)) invalid();
            if (isProxyConfigured(options.env)) throw new Error('Proxy configured');
            assertAlive();
            assertScreeningOperation(op);
            if (authority.readRevision() !== startRevision) invalid();
          };
          try {
            for (const part of redactedParts) {
              if (isProxyConfigured(options.env)) {
                return { status: 'held', reason: 'proxy-configured' };
              }
              const run = await exportPrivacyBattery.run(
                port,
                { excerpt: part },
                {
                  site: 'security.source-screening',
                  signal: linked.signal,
                  beforeAttempt,
                  ...(options.onRetry ? { onRetry: options.onRetry } : {}),
                },
              );
              const reading = run.readings.contains_private_data;
              if (reading.outcome === 'act' && reading.verdict === 'no') {
                continue;
              }
              if (reading.outcome === 'act' && reading.verdict === 'yes') {
                return { status: 'held', reason: 'protected-input' };
              }
              rememberUnsettled(part);
              return { status: 'held', reason: 'unsettled' };
            }
          } catch {
            if (entry.released || !ownedSources.has(source)) {
              return { status: 'held', reason: 'stale' };
            }
            if (isProxyConfigured(options.env)) {
              return { status: 'held', reason: 'proxy-configured' };
            }
            return { status: 'held', reason: linked.signal.aborted ? 'cancelled' : 'route-unavailable' };
          } finally {
            authority.signal.removeEventListener('abort', onAuthAbort);
            op?.signal?.removeEventListener('abort', onOpAbort);
            entry.lifetime.signal.removeEventListener('abort', onEntryAbort);
          }
        }

        // Re-verify handle ownership, live authority, and unchanged revision synchronously AFTER async work before minting receipt
        if (entry.released || !ownedSources.has(source)) {
          return { status: 'held', reason: 'stale' };
        }
        try {
          assertAlive();
          assertScreeningOperation(op);
          if (authority.readRevision() !== startRevision) {
            return { status: 'held', reason: 'stale' };
          }
        } catch {
          return { status: 'held', reason: op?.signal?.aborted || authority.signal.aborted ? 'cancelled' : 'stale' };
        }

        const receipt = Object.freeze(
          classicMode ? { provenance: 'classic' as const } : {},
        ) as SourceScreeningReceipt;
        ownedReceipts.set(receipt, {
          projected: Object.freeze(redactedParts),
          revision: startRevision,
          source,
        });
        let set = receiptsBySource.get(source);
        if (!set) {
          set = new Set();
          receiptsBySource.set(source, set);
        }
        set.add(receipt);
        return { status: 'settled', receipt };
      };

      activeSourceScreens.add(source);
      const pending = runScreen();
      entry.pending = pending;
      try {
        return await pending;
      } finally {
        activeSourceScreens.delete(source);
        if (entry.pending === pending) entry.pending = undefined;
      }
    },

    project(receipt: SourceScreeningReceipt): readonly string[] {
      assertAlive();
      const entry = ownedReceipts.get(receipt);
      if (!entry || entry.revision !== authority.readRevision() || !ownedSources.has(entry.source)) {
        invalid();
        throw new Error('Stale source screening receipt');
      }
      return entry.projected;
    },

    captureResearchReference(reference: string): ProtectedResearchReference {
      assertAlive();
      if (typeof reference !== 'string') {
        throw new Error('Protected research reference must be a string');
      }
      if (ownedRefs.size >= SOURCE_SCREENING_LIMITS.sources) {
        throw new Error(`Protected reference limit (${SOURCE_SCREENING_LIMITS.sources}) exceeded`);
      }
      const handle = Object.freeze({}) as ProtectedResearchReference;
      ownedRefs.set(handle, {
        url: reference,
        lifetime: new AbortController(),
        released: false,
      });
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
      if (!entry || entry.released) return { status: 'held', reason: 'stale' };
      if (activeRefScreens.has(reference)) {
        return { status: 'held', reason: 'busy' };
      }
      if (!entry.url || RAW_REF_UNSAFE_CHARS_RE.test(entry.url)) {
        return { status: 'held', reason: 'malformed' };
      }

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

      if (!classicMode && isProxyConfigured(options.env)) {
        return { status: 'held', reason: 'proxy-configured' };
      }

      let startRevision: string;
      try {
        startRevision = authority.readRevision();
      } catch {
        return { status: 'held', reason: 'stale' };
      }

      const paramNames = [...parsed.searchParams.keys()];
      if (paramNames.length > SOURCE_SCREENING_LIMITS.referenceParameters) {
        return { status: 'held', reason: 'malformed' };
      }

      const rawQuery = parsed.search.startsWith('?') ? parsed.search.slice(1) : parsed.search;
      interface ExtractedRefParamPair {
        readonly rawKey: string;
        readonly decodedKey: string;
        readonly rawValue: string;
        readonly decodedValue: string;
      }
      const rawPairs: ExtractedRefParamPair[] = [];
      const matrixPairs: ExtractedRefParamPair[] = [];
      const tryDecodeComponent = (input: string): string => {
        try {
          return decodeURIComponent(input);
        } catch {
          return input;
        }
      };
      if (rawQuery.length > 0) {
        // Split on both `&` and `;` (W3C / HTML4 / CGI semicolon-delimited query parameters).
        const segments = rawQuery.split(/[&;]/);
        if (segments.length > SOURCE_SCREENING_LIMITS.referenceParameters) {
          return { status: 'held', reason: 'malformed' };
        }
        for (const seg of segments) {
          if (seg.length === 0) continue;
          const eqIdx = seg.indexOf('=');
          if (eqIdx >= 0) {
            const rawKey = seg.slice(0, eqIdx);
            const rawValue = seg.slice(eqIdx + 1);
            rawPairs.push({
              rawKey,
              decodedKey: tryDecodeComponent(rawKey),
              rawValue,
              decodedValue: tryDecodeComponent(rawValue),
            });
          } else {
            const decodedSeg = tryDecodeComponent(seg);
            const decEq = decodedSeg.indexOf('=');
            rawPairs.push({
              rawKey: seg,
              decodedKey: decEq >= 0 ? decodedSeg.slice(0, decEq) : decodedSeg,
              rawValue: '',
              decodedValue: decEq >= 0 ? decodedSeg.slice(decEq + 1) : '',
            });
          }
        }
      }

      const declaredSecrets = (options.declaredSecrets?.() ?? []).filter((s) => s.length >= 4);
      const containsSecretOrCredential = (text: string): boolean =>
        text.length > 0 && (
          declaredSecrets.some((sec) => text.includes(sec))
          || redactLocalText(text, declaredSecrets) !== text
        );

      // Fail closed if the URL hostname or path (raw OR percent-decoded) embeds a declared secret or verified credential literal
      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(parsed.pathname);
      } catch {
        return { status: 'held', reason: 'malformed' };
      }
      // Extract RFC 3986 path matrix parameters (`;jsessionid=SECRET123`, `;sid=...`) from both raw and decoded path segments.
      const seenMatrixSegs = new Set<string>();
      for (const pathVariant of [parsed.pathname, decodedPathname]) {
        for (const pathSeg of pathVariant.split('/')) {
          const semiIdx = pathSeg.indexOf(';');
          if (semiIdx < 0) continue;
          for (const part of pathSeg.slice(semiIdx + 1).split(';')) {
            if (!part || seenMatrixSegs.has(part)) continue;
            seenMatrixSegs.add(part);
            const eqIdx = part.indexOf('=');
            if (eqIdx >= 0) {
              const rawKey = part.slice(0, eqIdx);
              const rawValue = part.slice(eqIdx + 1);
              matrixPairs.push({
                rawKey,
                decodedKey: tryDecodeComponent(rawKey),
                rawValue,
                decodedValue: tryDecodeComponent(rawValue),
              });
            } else {
              const decodedPart = tryDecodeComponent(part);
              const decEq = decodedPart.indexOf('=');
              matrixPairs.push({
                rawKey: part,
                decodedKey: decEq >= 0 ? decodedPart.slice(0, decEq) : decodedPart,
                rawValue: '',
                decodedValue: decEq >= 0 ? decodedPart.slice(decEq + 1) : '',
              });
            }
          }
        }
      }
      if (rawPairs.length + matrixPairs.length > SOURCE_SCREENING_LIMITS.referenceParameters) {
        return { status: 'held', reason: 'malformed' };
      }
      if (
        declaredSecrets.some((sec) =>
          parsed.hostname.includes(sec)
          || parsed.hostname.includes(sec.toLowerCase())
          || parsed.pathname.includes(sec)
          || decodedPathname.includes(sec),
        )
        || redactLocalText(parsed.hostname, declaredSecrets) !== parsed.hostname
        || redactLocalText(parsed.pathname, declaredSecrets) !== parsed.pathname
        || redactLocalText(decodedPathname, declaredSecrets) !== decodedPathname
      ) {
        return { status: 'held', reason: 'protected-input' };
      }

      const uniqueNameSet = new Set<string>(paramNames);
      for (const pair of [...rawPairs, ...matrixPairs]) {
        const plusDecodedKey = tryDecodeComponent(pair.rawKey.replace(/\+/g, ' '));
        if (pair.decodedKey.length > 0) uniqueNameSet.add(pair.decodedKey);
        if (plusDecodedKey.length > 0) uniqueNameSet.add(plusDecodedKey);
      }
      const uniqueNames = [...uniqueNameSet];
      if (uniqueNames.length > SOURCE_SCREENING_LIMITS.referenceParameters) {
        return { status: 'held', reason: 'malformed' };
      }
      // Screen EVERY parameter name locally (query + semicolon-delimited + RFC 3986 path matrix params,
      // both URLSearchParams-decoded AND raw/percent-decoded preserving `+` literals) BEFORE any parameter
      // name can ever leave the host!
      for (const paramName of uniqueNames) {
        if (containsSecretOrCredential(paramName)) {
          return { status: 'held', reason: 'protected-input' };
        }
      }
      for (const pair of [...rawPairs, ...matrixPairs]) {
        if (containsSecretOrCredential(pair.rawKey) || containsSecretOrCredential(pair.decodedKey)) {
          return { status: 'held', reason: 'protected-input' };
        }
      }

      const runRefScreen = async (): Promise<ResearchReferenceScreeningResult> => {
        // Screen `#hash` fragments in BOTH classic and semantic modes so query-less URLs carrying
        // declared secrets, redacted credential literals, or sensitive auth-token fragments are always omitted.
        let hasSensitiveHash = false;
        if (parsed.hash) {
          const rawHash = parsed.hash.slice(1);
          let decodedHash = rawHash;
          try {
            decodedHash = decodeURIComponent(rawHash);
          } catch {
            // keep rawHash for inspection
          }
          if (
            declaredSecrets.some((sec) => rawHash.includes(sec) || decodedHash.includes(sec))
            || redactLocalText(rawHash, declaredSecrets) !== rawHash
            || redactLocalText(decodedHash, declaredSecrets) !== decodedHash
            || /(?:^|[&?;])(?:token|access_token|id_token|code|secret|key|auth|pat|sid|hmac|sig|signature|session|sessionid|sessid|jsessionid|phpsessid)=/i.test(rawHash)
            || /(?:^|[&?;])(?:token|access_token|id_token|code|secret|key|auth|pat|sid|hmac|sig|signature|session|sessionid|sessid|jsessionid|phpsessid)=/i.test(decodedHash)
          ) {
            hasSensitiveHash = true;
          }
        }

        // Classic mode (no System One port): NEVER guess which arbitrary query or path-matrix parameters are secrets —
        // omit ALL query-bearing / matrix-param-bearing URLs AND any URL carrying a secret/auth-token `#hash` (`{ status: 'omitted' }`).
        let projection: ResearchReferenceProjection;
        if (classicMode) {
          if (paramNames.length > 0 || rawPairs.length > 0 || matrixPairs.length > 0 || hasSensitiveHash) {
            projection = { status: 'omitted' };
          } else {
            const cleanUrl = new URL(parsed.origin + parsed.pathname);
            projection = { status: 'preserved', url: cleanUrl.toString() };
          }
        } else {
          // Semantic mode: screen unique parameter names ONLY (NEVER sending host, path, URL, or values off-host)
          // in a single batched `askEach` request, matching `main@0793f5bee:source-screening/reference.ts`.
          const roles = new Map<string, ParamRole>();
          const toScreen: string[] = [];
          for (const paramName of uniqueNames) {
            if (SENSITIVE_QUERY_PARAM_RE.test(paramName)) {
              roles.set(paramName, 'sensitive');
              continue;
            }
            if (paramRoleCache.has(paramName)) {
              const cachedRole = paramRoleCache.get(paramName);
              if (cachedRole === undefined) {
                return { status: 'held', reason: 'busy' };
              }
              rememberParamRole(paramName, cachedRole);
              roles.set(paramName, cachedRole);
              continue;
            }
            toScreen.push(paramName);
          }

          if (toScreen.length > 0) {
            if (isProxyConfigured(options.env)) {
              return { status: 'held', reason: 'proxy-configured' };
            }
            const linked = new AbortController();
            const onAuthAbort = (): void => linked.abort(authority.signal.reason);
            const onOpAbort = (): void => linked.abort(op?.signal?.reason);
            const onEntryAbort = (): void => linked.abort(entry.lifetime.signal.reason);
            if (authority.signal.aborted) linked.abort(authority.signal.reason);
            else authority.signal.addEventListener('abort', onAuthAbort, { once: true });
            if (op?.signal) {
              if (op.signal.aborted) linked.abort(op.signal.reason);
              else op.signal.addEventListener('abort', onOpAbort, { once: true });
            }
            if (entry.lifetime.signal.aborted) linked.abort(entry.lifetime.signal.reason);
            else entry.lifetime.signal.addEventListener('abort', onEntryAbort, { once: true });

            const beforeAttempt = (): void => {
              if (entry.released || !ownedRefs.has(reference)) invalid();
              if (isProxyConfigured(options.env)) throw new Error('Proxy configured');
              assertAlive();
              assertScreeningOperation(op);
              if (authority.readRevision() !== startRevision) invalid();
            };
            for (const p of toScreen) rememberParamRole(p, undefined);
            try {
              if (isProxyConfigured(options.env)) {
                return { status: 'held', reason: 'proxy-configured' };
              }
              const { readings } = await askEach(
                port!,
                researchReferenceParameterRoleBattery,
                ['sensitive_param'] as const,
                {},
                toScreen.map((parameter) => ({ parameter })),
                {
                  site: 'security.source-screening.reference-param',
                  signal: linked.signal,
                  beforeAttempt,
                  ...(options.onRetry ? { onRetry: options.onRetry } : {}),
                },
              );
              toScreen.forEach((paramName, idx) => {
                const reading = readings[idx]!.sensitive_param;
                const role: ParamRole = reading.outcome !== 'act'
                  ? 'unsettled'
                  : reading.verdict === 'no'
                    ? 'ordinary'
                    : reading.verdict === 'yes'
                      ? 'sensitive'
                      : 'unsettled';
                rememberParamRole(paramName, role);
                roles.set(paramName, role);
              });
            } catch {
              if (entry.released || !ownedRefs.has(reference)) {
                return { status: 'held', reason: 'stale' };
              }
              if (isProxyConfigured(options.env)) {
                return { status: 'held', reason: 'proxy-configured' };
              }
              return { status: 'held', reason: linked.signal.aborted ? 'cancelled' : 'route-unavailable' };
            } finally {
              for (const p of toScreen) {
                if (paramRoleCache.has(p) && paramRoleCache.get(p) === undefined) {
                  paramRoleCache.delete(p);
                }
              }
              authority.signal.removeEventListener('abort', onAuthAbort);
              op?.signal?.removeEventListener('abort', onOpAbort);
              entry.lifetime.signal.removeEventListener('abort', onEntryAbort);
            }
          }

          // Re-verify handle ownership, live authority, and unchanged revision synchronously AFTER async screening before minting receipt
          if (entry.released || !ownedRefs.has(reference)) {
            return { status: 'held', reason: 'stale' };
          }
          try {
            assertAlive();
            assertScreeningOperation(op);
            if (authority.readRevision() !== startRevision) {
              return { status: 'held', reason: 'stale' };
            }
          } catch {
            return { status: 'held', reason: op?.signal?.aborted || authority.signal.aborted ? 'cancelled' : 'stale' };
          }

          // Check roles: any confirmed sensitive parameter OR secret-bearing query/fragment value withholds the reference (`omitted`);
          // any unsettled parameter MUST hold fail-closed (`{ status: 'held', reason: 'unsettled' }`) instead of stripping!
          let hasSensitiveOrSecret = false;
          let hasUnsettled = false;
          for (const paramName of uniqueNames) {
            const role = roles.get(paramName);
            if (role === 'sensitive') {
              hasSensitiveOrSecret = true;
            } else if (role !== 'ordinary') {
              hasUnsettled = true;
            }
          }
          if (!hasSensitiveOrSecret && hasUnsettled) {
            return { status: 'held', reason: 'unsettled' };
          }
          if (!hasSensitiveOrSecret) {
            // Check BOTH URLSearchParams-decoded values (`+` -> space) AND raw/percent-decoded
            // query parts (`+` preserved) as well as the raw query string itself, because
            // `preservedUrl` retains the raw `parsed.search`.
            if (containsSecretOrCredential(rawQuery) || containsSecretOrCredential(tryDecodeComponent(rawQuery))) {
              hasSensitiveOrSecret = true;
            }
          }
          if (!hasSensitiveOrSecret) {
            for (const pair of [...rawPairs, ...matrixPairs]) {
              if (
                containsSecretOrCredential(pair.rawKey)
                || containsSecretOrCredential(pair.decodedKey)
                || containsSecretOrCredential(pair.rawValue)
                || containsSecretOrCredential(pair.decodedValue)
              ) {
                hasSensitiveOrSecret = true;
                break;
              }
            }
          }
          if (!hasSensitiveOrSecret) {
            for (const [, v] of parsed.searchParams.entries()) {
              if (containsSecretOrCredential(v)) {
                hasSensitiveOrSecret = true;
                break;
              }
            }
          }
          if (hasSensitiveOrSecret || hasSensitiveHash) {
            projection = { status: 'omitted' };
          } else {
            // Preserve the exact validated URL (without mutating/stripping query parameters)
            const preservedUrl = new URL(parsed.origin + parsed.pathname + parsed.search);
            projection = { status: 'preserved', url: preservedUrl.toString() };
          }
        }

        if (entry.released || !ownedRefs.has(reference)) {
          return { status: 'held', reason: 'stale' };
        }
        try {
          assertAlive();
          assertScreeningOperation(op);
          if (authority.readRevision() !== startRevision) {
            return { status: 'held', reason: 'stale' };
          }
        } catch {
          return { status: 'held', reason: op?.signal?.aborted || authority.signal.aborted ? 'cancelled' : 'stale' };
        }

        const receipt = Object.freeze(
          classicMode ? { provenance: 'classic' as const } : {},
        ) as ResearchReferenceScreeningReceipt;
        ownedRefReceipts.set(receipt, { projection, revision: startRevision, ref: reference });
        let set = receiptsByRef.get(reference);
        if (!set) {
          set = new Set();
          receiptsByRef.set(reference, set);
        }
        set.add(receipt);
        return { status: 'settled', receipt };
      };

      activeRefScreens.add(reference);
      const pending = runRefScreen();
      entry.pending = pending;
      try {
        return await pending;
      } finally {
        activeRefScreens.delete(reference);
        if (entry.pending === pending) entry.pending = undefined;
      }
    },

    projectResearchReference(receipt: ResearchReferenceScreeningReceipt): ResearchReferenceProjection {
      assertAlive();
      const entry = ownedRefReceipts.get(receipt);
      if (!entry || entry.revision !== authority.readRevision() || !ownedRefs.has(entry.ref)) {
        invalid();
        throw new Error('Stale research reference screening receipt');
      }
      return entry.projection;
    },

    assertAuthorizationCurrent(receipt: SourceScreeningReceipt): void {
      assertAlive();
      const entry = ownedReceipts.get(receipt);
      if (!entry || entry.revision !== authority.readRevision() || !ownedSources.has(entry.source)) invalid();
    },

    async release(handle: ProtectedSource | ProtectedResearchReference): Promise<void> {
      const src = handle as ProtectedSource;
      const srcEntry = ownedSources.get(src);
      if (srcEntry) {
        srcEntry.released = true;
        srcEntry.lifetime.abort(new Error('Protected source released'));
        ownedSources.delete(src);
        const srcReceipts = receiptsBySource.get(src);
        if (srcReceipts) {
          for (const r of srcReceipts) ownedReceipts.delete(r);
          receiptsBySource.delete(src);
        }
        if (srcEntry.pending) {
          await srcEntry.pending.catch(() => undefined);
          const lateReceipts = receiptsBySource.get(src);
          if (lateReceipts) {
            for (const r of lateReceipts) ownedReceipts.delete(r);
            receiptsBySource.delete(src);
          }
        }
      }
      const ref = handle as ProtectedResearchReference;
      const refEntry = ownedRefs.get(ref);
      if (refEntry) {
        refEntry.released = true;
        refEntry.lifetime.abort(new Error('Protected research reference released'));
        ownedRefs.delete(ref);
        const refReceipts = receiptsByRef.get(ref);
        if (refReceipts) {
          for (const r of refReceipts) ownedRefReceipts.delete(r);
          receiptsByRef.delete(ref);
        }
        if (refEntry.pending) {
          await refEntry.pending.catch(() => undefined);
          const lateReceipts = receiptsByRef.get(ref);
          if (lateReceipts) {
            for (const r of lateReceipts) ownedRefReceipts.delete(r);
            receiptsByRef.delete(ref);
          }
        }
      }
    },

    async close(): Promise<void> {
      closed = true;
      for (const entry of ownedSources.values()) {
        entry.released = true;
        entry.lifetime.abort(new Error('Protected source owner closed'));
      }
      for (const entry of ownedRefs.values()) {
        entry.released = true;
        entry.lifetime.abort(new Error('Protected source owner closed'));
      }
      const inflight = [
        ...[...ownedSources.values()].map((e) => e.pending).filter(Boolean),
        ...[...ownedRefs.values()].map((e) => e.pending).filter(Boolean),
      ];
      await Promise.allSettled(inflight);
      ownedSources.clear();
      ownedReceipts.clear();
      receiptsBySource.clear();
      ownedRefs.clear();
      ownedRefReceipts.clear();
      receiptsByRef.clear();
      unsettledTexts.clear();
      paramRoleCache.clear();
      activeSourceScreens.clear();
      activeRefScreens.clear();
    },
  };
}

export function createClassicProtectedSourceOwner(
  options: Omit<CreateProtectedSourceOwnerOptions, 'port'>,
): ProtectedSourceOwner {
  return createProtectedSourceOwner({ ...options, port: undefined });
}
