/** Asks the user's other machines whether they have a project of this one, and answers when it is asked. */
import { join } from 'node:path';
import { z } from 'zod';
import { firstChars, type ProjectRecord } from '@goodvibes/contracts';
import { orAborted } from '@goodvibes/driver-core';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DaemonContext } from './daemon-context.ts';
import { describeProjectHere, findSameProject, HandoffProjectSchema } from './handoff-folders.ts';
import { ANSWER_MS, machineName, MeshAsker, type MeshEnvelope } from './mesh-request-client.ts';

const ASK_KIND = 'project.ask';
/** Machines with an earlier version than this one say nothing when they are asked. */
const ANSWERED_SINCE = '4.4.0';

const AskSchema = z.object({ askId: z.string().min(1).max(64), project: HandoffProjectSchema });
/** The id of a project; missing when it is not there. */
export const FoundProjectSchema = z.object({ projectId: z.string().min(1).optional() });
/** `failed`: why the machine could not look for it. */
const AnswerSchema = FoundProjectSchema.extend({ failed: z.string().optional() });
/** Is sure to fit into one envelope. */
const MAX_REASON_CHARS = 2_500;

type AskedProject = z.infer<typeof HandoffProjectSchema>;

/**
 * The id the project has there, that it is not there, or why the machine has not said so. `isFinal`: it said itself that
 * it can't tell, so there is nothing to wait for.
 */
export type ProjectAnswer = { readonly projectId: string } | 'missing' | { readonly problem: string; readonly isFinal?: true };

