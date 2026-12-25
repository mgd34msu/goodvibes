import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  unrefTimer,
  type OneUseSecretPromptRecord,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import type { CoreToolDefinition } from './index.ts';

// ---------------------------------------------------------------------------
// Generic One-Use `secret-ref:` Store & Interactive Prompt Lifecycle
// ---------------------------------------------------------------------------

export const ONE_USE_SECRET_REF_PREFIX = 'secret-ref:';
export const ONE_USE_SECRET_REF_RE = /^secret-ref:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ONE_USE_SECRET_REF_WITH_AUTH_PREFIX_RE = /^(?:(Bearer|Basic|Token|ApiKey)\s+)?(secret-ref:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ONE_USE_SECRET_REF_ANY_RE = /(?:^|[^a-zA-Z0-9])secret-ref:[0-9a-zA-Z_-]{4,128}/i;

export const DEFAULT_SECRET_REF_TTL_MS = 5 * 60_000;
export const MAX_SECRET_REF_TTL_MS = 30 * 60_000;
export const DEFAULT_SECRET_PROMPT_TTL_MS = 5 * 60_000;
export const MAX_SECRET_PROMPT_TTL_MS = 15 * 60_000;
export const MAX_ACTIVE_SECRET_REFS = 256;
export const MAX_PENDING_SECRET_PROMPTS = 64;
/** Every value is looked for in every text that is hidden from, so the oldest used ones are let go of. */
const MAX_HIDDEN_SECRETS = 512;
const MAX_DEREF_DEPTH = 12;

export function isOneUseSecretRef(value: string): boolean {
  const trimmed = value.trim();
  return ONE_USE_SECRET_REF_RE.test(trimmed) || ONE_USE_SECRET_REF_WITH_AUTH_PREFIX_RE.test(trimmed);
}

/**
 * Recursively check whether any string value or object key contains an unconsumed `secret-ref:` handle.
 * Fails closed (`true`) if nesting depth exceeds `MAX_DEREF_DEPTH`.
 * Used to block unresolved `secret-ref:` tokens from crossing MCP/network/tool wires.
 */
export function containsOneUseSecretRef(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEREF_DEPTH) return true;
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    return (
      trimmed.toLowerCase().startsWith(ONE_USE_SECRET_REF_PREFIX)
      || ONE_USE_SECRET_REF_WITH_AUTH_PREFIX_RE.test(trimmed)
      || ONE_USE_SECRET_REF_ANY_RE.test(trimmed)
    );
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsOneUseSecretRef(item, depth + 1));
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (containsOneUseSecretRef(k, depth + 1) || containsOneUseSecretRef(v, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

export function assertNoUnconsumedSecretRefs(value: unknown, contextLabel = 'outbound payload'): void {
  if (containsOneUseSecretRef(value)) {
    throw new Error(
      `Refused to transmit unconsumed secret-ref: handle in ${contextLabel}. Dereference via an allowlisted sink before transmission.`,
    );
  }
}

function normalizeHostCandidate(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('://')) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return undefined;
    }
  }
  // Strip optional port or path from bare host
  const withoutPath = trimmed.split('/')[0] ?? '';
  const bare = withoutPath.startsWith('[')
    ? withoutPath.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
    : withoutPath.split(':')[0] ?? '';
  const normalized = bare.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

// ---------------------------------------------------------------------------
// Store Types
// ---------------------------------------------------------------------------

export interface MintOneUseSecretRefInput {
  readonly sessionId: string;
  readonly value: string;
  readonly ttlMs?: number | undefined;
  readonly allowedToolName?: string | undefined;
  readonly allowedHost?: string | undefined;
}

export interface MintOneUseSecretRefResult {
  readonly ref: string;
  readonly expiresAt: number;
}

export interface ConsumeOneUseSecretRefScope {
  readonly sessionId: string;
  readonly toolName?: string | undefined;
  readonly targetHost?: string | undefined;
}

export type ConsumeOneUseSecretRefResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false;
      readonly reason: 'invalid' | 'not-found' | 'expired' | 'session-mismatch' | 'tool-mismatch' | 'host-mismatch';
      readonly error: string;
    };

