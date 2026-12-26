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

/** Sends something to one of the other machines; throws when that can't be done. */
export interface MeshSender {
  sendEnvelope(kind: string, payload: unknown, nodeId: string): unknown;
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

interface Question {
  readonly nodeId: string;
  readonly settle: (asked: Asked) => void;
  /** That machine has said that it has the question. */
  isHeard: boolean;
  /** Something has come from it meanwhile. */
  isThere: boolean;
}

/** How often a machine that is there may leave out that it has a question, before it counts as one that knows no such. */
const MAX_UNHEARD = 2;

export class MeshAsker {
  private readonly asked = new Map<string, Question>();

  constructor(private readonly mesh: MeshSender, private readonly askKind: string, private readonly answerKind: string) {}

  /** What the machine answers; undefined when it says nothing in time. */
  async ask(nodeId: string, about: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    return (await this.askOnce(nodeId, about, signal)).answer;
  }

  /**
   * The same for something that takes the machine as long as it takes: no answer only when its link is lost, or when it
   * runs an earlier version, which does not know the question (`isUnknown`).
   */
  async askPatiently(nodeId: string, about: Readonly<Record<string, unknown>>): Promise<{ readonly answer?: unknown; readonly isUnknown?: true }> {
    for (let unheard = 0; unheard < MAX_UNHEARD;) {
      const { answer, isSilent, question } = await this.askOnce(nodeId, about);
      if (!isSilent) return { answer };
      if (question?.isHeard) unheard = 0;
      else if (question?.isThere) unheard += 1;
    }
    return { isUnknown: true };
  }

  /** Says at once that a question has come: its answer may take long. */
  hear(nodeId: string, askId: string): void {
    this.answer(nodeId, askId, { isHeard: true });
  }

  answer(nodeId: string, askId: string, answer: Readonly<Record<string, unknown>>): void {
    try {
      this.mesh.sendEnvelope(this.answerKind, { ...answer, askId }, nodeId);
    } catch {
      // It can't be reached any more, and goes on without an answer.
    }
  }

  /** Something has come from these machines, or on the way from them. */
  heardOf(isMeant: (nodeId: string) => boolean): void {
    for (const question of this.asked.values()) if (isMeant(question.nodeId)) question.isThere = true;
  }

  receive(env: MeshEnvelope): void {
    if (env.kind !== this.answerKind || !env.payload || typeof env.payload !== 'object') return;
    const { askId, isHeard } = env.payload as { readonly askId?: unknown; readonly isHeard?: unknown };
    const question = typeof askId === 'string' ? this.asked.get(askId) : undefined;
    if (question?.nodeId !== env.senderId) return;
    if (isHeard === true) question.isHeard = true;
    else question.settle({ answer: env.payload });
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    for (const asked of [...this.asked.values()]) if (asked.nodeId === nodeId) asked.settle({});
  }

  dispose(): void {
    for (const asked of [...this.asked.values()]) asked.settle({});
  }

  private askOnce(nodeId: string, about: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<Asked & { readonly question?: Question }> {
    if (signal?.aborted) return Promise.resolve({});
    const askId = randomUUID();
    return new Promise((resolve) => {
      const settle = (asked: Asked): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        this.asked.delete(askId);
        resolve({ ...asked, question });
      };
      const question: Question = { nodeId, settle, isHeard: false, isThere: false };
      const giveUp = (): void => settle({});
      const timer = setTimeout(() => settle({ isSilent: true }), ANSWER_MS);
      unrefTimer(timer);
      signal?.addEventListener('abort', giveUp, { once: true });
      this.asked.set(askId, question);
      try {
        this.mesh.sendEnvelope(this.askKind, { ...about, askId }, nodeId);
      } catch {
        giveUp();
      }
    });
  }
}
