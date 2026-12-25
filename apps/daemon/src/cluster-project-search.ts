/** Asks the user's other machines whether they have a project of this one, and answers when it is asked. */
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
/** The id of a project; missing when it is not there. */
export const FoundProjectSchema = z.object({ projectId: z.string().min(1).optional() });
const AnswerSchema = FoundProjectSchema.extend({ askId: z.string().min(1).max(64) });

type AskedProject = z.infer<typeof HandoffProjectSchema>;

/** The id the project has there, that it is not there, or nothing in time. */
export type ProjectAnswer = { readonly projectId: string } | 'missing' | 'silent';

export class ProjectSearch {
  private readonly asked = new Map<string, { readonly nodeId: string; readonly settle: (answer: ProjectAnswer) => void }>();

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'policy'>,
    private readonly svc: ClusterService,
    /** Asks a machine that is not linked to this one; undefined when that can't be done. */
    private readonly askWithoutLink?: (nodeId: string, project: AskedProject, signal: AbortSignal) => Promise<string | undefined> | undefined,
  ) {}

  /** The id the project has on that machine; undefined when it has no such project or says nothing in time. */
  async find(nodeId: string, project: ProjectRecord, signal: AbortSignal | undefined): Promise<string | undefined> {
    const answer = await (await this.ask([nodeId], project, signal)).answers[0]!;
    return typeof answer === 'object' ? answer.projectId : undefined;
  }

  /** Asks all of these machines at once; the answers are in the same order. */
  async ask(nodeIds: readonly string[], project: ProjectRecord, signal: AbortSignal | undefined): Promise<{
    readonly answers: readonly Promise<ProjectAnswer>[];
    /** False for a project without a repository, which nothing says is the same on another machine. */
    readonly isRecognizable: boolean;
  }> {
    const about = await describeProjectHere(this.daemon, project);
    return {
      answers: nodeIds.map((nodeId) => this.askOne(nodeId, about, signal)),
      isRecognizable: Boolean(about.remotes?.length || about.firstCommits?.length),
    };
  }

  receive(env: { readonly senderId: string; readonly kind: string; readonly payload: unknown }): void {
    if (env.kind === ASK_KIND) {
      const ask = AskSchema.safeParse(env.payload).data;
      if (ask) void this.answer(env.senderId, ask).catch(() => {});
    } else if (env.kind === ANSWER_KIND) {
      const answer = AnswerSchema.safeParse(env.payload).data;
      const asked = answer && this.asked.get(answer.askId);
      if (asked?.nodeId === env.senderId) asked.settle(toAnswer(answer?.projectId));
    }
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    for (const asked of [...this.asked.values()]) if (asked.nodeId === nodeId) asked.settle('silent');
  }

  dispose(): void {
    for (const asked of [...this.asked.values()]) asked.settle('silent');
  }

  private async askOne(nodeId: string, project: AskedProject, signal: AbortSignal | undefined): Promise<ProjectAnswer> {
    if (signal?.aborted) return 'silent';
    if (!this.svc.isPeerReachableOnMesh(nodeId)) {
      const timeout = AbortSignal.timeout(ANSWER_MS);
      const answer = this.askWithoutLink?.(nodeId, project, signal ? AbortSignal.any([signal, timeout]) : timeout);
      return answer ? answer.then(toAnswer, () => 'silent' as const) : 'silent';
    }
    const askId = randomUUID();
    return new Promise((resolve) => {
      const settle = (answer: ProjectAnswer): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        this.asked.delete(askId);
        resolve(answer);
      };
      const giveUp = (): void => settle('silent');
      const timer = setTimeout(giveUp, ANSWER_MS);
      unrefTimer(timer);
      signal?.addEventListener('abort', giveUp, { once: true });
      this.asked.set(askId, { nodeId, settle });
      try {
        this.svc.group.sendEnvelope(ASK_KIND, { askId, project }, nodeId);
      } catch {
        giveUp();
      }
    });
  }

  private async answer(nodeId: string, { askId, project }: z.infer<typeof AskSchema>): Promise<void> {
    const found = await findSameProject(this.daemon, project);
    this.svc.group.sendEnvelope(ANSWER_KIND, { askId, ...(found ? { projectId: found.id } : {}) }, nodeId);
  }
}

function toAnswer(projectId: string | undefined): ProjectAnswer {
  return projectId ? { projectId } : 'missing';
}