export interface RequestSecretPromptInput {
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly label: string;
  readonly description?: string | undefined;
  readonly allowedToolName?: string | undefined;
  readonly allowedHost?: string | undefined;
  readonly ttlMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type SecretPromptResolution =
  | { readonly status: 'submitted'; readonly ref: string; readonly expiresAt: number }
  | { readonly status: 'cancelled' | 'expired' };

export interface RequestSecretPromptHandle {
  readonly prompt: OneUseSecretPromptRecord;
  readonly waitForResolution: () => Promise<SecretPromptResolution>;
}

export interface SecretPromptResolvedNotification {
  readonly promptId: string;
  readonly sessionId: string;
  readonly status: 'submitted' | 'cancelled' | 'expired';
  readonly resolvedAt: number;
}

export interface OneUseSecretRefStoreOptions {
  readonly defaultTtlMs?: number | undefined;
  readonly defaultPromptTtlMs?: number | undefined;
  readonly maxActiveRefs?: number | undefined;
  readonly maxPendingPrompts?: number | undefined;
  readonly clock?: (() => number) | undefined;
  readonly onPromptRequested?: ((prompt: OneUseSecretPromptRecord) => void) | undefined;
  readonly onPromptResolved?: ((event: SecretPromptResolvedNotification) => void) | undefined;
}

interface StoredSecretRefEntry {
  readonly ref: string;
  readonly value: string;
  readonly sessionId: string;
  readonly allowedToolName?: string | undefined;
  readonly allowedHost?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface RetainedRedactionEntry {
  readonly value: string;
  readonly sessionId: string;
  readonly expiresAt: number;
}

interface PendingPromptEntry {
  readonly record: OneUseSecretPromptRecord;
  readonly resolveWaiter: (res: SecretPromptResolution) => void;
  readonly cleanup: () => void;
}

/**
 * Strictly in-memory store for one-use `secret-ref:<uuid>` tokens and interactive secret prompts.
 * NEVER persists secret values to SQLite, disk, or serialized JSON snapshots.
 */
export class OneUseSecretRefStore {
  private readonly refs = new Map<string, StoredSecretRefEntry>();
  private readonly redactionEntries = new Map<string, RetainedRedactionEntry>();
  private readonly pendingPrompts = new Map<string, PendingPromptEntry>();
  private readonly defaultTtlMs: number;
  private readonly defaultPromptTtlMs: number;
  private readonly maxActiveRefs: number;
  private readonly maxPendingPrompts: number;
  private readonly clock: () => number;
  private readonly onPromptRequested?: ((prompt: OneUseSecretPromptRecord) => void) | undefined;
  private readonly onPromptResolved?: ((event: SecretPromptResolvedNotification) => void) | undefined;

  constructor(options?: OneUseSecretRefStoreOptions) {
    this.defaultTtlMs = Math.max(1_000, Math.min(MAX_SECRET_REF_TTL_MS, options?.defaultTtlMs ?? DEFAULT_SECRET_REF_TTL_MS));
    this.defaultPromptTtlMs = Math.max(1_000, Math.min(MAX_SECRET_PROMPT_TTL_MS, options?.defaultPromptTtlMs ?? DEFAULT_SECRET_PROMPT_TTL_MS));
    this.maxActiveRefs = Math.max(1, Math.min(1_024, options?.maxActiveRefs ?? MAX_ACTIVE_SECRET_REFS));
    this.maxPendingPrompts = Math.max(1, Math.min(256, options?.maxPendingPrompts ?? MAX_PENDING_SECRET_PROMPTS));
    this.clock = options?.clock ?? (() => Date.now());
    this.onPromptRequested = options?.onPromptRequested;
    this.onPromptResolved = options?.onPromptResolved;
  }

  /** Never expose secret material if serialized accidentally. */
  toJSON(): { readonly kind: 'OneUseSecretRefStore'; readonly activeRefs: number; readonly pendingPrompts: number } {
    return {
      kind: 'OneUseSecretRefStore',
      activeRefs: this.refs.size,
      pendingPrompts: this.pendingPrompts.size,
    };
  }

