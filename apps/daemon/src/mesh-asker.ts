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

export function machineName(svc: ClusterService, nodeId: string): string {
  return svc.coordinator.listNodes().find((n) => n.id === nodeId)?.label
    ?? svc.group.listMembers().find((m) => m.nodeId === nodeId)?.label
    ?? nodeId;
}

interface Asked {
  readonly answer?: unknown;
  /** It is linked, but has not answered in time. */
  readonly isSilent?: boolean;
}

export class MeshAsker {
  private readonly asked = new Map<string, { readonly nodeId: string; readonly settle: (asked: Asked) => void }>();

  constructor(private readonly svc: ClusterService, private readonly askKind: string, private readonly answerKind: string) {}

  /** What the machine answers; undefined when it says nothing in time. */
  async ask(nodeId: string, about: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    return (await this.askOnce(nodeId, about, signal)).answer;
  }

  /** The same for something that takes the machine as long as it takes: undefined only when its link is lost. */
  async askPatiently(nodeId: string, about: Readonly<Record<string, unknown>>): Promise<unknown> {
    for (;;) {
      const { answer, isSilent } = await this.askOnce(nodeId, about);
      if (!isSilent) return answer;
    }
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
    if (asked?.nodeId === env.senderId) asked.settle({ answer: env.payload });
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    for (const asked of [...this.asked.values()]) if (asked.nodeId === nodeId) asked.settle({});
  }

  dispose(): void {
    for (const asked of [...this.asked.values()]) asked.settle({});
  }

  private askOnce(nodeId: string, about: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<Asked> {
    if (signal?.aborted) return Promise.resolve({});
    const askId = randomUUID();
    return new Promise((resolve) => {
      const settle = (asked: Asked): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        this.asked.delete(askId);
        resolve(asked);
      };
      const giveUp = (): void => settle({});
      const timer = setTimeout(() => settle({ isSilent: true }), ANSWER_MS);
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
}
