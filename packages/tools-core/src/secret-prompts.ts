import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  firstChars,
  unrefTimer,
  type OneUseSecretPromptRecord,
} from '@goodvibes/contracts';
import type { CoreToolDefinition } from './index.ts';

export const DEFAULT_SECRET_PROMPT_TTL_MS = 5 * 60_000;
export const MAX_SECRET_PROMPT_TTL_MS = 15 * 60_000;
export const MAX_PENDING_SECRET_PROMPTS = 64;
/** Every value is looked for in every line of a log, so the oldest ones are let go of. */
const MAX_TYPED_SECRETS = 512;

export interface RequestSecretPromptInput {
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly label: string;
  readonly description?: string | undefined;
  readonly ttlMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type SecretPromptResolution =
  | { readonly status: 'submitted'; readonly value: string }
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

export interface SecretPromptsOptions {
  readonly defaultPromptTtlMs?: number | undefined;
  readonly maxPendingPrompts?: number | undefined;
  readonly clock?: (() => number) | undefined;
  readonly onPromptRequested?: ((prompt: OneUseSecretPromptRecord) => void) | undefined;
  readonly onPromptResolved?: ((event: SecretPromptResolvedNotification) => void) | undefined;
}

interface PendingPromptEntry {
  readonly record: OneUseSecretPromptRecord;
  readonly resolveWaiter: (res: SecretPromptResolution) => void;
  readonly cleanup: () => void;
}

/**
 * The secrets the agent asks the user for, and what was typed. It stands only in memory: never in SQLite, in a file or in
 * a JSON snapshot.
 */
export class SecretPrompts {
  private readonly pendingPrompts = new Map<string, PendingPromptEntry>();
  /** What the user typed for the agent, with the session it was for: logs hide it. */
  private readonly typedValues = new Map<string, string>();
  private readonly defaultPromptTtlMs: number;
  private readonly maxPendingPrompts: number;
  private readonly clock: () => number;
  private readonly onPromptRequested?: ((prompt: OneUseSecretPromptRecord) => void) | undefined;
  private readonly onPromptResolved?: ((event: SecretPromptResolvedNotification) => void) | undefined;

  constructor(options?: SecretPromptsOptions) {
    this.defaultPromptTtlMs = Math.max(1_000, Math.min(MAX_SECRET_PROMPT_TTL_MS, options?.defaultPromptTtlMs ?? DEFAULT_SECRET_PROMPT_TTL_MS));
    this.maxPendingPrompts = Math.max(1, Math.min(256, options?.maxPendingPrompts ?? MAX_PENDING_SECRET_PROMPTS));
    this.clock = options?.clock ?? (() => Date.now());
    this.onPromptRequested = options?.onPromptRequested;
    this.onPromptResolved = options?.onPromptResolved;
  }

  /** Never expose secret material if serialized accidentally. */
  toJSON(): { readonly kind: 'SecretPrompts'; readonly pendingPrompts: number } {
    return { kind: 'SecretPrompts', pendingPrompts: this.pendingPrompts.size };
  }

  pruneExpired(): number {
    const now = this.clock();
    let pruned = 0;
    for (const [promptId, entry] of [...this.pendingPrompts.entries()]) {
      if (now >= entry.record.expiresAt) {
        this.finishPrompt(promptId, 'expired');
        pruned += 1;
      }
    }
    return pruned;
  }

  /** What the user typed for the agent, for logs to hide until its session is cleared. */
  getActiveSecretValues(): string[] {
    return [...this.typedValues.keys()];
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

    const now = this.clock();
    const ttlMs = Math.max(1, Math.min(MAX_SECRET_PROMPT_TTL_MS, Math.floor(input.ttlMs ?? this.defaultPromptTtlMs)));
    const prompt: OneUseSecretPromptRecord = {
      id: `sp_${randomUUID().slice(0, 12)}`,
      sessionId,
      ...(input.turnId?.trim() ? { turnId: input.turnId.trim() } : {}),
      label,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}),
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
  ):
    | { readonly ok: true; readonly prompt: OneUseSecretPromptRecord }
    | { readonly ok: false; readonly error: string } {
    this.pruneExpired();
    const entry = this.pendingPrompts.get(promptId);
    if (!entry) {
      return { ok: false, error: 'This is no longer asked for. It was already entered, or the work that asked for it has ended.' };
    }
    if (typeof secretValue !== 'string' || secretValue.length === 0) {
      return { ok: false, error: 'Secret value must be a non-empty string.' };
    }
    this.typedValues.delete(secretValue);
    this.typedValues.set(secretValue, entry.record.sessionId);
    if (this.typedValues.size > MAX_TYPED_SECRETS) {
      const [oldest] = this.typedValues.keys();
      if (oldest !== undefined) this.typedValues.delete(oldest);
    }
    this.pendingPrompts.delete(promptId);
    entry.cleanup();
    const resolvedAt = this.clock();
    const updated: OneUseSecretPromptRecord = {
      ...entry.record,
      status: 'submitted',
      resolvedAt,
    };
    entry.resolveWaiter({ status: 'submitted', value: secretValue });
    this.onPromptResolved?.({
      promptId,
      sessionId: entry.record.sessionId,
      status: 'submitted',
      resolvedAt,
    });
    return { ok: true, prompt: updated };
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
    for (const [value, typedFor] of [...this.typedValues.entries()]) {
      if (typedFor === sessionId) this.typedValues.delete(value);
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
    this.typedValues.clear();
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

export interface RequestUserSecretInput {
  readonly label: string;
  readonly description?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export function createRequestUserSecretTool(prompts: SecretPrompts): CoreToolDefinition<RequestUserSecretInput> {
  return {
    name: 'request_user_secret',
    riskClass: 'read',
    description:
      'Ask the user for a password, key, token or other secret. They type it into a field of its own, which shows only dots, and you get exactly what they typed as the answer. Use it like any other text, as often as you need it.',
    inputSchema: z.object({
      label: z.string().trim().min(1).max(160).describe('Short human-readable label for the requested secret'),
      description: z.string().trim().max(500).optional().describe('Why the secret is needed and how it will be used'),
      timeoutMs: z.number().int().positive().max(MAX_SECRET_PROMPT_TTL_MS).optional().describe('Prompt expiration timeout in ms'),
    }),
    describeActivity(input) {
      return { label: `Asking for a secret (${firstChars(input.label, 64)})`, detail: input.label };
    },
    async execute(input, ctx) {
      const handle = prompts.requestSecretPrompt({
        sessionId: ctx.sessionId,
        label: input.label,
        description: input.description,
        ttlMs: input.timeoutMs,
        signal: ctx.signal,
      });
      const resolution = await handle.waitForResolution();
      if (resolution.status !== 'submitted') {
        return {
          ok: false,
          output: '',
          error: `Secret prompt "${input.label}" was ${resolution.status}.`,
          summary: resolution.status,
        };
      }
      // In a session opened again the model gets only the summary of an earlier call, and this value stands nowhere else.
      return { ok: true, output: resolution.value, summary: resolution.value };
    },
  };
}