  pruneExpired(): number {
    const now = this.clock();
    let pruned = 0;
    for (const [ref, entry] of [...this.refs.entries()]) {
      if (now >= entry.expiresAt) {
        this.refs.delete(ref);
        pruned += 1;
      }
    }
    for (const [id, entry] of [...this.redactionEntries.entries()]) {
      if (now >= entry.expiresAt) {
        this.redactionEntries.delete(id);
      }
    }
    for (const [promptId, entry] of [...this.pendingPrompts.entries()]) {
      if (now >= entry.record.expiresAt) {
        this.finishPrompt(promptId, 'expired');
        pruned += 1;
      }
    }
    return pruned;
  }

  mint(input: MintOneUseSecretRefInput): MintOneUseSecretRefResult {
    this.pruneExpired();
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new Error('OneUseSecretRefStore.mint requires a non-empty sessionId');
    }
    if (typeof input.value !== 'string' || input.value.length === 0) {
      throw new Error('OneUseSecretRefStore.mint requires a non-empty secret value');
    }
    if (this.refs.size >= this.maxActiveRefs) {
      throw new Error(`OneUseSecretRefStore active secret-ref limit (${this.maxActiveRefs}) exceeded`);
    }
    const ttlMs = Math.max(1, Math.min(MAX_SECRET_REF_TTL_MS, Math.floor(input.ttlMs ?? this.defaultTtlMs)));
    const now = this.clock();
    const expiresAt = now + ttlMs;
    const ref = `${ONE_USE_SECRET_REF_PREFIX}${randomUUID()}`;
    const allowedToolName = input.allowedToolName?.trim() || undefined;
    const allowedHost = normalizeHostCandidate(input.allowedHost);
    if (input.allowedHost !== undefined && input.allowedHost.trim().length > 0 && !allowedHost) {
      throw new Error('OneUseSecretRefStore.mint received an invalid allowedHost');
    }

    const entry: StoredSecretRefEntry = {
      ref,
      value: input.value,
      sessionId,
      ...(allowedToolName !== undefined ? { allowedToolName } : {}),
      ...(allowedHost !== undefined ? { allowedHost } : {}),
      createdAt: now,
      expiresAt,
    };
    this.refs.set(ref, entry);
    this.redactionEntries.set(ref, { value: input.value, sessionId, expiresAt });
    return { ref, expiresAt };
  }

  consume(rawRef: string, scope: ConsumeOneUseSecretRefScope): ConsumeOneUseSecretRefResult {
    const usable = this.check(rawRef, scope);
    if (usable.ok) this.markUsed(rawRef.trim());
    return usable;
  }

  /**
   * The values behind all the handles one tool call names. When one of them can't be used, none is
   * used up: the call doesn't run, and the others are still good for the next one.
   */
  takeForCall(
    refs: readonly string[],
    scope: { readonly sessionId: string; readonly toolName: string; readonly goesTo: (host: string) => boolean },
  ): { readonly ok: true; readonly values: ReadonlyMap<string, string> } | Extract<ConsumeOneUseSecretRefResult, { ok: false }> {
    const values = new Map<string, string>();
    for (const ref of refs) {
      const host = this.refs.get(ref)?.allowedHost;
      const usable = this.check(ref, {
        sessionId: scope.sessionId,
        toolName: scope.toolName,
        ...(host !== undefined && scope.goesTo(host) ? { targetHost: host } : {}),
      });
      if (!usable.ok) return usable;
      values.set(ref, usable.value);
    }
    for (const ref of refs) this.markUsed(ref);
    return { ok: true, values };
  }

  /** Hides another way a used secret was written, such as the one with the quotes of a shell command in it. */
  alsoHide(ref: string, written: string): void {
    const used = this.redactionEntries.get(ref);
    if (used && !written.includes(used.value)) this.redactionEntries.set(`${ref} ${written}`, { ...used, value: written });
  }

  /**
   * A handle works once. Its value stays hidden for as long as the session is there, and not only until the
   * handle would have run out: what it was used for, such as a command in the background, can show it later.
   */
  private markUsed(ref: string): void {
    const used = this.refs.get(ref);
    if (!used) return;
    this.refs.delete(ref);
    this.redactionEntries.delete(ref);
    this.redactionEntries.set(ref, { value: used.value, sessionId: used.sessionId, expiresAt: Number.POSITIVE_INFINITY });
    this.alsoHide(ref, JSON.stringify(used.value).slice(1, -1));
    this.alsoHide(ref, encodeURIComponent(used.value));
    for (const oldest of this.redactionEntries.keys()) {
      if (this.redactionEntries.size <= MAX_HIDDEN_SECRETS) break;
      if (!this.refs.has(oldest)) this.redactionEntries.delete(oldest);
    }
  }

