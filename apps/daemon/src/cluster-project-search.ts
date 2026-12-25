/** Asks another of the user's machines whether it has a project of this one, and answers when it is asked. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { unrefTimer, type ProjectRecord } from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DaemonContext } from './daemon-context.ts';
import { describeProjectHere, findSameProject, HandoffProjectSchema } from './handoff-folders.ts';

const ANSWER_MS = 10_000;
const ASK_KIND = 'project.ask';
const ANSWER_KIND = 'project.answer';

const AskSchema = z.object({ askId: z.string().min(1).max(64), project: HandoffProjectSchema });
const AnswerSchema = z.object({ askId: z.string().min(1).max(64), projectId: z.string().min(1).optional() });

export class ProjectSearch {
  private readonly asked = new Map<string, { readonly nodeId: string; readonly settle: (projectId: string | undefined) => void }>();

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'policy'>,
    private readonly svc: ClusterService,
  ) {}

  /** The id the project has on that machine; undefined when it has no such project or says nothing in time. */
  async find(nodeId: string, project: ProjectRecord, signal: AbortSignal | undefined): Promise<string | undefined> {
    const about = await describeProjectHere(this.daemon, project);
    if (signal?.aborted || !this.svc.isPeerReachableOnMesh(nodeId)) return undefined;
    const askId = randomUUID();
    return new Promise((resolve) => {
      const settle = (projectId: string | undefined): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        this.asked.delete(askId);
        resolve(projectId);
      };
      const giveUp = (): void => settle(undefined);
      const timer = setTimeout(giveUp, ANSWER_MS);
      unrefTimer(timer);
      signal?.addEventListener('abort', giveUp, { once: true });
      this.asked.set(askId, { nodeId, settle });
      try {
        this.svc.group.sendEnvelope(ASK_KIND, { askId, project: about }, nodeId);
      } catch {
        giveUp();
      }
    });
  }

  receive(env: { readonly senderId: string; readonly kind: string; readonly payload: unknown }): void {
    if (env.kind === ASK_KIND) {
      const ask = AskSchema.safeParse(env.payload).data;
      if (ask) void this.answer(env.senderId, ask).catch(() => {});
    } else if (env.kind === ANSWER_KIND) {
      const answer = AnswerSchema.safeParse(env.payload).data;
      const asked = answer && this.asked.get(answer.askId);
      if (asked?.nodeId === env.senderId) asked.settle(answer?.projectId);
    }
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    for (const asked of [...this.asked.values()]) if (asked.nodeId === nodeId) asked.settle(undefined);
  }

  dispose(): void {
    for (const asked of [...this.asked.values()]) asked.settle(undefined);
  }

  private async answer(nodeId: string, { askId, project }: z.infer<typeof AskSchema>): Promise<void> {
    const found = await findSameProject(this.daemon, project);
    this.svc.group.sendEnvelope(ANSWER_KIND, { askId, ...(found ? { projectId: found.id } : {}) }, nodeId);
  }
}