export class ProjectSearch {
  private readonly asker: MeshAsker;
  private isDisposed = false;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'policy'> & { readonly live: Pick<DaemonContext['live'], 'daemonStopped'> },
    private readonly svc: ClusterService,
    /** Asks a machine that is not linked to this one; undefined when that can't be done. */
    private readonly askWithoutLink?: (nodeId: string, project: AskedProject, signal: AbortSignal) => Promise<string | undefined> | undefined,
  ) {
    this.asker = new MeshAsker(svc.group, ASK_KIND, 'project.answer');
  }

  /** The id the project has on that machine; undefined when it has no such project or says nothing in time. */
  async find(nodeId: string, project: ProjectRecord, signal: AbortSignal | undefined): Promise<string | undefined> {
    const answer = await (await this.ask([nodeId], project, signal)).answers[0]!;
    return typeof answer === 'object' && 'projectId' in answer ? answer.projectId : undefined;
  }

  /** Asks all of these machines at once; the answers are in the same order. */
  async ask(nodeIds: readonly string[], project: ProjectRecord, signal: AbortSignal | undefined): Promise<{
    readonly answers: readonly Promise<ProjectAnswer>[];
    /** False for a repository without a commit or a remote, which nothing says is the same on another machine. */
    readonly isRecognizable: boolean;
    /** The only folder a project without Git is the same in. */
    readonly onlyIn?: string | undefined;
    /** Why Git can't open the project's repository here. */
    readonly unusable?: string | undefined;
  }> {
    const { about, unusable } = await describeProjectHere(this.daemon, project);
    const hasGit = about.inRepository !== undefined;
    return {
      unusable,
      answers: nodeIds.map((nodeId) => this.askOne(nodeId, about, signal)),
      isRecognizable: !hasGit || Boolean(about.remotes?.length || about.firstCommits?.length),
      ...(hasGit ? {} : { onlyIn: about.path ?? join('~', about.inHome ?? '') }),
    };
  }

  /**
   * The first of these machines that says it has the project, for work that can't be done elsewhere. One that is busy is
   * waited for, and so is one whose link was just lost and is made again. Of those that never said so it gives the reason.
   */
  async waitForOneWith(nodeIds: readonly string[], project: ProjectRecord, signal: AbortSignal | undefined): Promise<{
    readonly found?: { readonly nodeId: string; readonly projectId: string };
    readonly problems: ReadonlyMap<string, string>;
  }> {
    const { about } = await describeProjectHere(this.daemon, project);
    const rest = new AbortController();
    const until = signal ? AbortSignal.any([signal, rest.signal]) : rest.signal;
    const problems = new Map<string, string>();
    try {
      return await new Promise((resolve, reject) => {
        let open = nodeIds.length;
        for (const nodeId of nodeIds) {
          void this.askPatiently(nodeId, about, until).then((answer) => {
            open -= 1;
            if (answer !== 'missing') {
              if ('projectId' in answer) return resolve({ found: { nodeId, projectId: answer.projectId }, problems });
              problems.set(nodeId, answer.problem);
            }
            if (open === 0) resolve({ problems });
          }, reject);
        }
      });
    } finally {
      rest.abort();
    }
  }

  receive(env: MeshEnvelope): void {
    this.asker.heardOf((nodeId) => nodeId === env.senderId);
    this.asker.receive(env);
    if (env.kind !== ASK_KIND) return;
    const ask = AskSchema.safeParse(env.payload).data;
    if (ask) void this.asker.answerWith(env.senderId, ask.askId, () => this.answerTo(ask.project)).catch(() => {});
  }

  /** That machine will not answer any more. */
  lost(nodeId: string): void {
    this.asker.lost(nodeId);
  }

  dispose(): void {
    this.isDisposed = true;
    this.asker.dispose();
  }

  private async askOne(nodeId: string, project: AskedProject, signal: AbortSignal | undefined): Promise<ProjectAnswer> {
    if (signal?.aborted) return this.unreachable(nodeId);
    if (!this.canSay(nodeId)) return this.isTooOld(nodeId);
    if (!this.svc.isPeerReachableOnMesh(nodeId)) {
      const timeout = AbortSignal.timeout(ANSWER_MS);
      return this.answerWithoutLink(nodeId, project, signal ? AbortSignal.any([signal, timeout]) : timeout) ?? this.unreachable(nodeId);
    }
    return this.read(nodeId, await this.asker.ask(nodeId, { project }, signal)) ?? this.unreachable(nodeId);
  }

  private read(nodeId: string, said: unknown): ProjectAnswer | undefined {
    const answer = AnswerSchema.safeParse(said).data;
    if (answer?.failed === undefined) return answer && toAnswer(answer.projectId);
    return { problem: `${machineName(this.svc, nodeId)} could not look for it: ${answer.failed}`, isFinal: true };
  }

  private async askPatiently(nodeId: string, project: AskedProject, signal: AbortSignal): Promise<ProjectAnswer> {
    while (!this.isDisposed && !signal.aborted) {
      if (!this.canSay(nodeId)) return this.isTooOld(nodeId);
      if (!this.svc.isPeerReachableOnMesh(nodeId)) {
        const answer = this.answerWithoutLink(nodeId, project, signal);
        if (answer) return answer;
        if (!this.svc.mayPeerConnect(nodeId)) break;
        await orAborted(this.svc.lookForPeer(nodeId), signal);
        continue;
      }
      const knowsIt = (): boolean => this.canSay(nodeId);
      const answer = this.read(nodeId, await this.asker.askPatiently(nodeId, { project }, { signal, knowsIt }));
      if (answer) return answer;
    }
    return this.unreachable(nodeId);
  }

  private canSay(nodeId: string): boolean {
    return !this.svc.earlier.isOlderThan(nodeId, ANSWERED_SINCE);
  }

  private isTooOld(nodeId: string): ProjectAnswer {
    return { problem: `${machineName(this.svc, nodeId)} has an earlier version of GoodVibes that can't say so. Update GoodVibes there.` };
  }

  private answerWithoutLink(nodeId: string, project: AskedProject, signal: AbortSignal): Promise<ProjectAnswer> | undefined {
    return this.askWithoutLink?.(nodeId, project, signal)
      ?.then(toAnswer, (err: unknown) => ({ problem: err instanceof Error ? err.message : String(err) }));
  }

  private unreachable(nodeId: string): ProjectAnswer {
    return { problem: `${machineName(this.svc, nodeId)} can't be reached.` };
  }

  private async answerTo(project: AskedProject): Promise<z.infer<typeof AnswerSchema>> {
    try {
      const found = await findSameProject(this.daemon, project);
      return found ? { projectId: found.id } : {};
    } catch (err) {
      // GoodVibes is ending here. It is asked again when it is back.
      if (this.isDisposed || this.daemon.live.daemonStopped) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      return { failed: firstChars(/[.!?]$/.test(reason) ? reason : `${reason}.`, MAX_REASON_CHARS) };
    }
  }
}

function toAnswer(projectId: string | undefined): ProjectAnswer {
  return projectId ? { projectId } : 'missing';
}