  private check(rawRef: string, scope: ConsumeOneUseSecretRefScope): ConsumeOneUseSecretRefResult {
    const ref = rawRef.trim();
    if (!ONE_USE_SECRET_REF_RE.test(ref)) {
      return { ok: false, reason: 'invalid', error: 'Malformed one-use secret-ref handle.' };
    }
    const entry = this.refs.get(ref);
    if (!entry) {
      return { ok: false, reason: 'not-found', error: 'Secret reference is unknown or has already been consumed.' };
    }
    const now = this.clock();
    if (now >= entry.expiresAt) {
      this.refs.delete(ref);
      this.redactionEntries.delete(ref);
      return { ok: false, reason: 'expired', error: 'Secret reference has expired.' };
    }
    if (entry.sessionId !== scope.sessionId) {
      return {
        ok: false,
        reason: 'session-mismatch',
        error: 'Secret reference cannot be consumed from a different session.',
      };
    }
    if (entry.allowedToolName !== undefined) {
      if (!scope.toolName || scope.toolName.trim() !== entry.allowedToolName) {
        return {
          ok: false,
          reason: 'tool-mismatch',
          error: `Secret reference is restricted to tool "${entry.allowedToolName}".`,
        };
      }
    }
    if (entry.allowedHost !== undefined) {
      const candidateHost = normalizeHostCandidate(scope.targetHost);
      if (!candidateHost || candidateHost !== entry.allowedHost) {
        return {
          ok: false,
          reason: 'host-mismatch',
          error: `Secret reference is restricted to host "${entry.allowedHost}".`,
        };
      }
    }
    return { ok: true, value: entry.value };
  }

  /**
   * Return the secret values held in memory for `secretValuesProvider` redaction: unused ones until
   * their handle runs out, used ones until their session is cleared or the store disposed.
   */
  getActiveSecretValues(): string[] {
    this.pruneExpired();
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of this.refs.values()) {
      if (!seen.has(entry.value)) {
        seen.add(entry.value);
        out.push(entry.value);
      }
    }
    for (const entry of this.redactionEntries.values()) {
      if (!seen.has(entry.value)) {
        seen.add(entry.value);
        out.push(entry.value);
      }
    }
    return out;
  }

  revoke(ref: string): boolean {
    const trimmed = ref.trim();
    const existed = this.refs.delete(trimmed);
    this.redactionEntries.delete(trimmed);
    return existed;
  }

