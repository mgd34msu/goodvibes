/**
 * How the work on the projects stands on each machine of the group: the branches with commits that were never pushed, and
 * the files that are changed and in no commit. Each machine tells it the others, which know it then also while that one is
 * off, so that no agent begins on a copy that lacks the last work without a word.
 */
import { unrefTimer, type KnownProject } from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { discoverRepoLayout, findCommits, workOnlyHere } from '@goodvibes/vcs-git';
import { z } from 'zod';
import type { DaemonContext } from './daemon-context.ts';
import { containment } from './handoff-folders.ts';

const WORK_KIND = 'machine.work';
const LACKS_CALL = 'project.lacks';
const STAND_CALL = 'project.stand';
/** Agents often end close together. */
const AFTER_TURN_MS = 5_000;
/** What the user does with other programs is only seen by looking. */
const LOOK_EVERY_MS = 10 * 60_000;

const StandSchema = z.object({
  branches: z.array(z.object({ name: z.string(), sha: z.string(), at: z.number() })).readonly(),
  files: z.number().int().nonnegative(),
});
export type Stand = z.infer<typeof StandSchema>;
/** By the id of the project. One without such work is missing. */
const StandsSchema = z.record(z.string(), StandSchema);
const LacksSchema = z.object({ projectId: z.string().min(1), shas: z.array(z.string()) });

export type ProjectMachine = KnownProject['machines'][number];

/** Work on one machine that another one lacks. */
export interface MissingWork {
  readonly machine: ProjectMachine;
  readonly branches: readonly string[];
  readonly files: number;
}

export class ProjectStands {
  private svc: ClusterService | undefined;
  private readonly stops: (() => void)[] = [];
  /** The projects to be looked at. */
  private toLookAt = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private isLooking = false;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'policy'>,
    private readonly nodeId: () => string,
  ) {}

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.svc = svc ?? undefined;
    if (!svc) return;
    const { sink } = this.daemon;
    const lookAtAll = (): void => { for (const { id } of sink.listProjects()) this.lookSoon(id); };
    const every = setInterval(lookAtAll, LOOK_EVERY_MS);
    unrefTimer(every);
    svc.onMembers.add(lookAtAll);
    this.stops.push(
      () => clearInterval(every),
      () => {
        clearTimeout(this.timer);
        this.timer = undefined;
      },
      () => { svc.onMembers.delete(lookAtAll); },
      svc.calls.handle(LACKS_CALL, async (raw) => {
        const { projectId, shas } = LacksSchema.parse(raw);
        return this.lackedHere(projectId, shas);
      }),
      svc.calls.handle(STAND_CALL, async (raw) => await this.standHere(LacksSchema.pick({ projectId: true }).parse(raw).projectId) ?? null),
      sink.subscribe(({ event }) => {
        if (event.type === 'project.upserted') this.lookSoon(event.project.id);
        if (event.type !== 'turn.completed' && event.type !== 'turn.failed' && event.type !== 'turn.cancelled') return;
        const projectId = sink.getSession(event.sessionId)?.projectId;
        if (projectId !== undefined) this.lookSoon(projectId);
      }),
    );
    lookAtAll();
  }

  private isAlone(): boolean {
    return !this.svc || this.svc.otherMemberIds().length === 0;
  }

  private lookSoon(projectId: string): void {
    if (this.isAlone()) return;
    this.toLookAt.add(projectId);
    if (this.timer !== undefined || this.isLooking) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.lookNow();
    }, AFTER_TURN_MS);
    unrefTimer(this.timer);
  }

  private async lookNow(): Promise<void> {
    this.isLooking = true;
    const ids = this.toLookAt;
    this.toLookAt = new Set();
    try {
      const found = new Map<string, Stand | undefined>();
      for (const id of ids) found.set(id, await this.standHere(id));
      const { svc } = this;
      if (!svc || this.isAlone() || this.daemon.sink.isClosed()) return;
      const told = { ...this.told(svc, this.nodeId()) };
      const there = new Set(this.daemon.sink.listProjects().map(({ id }) => id));
      for (const id of Object.keys(told)) if (!there.has(id)) delete told[id];
      for (const [id, stand] of found) {
        if (stand && (stand.branches.length > 0 || stand.files > 0)) told[id] = stand;
        else delete told[id];
      }
      svc.rows.put(WORK_KIND, this.nodeId(), told);
    } catch {
      // GoodVibes is just ending. It is looked at with the next start.
    } finally {
      this.isLooking = false;
      const [next] = this.toLookAt;
      if (next !== undefined) this.lookSoon(next);
    }
  }

  /** Undefined for one without Git, and when Git can't open it. */
  private async standHere(projectId: string): Promise<Stand | undefined> {
    const project = this.daemon.sink.getProject(projectId);
    if (!project || project.assistant) return undefined;
    try {
      return discoverRepoLayout(project.path).worktreeRoot ? await workOnlyHere(project.path, containment(this.daemon)) : undefined;
    } catch {
      return undefined;
    }
  }

  private told(svc: ClusterService, nodeId: string): Readonly<Record<string, Stand>> {
    return StandsSchema.catch({}).parse(svc.rows.get(WORK_KIND, nodeId)?.value ?? {});
  }

  /** The work that only this machine may have: as it is now on one that is on, else as that one has told it last. */
  async standOf({ nodeId, isThisOne, isOn, projectId }: ProjectMachine, signal?: AbortSignal): Promise<Stand | undefined> {
    if (isThisOne) return this.standHere(projectId);
    const { svc } = this;
    if (!svc) return undefined;
    const asToldLast = (): Stand | undefined => this.told(svc, nodeId)[projectId];
    if (!isOn) return asToldLast();
    return svc.known.call(nodeId, STAND_CALL, { projectId }, signal).then((answer) => StandSchema.nullable().parse(answer) ?? undefined).catch(asToldLast);
  }

  private async lackedHere(projectId: string, shas: readonly string[]): Promise<string[]> {
    const project = this.daemon.sink.getProject(projectId);
    const here = project && await findCommits(project.path, shas, containment(this.daemon));
    return here ? shas.filter((sha) => !here.has(sha)) : [];
  }

  /** What the other machines have of a project and `machine` lacks. What can't be told, because it isn't heard of now, is left out. */
  async missingOn(machine: ProjectMachine, others: readonly ProjectMachine[], signal?: AbortSignal): Promise<MissingWork[]> {
    const stands = await Promise.all(others.map(async (other) => ({ other, stand: await this.standOf(other, signal) })));
    const shas = [...new Set(stands.flatMap(({ stand }) => stand?.branches.map(({ sha }) => sha) ?? []))];
    const lacked = new Set(shas.length === 0 ? [] : machine.isThisOne
      ? await this.lackedHere(machine.projectId, shas).catch(() => [])
      : await this.svc?.known.call(machine.nodeId, LACKS_CALL, { projectId: machine.projectId, shas }, signal)
        .then((answer) => z.array(z.string()).parse(answer)).catch(() => []));
    return stands.flatMap(({ other, stand }) => {
      const branches = stand?.branches.filter(({ sha }) => lacked.has(sha)).map(({ name }) => name) ?? [];
      const files = stand?.files ?? 0;
      return branches.length > 0 || files > 0 ? [{ machine: other, branches, files }] : [];
    });
  }
}
