/**
 * The projects of all machines of the user, also of those that are off. Each machine tells the others which ones it has
 * and what says which repository it is, so that the same one on two machines is one project here.
 */
import type { KnownProject } from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import type { DaemonContext } from './daemon-context.ts';
import { describeProjectHere, HandoffProjectSchema } from './handoff-folders.ts';
import { machineName } from './mesh-request-client.ts';

const PROJECTS_KIND = 'machine.projects';

const ToldProjectSchema = HandoffProjectSchema.extend({
  id: z.string().min(1),
  /** What the project was called by on any machine. The first of them all is its key. */
  keys: z.array(z.string().min(1)).min(1),
  /** It is off the list there. */
  unlisted: z.literal(true).optional(),
});
type ToldProject = z.infer<typeof ToldProjectSchema>;
interface PlacedProject extends ToldProject {
  readonly nodeId: string;
}

const share = (a: readonly string[] = [], b: readonly string[] = []): boolean => a.some((one) => b.includes(one));

const isSamePlace = (a: ToldProject, b: ToldProject): boolean =>
  a.inHome === undefined ? a.path !== undefined && a.path === b.path : a.inHome === b.inHome;

/** Whether both are the same repository or, without Git, lie in the same place. */
function isSameProject(a: ToldProject, b: ToldProject): boolean {
  if (a.inRepository === undefined || b.inRepository === undefined) return a.inRepository === b.inRepository && isSamePlace(a, b);
  if (a.inRepository !== b.inRepository) return false;
  if (share(a.remotes, b.remotes)) return true;
  // Repositories made from the same template share their first commit.
  const areBothHosted = (a.remotes?.length ?? 0) > 0 && (b.remotes?.length ?? 0) > 0;
  return !areBothHosted && share(a.firstCommits, b.firstCommits);
}

/** Those that belong together. Two on one machine never do, even when they are copies of one repository. */
function together(all: readonly PlacedProject[]): { readonly key: string; readonly formerKeys: readonly string[]; readonly projects: readonly PlacedProject[] }[] {
  const groups: PlacedProject[][] = [];
  const inOrder = [...all].sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.id.localeCompare(b.id));
  for (const project of inOrder) {
    const rank = (group: readonly PlacedProject[]): number => {
      if (group.some(({ nodeId }) => nodeId === project.nodeId) || !group.some((one) => isSameProject(one, project))) return 0;
      return 1 + (group.some((one) => share(one.keys, project.keys)) ? 4 : 0)
        + (group.some((one) => isSamePlace(one, project)) ? 2 : 0) + (group.some(({ name }) => name === project.name) ? 1 : 0);
    };
    const best = groups.reduce<PlacedProject[] | undefined>((found, group) => (rank(group) > (found ? rank(found) : 0) ? group : found), undefined);
    if (best) best.push(project);
    else groups.push([project]);
  }
  const used = new Set<string>();
  return groups.map((projects) => {
    const keys = [...new Set(projects.flatMap((project) => project.keys))].sort();
    const key = keys.find((one) => !used.has(one)) ?? projects[0]!.id;
    used.add(key);
    return { key, formerKeys: keys.filter((one) => one !== key), projects };
  });
}