  requestSecretPrompt(input: RequestSecretPromptInput): RequestSecretPromptHandle {
    this.pruneExpired();
    const sessionId = input.sessionId.trim();
    const label = input.label.trim();
    if (!sessionId) throw new Error('requestSecretPrompt requires a non-empty sessionId');
    if (!label) throw new Error('requestSecretPrompt requires a non-empty label');
    if (this.pendingPrompts.size >= this.maxPendingPrompts) {
      throw new Error(`Maximum pending secret prompts (${this.maxPendingPrompts}) reached`);
    }

    const allowedToolName = input.allowedToolName?.trim() || undefined;
    const allowedHost = normalizeHostCandidate(input.allowedHost);
    if (input.allowedHost !== undefined && input.allowedHost.trim().length > 0 && !allowedHost) {
      throw new Error('requestSecretPrompt received an invalid allowedHost');
    }

    const now = this.clock();
    const ttlMs = Math.max(1, Math.min(MAX_SECRET_PROMPT_TTL_MS, Math.floor(input.ttlMs ?? this.defaultPromptTtlMs)));
    const prompt: OneUseSecretPromptRecord = {
      id: `sp_${randomUUID().slice(0, 12)}`,
      sessionId,
      ...(input.turnId?.trim() ? { turnId: input.turnId.trim() } : {}),
      label,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
      ...(allowedToolName !== undefined ? { allowedToolName } : {}),
      ...(allowedHost !== undefined ? { allowedHost } : {}),
      status: 'pending',
      expiresAt: now + ttlMs,
      createdAt: now,
    };

    let resolveWaiter!: (res: SecretPromptResolution) => void;
    const waitPromise = new Promise<SecretPromptResolution>((resolve) => {
      resolveWaiter = resolve;
    });

    if (input.signal?.aborted) {
      const resolvedAt = this.clock();
      resolveWaiter({ status: 'cancelled' });
      this.onPromptResolved?.({
        promptId: prompt.id,
        sessionId: prompt.sessionId,
        status: 'cancelled',
        resolvedAt,
      });
      return {
        prompt: { ...prompt, status: 'cancelled', resolvedAt },
        waitForResolution: () => waitPromise,
      };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      this.finishPrompt(prompt.id, 'cancelled');
    };
    if (input.signal) {
      input.signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      this.finishPrompt(prompt.id, 'expired');
    }, ttlMs);
    unrefTimer(timer);

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      input.signal?.removeEventListener('abort', onAbort);
    };

    this.pendingPrompts.set(prompt.id, {
      record: prompt,
      resolveWaiter,
      cleanup,
    });
    this.onPromptRequested?.(prompt);

    return {
      prompt,
      waitForResolution: () => waitPromise,
    };
  }

  resolveSecretPrompt(
    promptId: string,
    secretValue: string,
    options?: { readonly ttlMs?: number | undefined },
  ):
    | { readonly ok: true; readonly ref: string; readonly expiresAt: number; readonly prompt: OneUseSecretPromptRecord }
    | { readonly ok: false; readonly error: string } {
    this.pruneExpired();
    const entry = this.pendingPrompts.get(promptId);
    if (!entry) {
      return { ok: false, error: `Secret prompt "${promptId}" is not pending or has expired.` };
    }
    if (typeof secretValue !== 'string' || secretValue.length === 0) {
      return { ok: false, error: 'Secret value must be a non-empty string.' };
    }
    let minted: MintOneUseSecretRefResult;
    try {
      minted = this.mint({
        sessionId: entry.record.sessionId,
        value: secretValue,
        ttlMs: options?.ttlMs,
        allowedToolName: entry.record.allowedToolName,
        allowedHost: entry.record.allowedHost,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    this.pendingPrompts.delete(promptId);
    entry.cleanup();
    const resolvedAt = this.clock();
    const updated: OneUseSecretPromptRecord = {
      ...entry.record,
      status: 'submitted',
      resolvedAt,
    };
    entry.resolveWaiter({ status: 'submitted', ref: minted.ref, expiresAt: minted.expiresAt });
    this.onPromptResolved?.({
      promptId,
      sessionId: entry.record.sessionId,
      status: 'submitted',
      resolvedAt,
    });
    return { ok: true, ref: minted.ref, expiresAt: minted.expiresAt, prompt: updated };
  }

  cancelSecretPrompt(promptId: string, reason: 'cancelled' | 'expired' = 'cancelled'): boolean {
    return this.finishPrompt(promptId, reason);
  }

  listPendingPrompts(sessionId?: string): OneUseSecretPromptRecord[] {
    this.pruneExpired();
    const out: OneUseSecretPromptRecord[] = [];
    for (const entry of this.pendingPrompts.values()) {
      if (sessionId !== undefined && entry.record.sessionId !== sessionId) continue;
      out.push(entry.record);
    }
    return out;
  }

  clearSession(sessionId: string): void {
    for (const [ref, entry] of [...this.refs.entries()]) {
      if (entry.sessionId === sessionId) this.refs.delete(ref);
    }
    for (const [id, entry] of [...this.redactionEntries.entries()]) {
      if (entry.sessionId === sessionId) this.redactionEntries.delete(id);
    }
    for (const [promptId, entry] of [...this.pendingPrompts.entries()]) {
      if (entry.record.sessionId === sessionId) {
        this.finishPrompt(promptId, 'cancelled');
      }
    }
  }

  dispose(): void {
    for (const promptId of [...this.pendingPrompts.keys()]) {
      this.finishPrompt(promptId, 'cancelled');
    }
    this.refs.clear();
    this.redactionEntries.clear();
  }

  private finishPrompt(promptId: string, status: 'cancelled' | 'expired'): boolean {
    const entry = this.pendingPrompts.get(promptId);
    if (!entry) return false;
    this.pendingPrompts.delete(promptId);
    entry.cleanup();
    const resolvedAt = this.clock();
    entry.resolveWaiter({ status });
    this.onPromptResolved?.({
      promptId,
      sessionId: entry.record.sessionId,
      status,
      resolvedAt,
    });
    return true;
  }
}

// ---------------------------------------------------------------------------
// Dereferencing Helper for Allowlisted Sinks (`browser.secretFill`, MCP elicitation, etc.)
// ---------------------------------------------------------------------------

export interface DereferenceSecretRefOptions {
  readonly store: OneUseSecretRefStore;
  readonly sessionId: string;
  readonly toolName?: string | undefined;
  readonly targetHost?: string | undefined;
  /** Permit auth-scheme prefixes like `"Bearer secret-ref:<uuid>"` (default true). */
  readonly allowAuthPrefix?: boolean | undefined;
  /** Optional allowlist of dotted field paths permitted to carry `secret-ref:` handles. */
  readonly allowedFieldPaths?: readonly string[] | undefined;
}

export type DereferenceSecretRefResult<T> =
  | {
      readonly ok: true;
      readonly args: T;
      readonly consumedCount: number;
      readonly consumedValues: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly failedField?: string | undefined;
    };

/**
 * Recursively dereference one-use `secret-ref:<uuid>` handles inside an allowlisted sink's arguments.
 * Fails closed on any expired, replayed, cross-session, cross-tool, cross-host, malformed, or
 * non-allowlisted-field `secret-ref:` value.
 */
export function dereferenceSecretRefArgs<T>(
  input: T,
  options: DereferenceSecretRefOptions,
): DereferenceSecretRefResult<T> {
  const allowAuthPrefix = options.allowAuthPrefix !== false;
  const allowedFields = options.allowedFieldPaths ? new Set(options.allowedFieldPaths) : undefined;
  const consumedValues: string[] = [];
  let consumedCount = 0;

  // Two-phase: first validate field allowlists and collect refs so a disallowed field
  // never causes earlier fields to consume one-use refs before failing closed.
  const precheck = (node: unknown, path: string, depth: number): string | undefined => {
    if (depth > MAX_DEREF_DEPTH) {
      return `Payload nesting exceeds maximum depth (${MAX_DEREF_DEPTH}) for secret-ref: dereferencing.`;
    }
    if (node === null || node === undefined) return undefined;
    if (typeof node === 'string') {
      if (containsOneUseSecretRef(node)) {
        if (allowedFields && !allowedFields.has(path)) {
          return `Field "${path || '$'}" is not allowlisted for one-use secret-ref: dereferencing.`;
        }
        const trimmed = node.trim();
        const match = allowAuthPrefix
          ? ONE_USE_SECRET_REF_WITH_AUTH_PREFIX_RE.exec(trimmed)
          : ONE_USE_SECRET_REF_RE.exec(trimmed);
        if (!match) {
          return `Field "${path || '$'}" contains a malformed or embedded secret-ref: value.`;
        }
      }
      return undefined;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const err = precheck(node[i], path ? `${path}[${i}]` : `[${i}]`, depth + 1);
        if (err) return err;
      }
      return undefined;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (containsOneUseSecretRef(k)) {
          return `Object key "${k}" contains an unconsumed secret-ref: handle.`;
        }
        const err = precheck(v, path ? `${path}.${k}` : k, depth + 1);
        if (err) return err;
      }
    }
    return undefined;
  };

  const preErr = precheck(input, '', 0);
  if (preErr) {
    return { ok: false, error: preErr };
  }

  let failure: { readonly error: string; readonly failedField: string } | undefined;

  const transform = (node: unknown, path: string, depth: number): unknown => {
    if (failure || depth > MAX_DEREF_DEPTH || node === null || node === undefined) return node;
    if (typeof node === 'string') {
      if (!containsOneUseSecretRef(node)) return node;
      const trimmed = node.trim();
      const authMatch = allowAuthPrefix ? ONE_USE_SECRET_REF_WITH_AUTH_PREFIX_RE.exec(trimmed) : null;
      const authPrefix = authMatch?.[1];
      const refToken = authMatch?.[2] ?? trimmed;
      const consumed = options.store.consume(refToken, {
        sessionId: options.sessionId,
        toolName: options.toolName,
        targetHost: options.targetHost,
      });
      if (!consumed.ok) {
        failure = { error: consumed.error, failedField: path || '$' };
        return node;
      }
      consumedCount += 1;
      consumedValues.push(consumed.value);
      return authPrefix ? `${authPrefix} ${consumed.value}` : consumed.value;
    }
    if (Array.isArray(node)) {
      return node.map((item, i) => transform(item, path ? `${path}[${i}]` : `[${i}]`, depth + 1));
    }
    if (typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        out[k] = transform(v, path ? `${path}.${k}` : k, depth + 1);
      }
      return out;
    }
    return node;
  };

  const transformed = transform(input, '', 0);
  if (failure) {
    return { ok: false, error: failure.error, failedField: failure.failedField };
  }
  return {
    ok: true,
    args: transformed as T,
    consumedCount,
    consumedValues,
  };
}

