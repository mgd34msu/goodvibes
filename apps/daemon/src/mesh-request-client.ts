/** Asks one of the user's other machines something, and waits for its answer. */
import { randomUUID } from 'node:crypto';
import { isSameName, RefusedError, unrefTimer, type AssistantMachines } from '@goodvibes/contracts';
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

/** The id of a machine that was named by it, by its name, or by what its computer is called if only one is called that. */
export function machineIdOf(svc: ClusterService, named: string | undefined): string | undefined {
  if (!named) return undefined;
  const nodes = svc.coordinator.listNodes();
  if (nodes.some(({ id }) => id === named)) return named;
  const called = nodes.find(({ label }) => isSameName(label, named));
  if (called) return called.id;
  const [hosted, ...others] = svc.group.listMembers().filter(({ hostName, revoked }) => !revoked && isSameName(hostName, named));
  return hosted && others.length === 0 ? hosted.nodeId : named;
}

/**
 * Has another machine do something for the assistant, for as long as that one answers. One that has fallen silent, as a
 * computer that sleeps does, counts as one that can't be reached, also while its link hasn't broken yet.
 */
export async function askWhileThere(
  { known }: ClusterService, machines: Pick<AssistantMachines, 'onMove'>, nodeId: string, name: string, params: unknown, signal?: AbortSignal,
): Promise<unknown> {
  const lost = (): RefusedError => new RefusedError('LINK_LOST', 'That machine can\'t be reached.');
  if (!known.isAnswering(nodeId)) throw lost();
  const loss = new AbortController();
  const stop = machines.onMove(() => { if (!known.isAnswering(nodeId)) loss.abort(lost()); });
  try {
    return await known.call(nodeId, name, params, signal ? AbortSignal.any([signal, loss.signal]) : loss.signal);
  } finally {
    stop();
  }
}

/**
 * Settles as soon as one of these machines can be reached, also over another one, or it is clear that none can be right now.
 * Somebody waits for it, so one that is off is waited for no longer than it takes one to answer.
 */
export async function lookNow(svc: ClusterService, nodeIds: readonly string[]): Promise<void> {
  const isThere = (): boolean => nodeIds.some((nodeId) => svc.known.isAnswering(nodeId));
  const others = svc.otherMemberIds();
  let looked = 0;
  await new Promise<void>((resolve) => {
    if (isThere() || others.length === 0) resolve();
    else {
      for (const nodeId of others) {
        // Each says with whom it is linked as soon as it is linked with this one.
        void svc.meetPeer(nodeId).then((isLinked) => (isLinked ? svc.copies.untilHeard('group', nodeId) : undefined)).then(() => {
          looked += 1;
          if (looked === others.length || isThere()) resolve();
        });
      }
    }
  });
}

interface Question {
  readonly nodeId: string;
  readonly settle: (answer?: unknown) => void;
  /** Something has come from that machine since the question was sent. */
  isThere: boolean;
}

export class MeshAsker {
  private readonly asked = new Map<string, Question>();
  private readonly answering = new Set<string>();

  constructor(private readonly mesh: MeshSender, private readonly askKind: string, private readonly answerKind: string) {}

  /** What the machine answers; undefined when it says nothing in time. */
  ask(nodeId: string, about: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    return this.put(nodeId, about, signal, (question) => question.settle());
  }

  /**
   * The same for something that takes the machine as long as it takes, also when it is busy: no answer only when its link
   * is lost, or when it does not know such a question.
   */
  askPatiently(
    nodeId: string,
    about: Readonly<Record<string, unknown>>,
    { signal, knowsIt }: { readonly signal?: AbortSignal | undefined; readonly knowsIt: () => boolean },
  ): Promise<unknown> {
    return this.put(nodeId, about, signal, (question, send) => {
      if (!question.isThere) return;
      if (!knowsIt()) return question.settle();
      question.isThere = false;
      send();
    });
  }

  answer(nodeId: string, askId: string, answer: Readonly<Record<string, unknown>>): void {
    try {
      this.mesh.sendEnvelope(this.answerKind, { ...answer, askId }, nodeId);
    } catch {
      // It can't be reached any more, and goes on without an answer.
    }
  }

  /** The same for an answer that may take long: the question may come again until then. */
  async answerWith(nodeId: string, askId: string, find: () => Promise<Readonly<Record<string, unknown>>>): Promise<void> {
    const key = `${nodeId}\0${askId}`;
    if (this.answering.has(key)) return;
    this.answering.add(key);
    try {
      this.answer(nodeId, askId, await find());
    } finally {
      this.answering.delete(key);
    }
  }

  /** Something has come from these machines, or on the way from them. */
  heardOf(isMeant: (nodeId: string) => boolean): void {
    for (const question of this.asked.values()) if (isMeant(question.nodeId)) question.isThere = true;
  }

  receive(env: MeshEnvelope): void {
    if (env.kind !== this.answerKind || !env.payload || typeof env.payload !== 'object') return;
    const { askId } = env.payload as { readonly askId?: unknown };
    const question = typeof askId === 'string' ? this.asked.get(askId) : undefined;
    if (question?.nodeId === env.senderId) question.settle(env.payload);
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    for (const asked of [...this.asked.values()]) if (asked.nodeId === nodeId) asked.settle();
  }

  dispose(): void {
    for (const asked of [...this.asked.values()]) asked.settle();
  }

  private put(
    nodeId: string,
    about: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    noAnswerYet: (question: Question, send: () => void) => void,
  ): Promise<unknown> {
    if (signal?.aborted) return Promise.resolve(undefined);
    const askId = randomUUID();
    return new Promise((resolve) => {
      const giveUp = (): void => question.settle();
      const question: Question = {
        nodeId,
        settle: (answer) => {
          clearInterval(timer);
          signal?.removeEventListener('abort', giveUp);
          this.asked.delete(askId);
          resolve(answer);
        },
        isThere: false,
      };
      const send = (): void => {
        try {
          this.mesh.sendEnvelope(this.askKind, { ...about, askId }, nodeId);
        } catch {
          giveUp();
        }
      };
      const timer = setInterval(() => noAnswerYet(question, send), ANSWER_MS);
      unrefTimer(timer);
      signal?.addEventListener('abort', giveUp, { once: true });
      this.asked.set(askId, question);
      send();
    });
  }
}
