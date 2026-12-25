/** Asks one of the user's other machines something, and waits for its answer. */
import { randomUUID } from 'node:crypto';
import { unrefTimer } from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';

export const ANSWER_MS = 10_000;

export interface MeshEnvelope {
  readonly senderId: string;
  readonly kind: string;
  readonly payload: unknown;
}

export class MeshAsker {
  private readonly asked = new Map<string, { readonly nodeId: string; readonly settle: (answer: unknown) => void }>();

  constructor(private readonly svc: ClusterService, private readonly askKind: string, private readonly answerKind: string) {}

  /** What the machine answers; undefined when it says nothing in time. */
  ask(nodeId: string, about: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.resolve(undefined);
    const askId = randomUUID();
    return new Promise((resolve) => {
      const settle = (answer: unknown): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        this.asked.delete(askId);
        resolve(answer);
      };
      const giveUp = (): void => settle(undefined);
      const timer = setTimeout(giveUp, ANSWER_MS);
      unrefTimer(timer);
      signal?.addEventListener('abort', giveUp, { once: true });
      this.asked.set(askId, { nodeId, settle });
      try {
        this.svc.group.sendEnvelope(this.askKind, { ...about, askId }, nodeId);
      } catch {
        giveUp();
      }
    });
  }

  answer(nodeId: string, askId: string, answer: Readonly<Record<string, unknown>>): void {
    try {
      this.svc.group.sendEnvelope(this.answerKind, { ...answer, askId }, nodeId);
    } catch {
      // It can't be reached any more, and goes on without an answer.
    }
  }

  receive(env: MeshEnvelope): void {
    if (env.kind !== this.answerKind || !env.payload || typeof env.payload !== 'object') return;
    const { askId } = env.payload as { readonly askId?: unknown };
    const asked = typeof askId === 'string' ? this.asked.get(askId) : undefined;
    if (asked?.nodeId === env.senderId) asked.settle(env.payload);
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    for (const asked of [...this.asked.values()]) if (asked.nodeId === nodeId) asked.settle(undefined);
  }

  dispose(): void {
    for (const asked of [...this.asked.values()]) asked.settle(undefined);
  }
}
