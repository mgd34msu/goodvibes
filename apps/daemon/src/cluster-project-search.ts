/** Asks the user's other machines whether they have a project of this one, and answers when it is asked. */
import { join } from 'node:path';
import { z } from 'zod';
import type { ProjectRecord } from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DaemonContext } from './daemon-context.ts';
import { describeProjectHere, findSameProject, HandoffProjectSchema } from './handoff-folders.ts';
import { ANSWER_MS, MeshAsker, type MeshEnvelope } from './mesh-asker.ts';

const ASK_KIND = 'project.ask';

const AskSchema = z.object({ askId: z.string().min(1).max(64), project: HandoffProjectSchema });
/** The id of a project; missing when it is not there. */
export const FoundProjectSchema = z.object({ projectId: z.string().min(1).optional() });

type AskedProject = z.infer<typeof HandoffProjectSchema>;

/** The id the project has there, that it is not there, or nothing in time. */
export type ProjectAnswer = { readonly projectId: string } | 'missing' | 'silent';

export class ProjectSearch {
  private readonly asker: MeshAsker;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'policy'>,
    private readonly svc: ClusterService,
    /** Asks a machine that is not linked to this one; undefined when that can't be done. */
    private readonly askWithoutLink?: (nodeId: string, project: AskedProject, signal: AbortSignal) => Promise<string | undefined> | undefined,
  ) {
    this.asker = new MeshAsker(svc.group, ASK_KIND, 'project.answer');
  }

  /** The id the project has on that machine; undefined when it has no such project or says nothing in time. */
  async find(nodeId: string, project: ProjectRecord, signal: AbortSignal | undefined): Promise<string | undefined> {
    const answer = await (await this.ask([nodeId], project, signal)).answers[0]!;
    return typeof answer === 'object' ? answer.projectId : undefined;
  }

  /** Asks all of these machines at once; the answers are in the same order. */
  async ask(nodeIds: readonly string[], project: ProjectRecord, signal: AbortSignal | undefined): Promise<{
    readonly answers: readonly Promise<ProjectAnswer>[];
    /** False for a repository without a commit or a remote, which nothing says is the same on another machine. */
    readonly isRecognizable: boolean;
    /** The only folder a project without Git is the same in. */
    readonly onlyIn?: string | undefined;
  }> {
    const about = await describeProjectHere(this.daemon, project);
    const hasGit = about.inRepository !== undefined;
    return {
      answers: nodeIds.map((nodeId) => this.askOne(nodeId, about, signal)),
      isRecognizable: !hasGit || Boolean(about.remotes?.length || about.firstCommits?.length),
      ...(hasGit ? {} : { onlyIn: about.path ?? join('~', about.inHome ?? '') }),
    };
  }

  receive(env: MeshEnvelope): void {
    this.asker.receive(env);
    if (env.kind !== ASK_KIND) return;
    const ask = AskSchema.safeParse(env.payload).data;
    if (ask) void this.answer(env.senderId, ask).catch(() => {});
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    this.asker.lost(nodeId);
  }

  dispose(): void {
    this.asker.dispose();
  }

  private async askOne(nodeId: string, project: AskedProject, signal: AbortSignal | undefined): Promise<ProjectAnswer> {
    if (signal?.aborted) return 'silent';
    if (!this.svc.isPeerReachableOnMesh(nodeId)) {
      const timeout = AbortSignal.timeout(ANSWER_MS);
      const answer = this.askWithoutLink?.(nodeId, project, signal ? AbortSignal.any([signal, timeout]) : timeout);
      return answer ? answer.then(toAnswer, () => 'silent' as const) : 'silent';
    }
    const answer = FoundProjectSchema.safeParse(await this.asker.ask(nodeId, { project }, signal)).data;
    return answer ? toAnswer(answer.projectId) : 'silent';
  }

  private async answer(nodeId: string, { askId, project }: z.infer<typeof AskSchema>): Promise<void> {
    const found = await findSameProject(this.daemon, project);
    this.asker.answer(nodeId, askId, found ? { projectId: found.id } : {});
  }
}

function toAnswer(projectId: string | undefined): ProjectAnswer {
  return projectId ? { projectId } : 'missing';
}