export class KnownProjects {
  private svc: ClusterService | undefined;
  private readonly stops: (() => void)[] = [];
  /** What Git says of the projects here, by id, as long as they lie where they are. */
  private readonly described = new Map<string, Omit<ToldProject, 'keys'>>();
  private isTelling = false;
  private isToTellAgain = false;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'policy'>,
    private readonly nodeId: () => string,
    /** What this machine is called while it is in no group. */
    private readonly computer: string,
    /** The projects of any machine of the group have changed. */
    private readonly onChanged: () => void,
  ) {}

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.svc = svc ?? undefined;
    if (!svc) return;
    const tell = (): void => { void this.tell(); };
    svc.onMembers.add(tell);
    this.stops.push(
      () => { svc.onMembers.delete(tell); },
      svc.rows.onTaken(PROJECTS_KIND, tell),
      this.daemon.sink.subscribe(({ event }) => {
        if (event.type !== 'project.upserted') return;
        this.described.delete(event.project.id);
        tell();
      }),
    );
    tell();
  }

  /** Also those that are off the list, which are marked: an entry of the assistant or the user can still name them. */
  list(): KnownProject[] {
    const { svc } = this;
    const own = this.nodeId();
    if (!svc || svc.otherMemberIds().length === 0) {
      return this.daemon.sink.listProjects().map(({ id, name, unlisted }) => ({
        key: id, name, machines: [{ nodeId: own, name: this.computer, isThisOne: true, isOn: true, projectId: id, unlisted }],
      }));
    }
    const machines = new Map<string, Omit<KnownProject['machines'][number], 'projectId' | 'unlisted'>>();
    const machineOf = (nodeId: string): Omit<KnownProject['machines'][number], 'projectId' | 'unlisted'> => {
      const known = machines.get(nodeId);
      if (known) return known;
      const isThisOne = nodeId === own;
      const isOn = isThisOne || svc.known.isUp(nodeId);
      const lastOnAt = isOn ? undefined : svc.known.lastOnAt(nodeId);
      const machine = { nodeId, name: machineName(svc, nodeId), isThisOne, isOn, ...(lastOnAt === undefined ? {} : { lastOnAt }) };
      machines.set(nodeId, machine);
      return machine;
    };
    return together([...this.ownNow(svc), ...this.others(svc)]).map(({ key, formerKeys, projects }) => {
      const first = projects.find(({ nodeId }) => nodeId === own) ?? projects[0]!;
      return {
        key,
        ...(formerKeys.length > 0 ? { formerKeys: [...formerKeys] } : {}),
        name: first.name,
        machines: projects.map(({ nodeId, id, unlisted }) => ({ ...machineOf(nodeId), projectId: id, unlisted })),
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The project on this machine that is the same as `projectId`, which another machine may have given it. */
  idHere(projectId: string): string | undefined {
    if (this.daemon.sink.getProject(projectId)) return projectId;
    const known = this.svc && this.list().find(({ machines }) => machines.some((machine) => machine.projectId === projectId));
    return known?.machines.find(({ isThisOne }) => isThisOne)?.projectId;
  }

  private told(svc: ClusterService, nodeId: string): ToldProject[] {
    return z.array(ToldProjectSchema).catch([]).parse(svc.rows.get(PROJECTS_KIND, nodeId)?.value ?? []);
  }

  private others(svc: ClusterService): PlacedProject[] {
    return svc.otherMemberIds().flatMap((nodeId) => this.told(svc, nodeId).map((project) => ({ ...project, nodeId })));
  }

  /** Those here right now. Of one that was added a moment ago Git hasn't said anything yet. */
  private ownNow(svc: ClusterService): PlacedProject[] {
    const nodeId = this.nodeId();
    const told = new Map(this.told(svc, nodeId).map((project) => [project.id, project]));
    return this.daemon.sink.listProjects().map(({ id, name, unlisted }) => ({
      ...(this.described.get(id) ?? told.get(id)), keys: told.get(id)?.keys ?? [id], id, name, nodeId, unlisted,
    }));
  }

  /** Tells the group which projects are here. */
  private async tell(): Promise<void> {
    if (this.isTelling) {
      this.isToTellAgain = true;
      return;
    }
    this.isTelling = true;
    try {
      do {
        this.isToTellAgain = false;
        await this.tellNow();
      } while (this.isToTellAgain);
    } catch {
      // GoodVibes is just ending. It is told with the next start.
    } finally {
      this.isTelling = false;
    }
  }

  private async tellNow(): Promise<void> {
    const { sink } = this.daemon;
    if (!this.svc || this.svc.otherMemberIds().length === 0) return;
    for (const project of sink.listProjects()) {
      if (this.described.has(project.id)) continue;
      const { about } = await describeProjectHere(this.daemon, project);
      this.described.set(project.id, { ...about, id: project.id });
    }
    const { svc } = this;
    if (!svc || sink.isClosed()) return;
    const own = this.ownNow(svc);
    const groups = together([...own, ...this.others(svc)]);
    svc.rows.put(PROJECTS_KIND, this.nodeId(), own.map(({ nodeId: here, ...project }) => {
      const group = groups.find(({ projects }) => projects.some(({ nodeId, id }) => nodeId === here && id === project.id));
      return { ...project, keys: group ? [...new Set([...group.projects.flatMap(({ keys }) => keys), ...project.keys])].sort() : project.keys };
    }));
    this.onChanged();
  }
}