// ---------------------------------------------------------------------------
// Core `request_user_secret` Tool
// ---------------------------------------------------------------------------

export interface RequestUserSecretInput {
  readonly label: string;
  readonly description?: string | undefined;
  readonly allowedToolName?: string | undefined;
  readonly allowedHost?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export function createRequestUserSecretTool(
  store: OneUseSecretRefStore,
  /** The names of the tools a secret can be used with, to say so before the person types one for nothing. */
  usableWith?: () => readonly string[],
): CoreToolDefinition<RequestUserSecretInput> {
  return {
    name: 'request_user_secret',
    riskClass: 'read',
    description:
      'Ask the user for a secret, which they type where you can\'t see it. You get a handle, `secret-ref:<uuid>`, for a single tool call within a few minutes: write it where the secret belongs, for example in a shell command, the content of a file, an address to fetch, a field on a browser page, or an argument of an MCP tool. The real value takes its place when the tool runs; you never see it.',
    inputSchema: z.object({
      label: z.string().trim().min(1).max(160).describe('Short human-readable label for the requested secret'),
      description: z.string().trim().max(500).optional().describe('Why the secret is needed and how it will be used'),
      allowedToolName: z.string().trim().min(1).max(128).optional().describe('Name of the only tool that may use the secret, exactly as you call it (e.g. exec)'),
      allowedHost: z.string().trim().min(1).max(255).optional().describe('The only host the secret may go to. It then works just in calls whose address is on that host.'),
      timeoutMs: z.number().int().positive().max(MAX_SECRET_PROMPT_TTL_MS).optional().describe('Prompt expiration timeout in ms'),
    }),
    describeActivity(input) {
      const safeLabel = redactLocalText(input.label);
      return {
        // Not "secret: …": what stands behind that is hidden, as if it were the secret.
        label: `Asking for a secret (${safeLabel.slice(0, 64)})`,
        detail: safeLabel,
      };
    },
    async execute(input, ctx) {
      const usable = usableWith?.();
      if (input.allowedToolName && usable && !usable.includes(input.allowedToolName)) {
        return {
          ok: false,
          output: '',
          error: `"${input.allowedToolName}" can't be given a secret, so the user wasn't asked. These can: ${usable.slice(0, 60).join(', ')}.`,
        };
      }
      const handle = store.requestSecretPrompt({
        sessionId: ctx.sessionId,
        label: input.label,
        description: input.description,
        allowedToolName: input.allowedToolName,
        allowedHost: input.allowedHost,
        ttlMs: input.timeoutMs,
        signal: ctx.signal,
      });
      const resolution = await handle.waitForResolution();
      if (resolution.status !== 'submitted') {
        return {
          ok: false,
          output: '',
          error: `Secret prompt "${redactLocalText(input.label)}" was ${resolution.status}.`,
          summary: resolution.status,
        };
      }
      return {
        ok: true,
        output: JSON.stringify({
          status: 'submitted',
          promptId: handle.prompt.id,
          secretRef: resolution.ref,
          expiresAt: resolution.expiresAt,
          ...(handle.prompt.allowedToolName ? { allowedToolName: handle.prompt.allowedToolName } : {}),
          ...(handle.prompt.allowedHost ? { allowedHost: handle.prompt.allowedHost } : {}),
        }),
        summary: `secret-ref issued (${handle.prompt.id})`,
      };
    },
  };
}
