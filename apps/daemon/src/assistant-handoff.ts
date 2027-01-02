/**
 * Hands work off for the assistant and its agents, into any project of the user on any of their machines. It takes a
 * machine that is on. When none of those with the project is, one is turned on, and the work waits with an entry of the
 * list until it is there. What waits is stored, so that it begins also after a restart, or on the machine that goes on
 * with the assistant.
 */
import { randomUUID } from 'node:crypto';
import { clockText, findProject, isOpenItem, projectCalled, type AssistantItem, type HandedOff, type KnownProject } from '@goodvibes/contracts';
import { orAborted } from '@goodvibes/driver-core';
import type { Assistant, Kept } from '@goodvibes/mod-assistant';
import type { DelegatedForLater, DelegateToolRequest } from '@goodvibes/tools-core';
import { isClusterNodeAwake } from './cluster-bridges.ts';
import { goesOnWith } from './interrupted-work-resume.ts';
import type { DaemonContext, SpawnDelegatedSessionResult } from './daemon-context.ts';
import { machineIdOf, machineName } from './mesh-request-client.ts';
import type { MissingWork, ProjectMachine } from './project-sync-status.ts';
import type { DaemonTurnPipeline, DelegateRequest } from './turn-pipeline.ts';

/** Work that waits for a machine. Its id is that of the entry on the list. */
const WAITS = 'waits';
/** The agents that work here for the assistant on another machine. */
const FROM_ELSEWHERE = 'agentFromElsewhere';

interface FromElsewhere {
  readonly on: string;
  /** Its session on the machine that sent it. */
  readonly agentId: string;
  /** That machine. */
  readonly sentFrom: string;
  /** The assistant has started it, and not one of its agents. */
  readonly isItsOwn: boolean;
}

interface Waiting extends Pick<DelegateToolRequest, 'title' | 'prompt' | 'driverId' | 'model'>, Omit<HandedOff, 'entry'> {
  /**
   * What the chat of its agent will be called by, so that no second one begins when GoodVibes ends at the wrong moment.
   * It never changes: two machines that can't see each other both have it begin, and by this the one that does it knows
   * that it is the same work.
   */
  readonly sessionId: string;
  /** The project's key; missing for work in the assistant's own folder. */
  readonly project?: string | undefined;
  /** The only machine that will do. */
  readonly nodeId?: string | undefined;
  /** The chat in which it was handed off. */
  readonly askedIn: string;
  /** The entry of the list is there only for this. */
  readonly isNewEntry: boolean;
}

/** An agent for work that has not begun, or has only just begun on another machine. */
export interface AgentToCome {
  /** What its chat is called by from its first moment on. */
  readonly agentId: string;
  /** The entry of the list. */
  readonly item: string;
  readonly title: string;
  /** How it stands, for the assistant. */
  readonly stand: string;
}

/** Where a piece of work can be done. */
interface Places {
  readonly project: KnownProject | undefined;
  readonly machines: readonly ProjectMachine[];
}

const list = (names: readonly string[], word = 'and'): string =>
  (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${word} ${names.at(-1)}`);
/** After everything that is done at once. */
const inAMoment = (): Promise<undefined> => new Promise((resolve) => { setTimeout(() => resolve(undefined), 0); });

export class AssistantHandoff {
  private readonly stops = new AbortController();
  private readonly stopHearing: () => void;
  /** What is being handed off right now, with its reply and those that one goes on with. */
  private readonly handing = new Map<AbortController, readonly string[]>();
  private isBeginning = false;
  private isAskedAgain = false;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'live' | 'exposure' | 'policy' | 'assistantMachines' | 'projectStands'>,
    private readonly assistant: Assistant,
    private readonly begin: DaemonTurnPipeline['spawnDelegatedSession'],
    private readonly timeZone: () => string,
  ) {
    this.stopHearing = daemon.assistantMachines.onMachineBack(() => assistant.goOn());
  }

  dispose(): void {
    this.stops.abort();
    this.stopHearing();
  }

  private isOff(): boolean {
    return this.stops.signal.aborted || this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  /** This session works for the assistant on another machine. */
  noteAgentFromElsewhere(sessionId: string, from: Omit<FromElsewhere, 'on'>): void {
    this.assistant.store.put(FROM_ELSEWHERE, sessionId, { on: this.assistant.store.origin, ...from } satisfies FromElsewhere);
    this.daemon.live.assistantAgents?.worksForOther(sessionId);
  }

  private fromElsewhere(sessionId: string): FromElsewhere | undefined {
    return this.assistant.store.get<FromElsewhere>(FROM_ELSEWHERE, sessionId);
  }

  /** The agent on another machine that is asked for in this session, or in one that started it. */
  agentElsewhere(sessionId: string): string | undefined {
    return this.fromElsewhere(this.daemon.engine.userSessionOf(sessionId))?.agentId;
  }

  /** The agent that the assistant has started on another machine and that works here in this session. */
  workerFor(sessionId: string): string | undefined {
    const from = this.fromElsewhere(sessionId);
    return from?.isItsOwn ? from.agentId : undefined;
  }

  /** The machine that has sent the agent which works here in this session. */
  sentFrom(sessionId: string): string | undefined {
    return this.fromElsewhere(sessionId)?.sentFrom;
  }

  /** The sessions here in which such agents work or have worked. */
  workers(): string[] {
    const { store } = this.assistant;
    return store.list<FromElsewhere>(FROM_ELSEWHERE).flatMap(({ id, value }) => (value.on === store.origin && value.isItsOwn ? [id] : []));
  }

  /** Whether it is the assistant itself that hands something off in this session, one of its agents, or neither. */
  whoAsks(sessionId: string): 'assistant' | 'agent' | undefined {
    const { assistant, daemon } = this;
    if (assistant.isChat(sessionId) || assistant.isLook(sessionId)) return 'assistant';
    const root = daemon.engine.userSessionOf(sessionId);
    return assistant.isChat(root) || assistant.store.get(FROM_ELSEWHERE, root) !== undefined ? 'agent' : undefined;
  }

  async handOff(req: DelegateToolRequest): Promise<SpawnDelegatedSessionResult | DelegatedForLater> {
    const { sink } = this.daemon;
    const turnId = sink.getSession(req.parentSessionId)?.activeTurnId ?? undefined;
    const replies = turnId === undefined ? [] : [...goesOnWith(sink, req.parentSessionId, turnId)];
    const own = new AbortController();
    this.handing.set(own, replies);
    try {
      return await this.handOffIn(replies, { ...req, signal: req.signal ? AbortSignal.any([own.signal, req.signal]) : own.signal });
    } finally {
      this.handing.delete(own);
    }
  }

  /** The entries of what was handed off in these replies and waits. */
  waitingFrom(ids: readonly string[]): string[] {
    return this.waiting().flatMap(({ id, value: { replies } }) => (replies.some((reply) => ids.includes(reply)) ? [id] : []));
  }

  /** Another machine has gone on with a reply of this one. What was handed off here in it, and has not begun, is handed off again there. */
  withdraw(): void {
    const { assistant } = this;
    const on = assistant.store.origin;
    for (const [own, replies] of this.handing) {
      if (this.daemon.assistantMachines.isHandedOffAgain({ on, replies })) own.abort(new Error('Another computer has gone on with this reply.'));
    }
    for (const { id, value } of this.waiting()) if (value.on === on && this.isHandedOffAgain(id, value)) this.dropWaiting(id, value);
  }

  private isHandedOffAgain(entry: string, { on, replies }: Waiting): boolean {
    return this.daemon.assistantMachines.isHandedOffAgain({ on, replies, entry });
  }

  private dropWaiting(id: string, { sessionId, isNewEntry }: Waiting): void {
    const { assistant } = this;
    const item = this.itemOf(id);
    const drop = (): void => {
      assistant.store.drop(WAITS, id);
      this.daemon.live.assistantAgents?.neverCame(sessionId);
    };
    if (!item) return drop();
    const { machine: _machine, ...entry } = item;
    assistant.keep({ ...entry, state: isNewEntry ? 'dropped' : 'open' }, drop);
  }

  private async handOffIn(replies: readonly string[], req: DelegateToolRequest & { readonly signal: AbortSignal }): Promise<SpawnDelegatedSessionResult | DelegatedForLater> {
    const { assistant, daemon } = this;
    const { project: called, item: itemId, ...asked } = req;
    const item = itemId === undefined ? undefined : assistant.itemWith(itemId);
    const parent = daemon.sink.getSession(req.parentSessionId);
    const isInOwnFolder = called === undefined && parent !== undefined && daemon.sink.getProject(parent.projectId)?.assistant === true;
    // An agent in a project that names none goes on in the same one, as every agent does.
    if (called === undefined && (!isInOwnFolder || req.targetNodeId === undefined)) {
      return this.begin({ ...asked, onSessionCreated: (id) => this.noteBegun(item, id, undefined) });
    }
    const nodeId = this.machineCalled(req.targetNodeId);
    const project = called === undefined ? undefined : projectCalled(await daemon.assistantMachines.projects(), called);
    const places = this.placesOf(project, nodeId);
    if (places.machines.length === 0) {
      throw new Error(`"${called}" is not on "${req.targetNodeId}". It is on ${list((project?.machines ?? []).map(({ name }) => name))}.`);
    }
    const signal = AbortSignal.any([this.stops.signal, req.signal]);
    const place = await this.choose(places.machines, signal);
    if (!place) return this.wait(req, replies, item, places, nodeId);
    const missing = await this.missingAt(place, project, signal);
    signal.throwIfAborted();
    this.asItIsNow(item);
    const result = await this.beginAt(asked, place, places, (id) => this.noteBegun(item, id, project?.key));
    return { ...result, summary: [result.summary, this.whereText(place, project), ...missing.map((work) => this.missingText(work, place))].join(' ') };
  }

  /** The entry whose work is being handed off, with what the user has changed in it while a machine was looked for. */
  private asItIsNow(before: AssistantItem | undefined): AssistantItem | undefined {
    const now = before && this.assistant.itemWith(before.id);
    if (now && isOpenItem(before) && !isOpenItem(now)) throw new Error(`The state of "${now.title}" was set to \`${now.state}\` meanwhile, so nothing was handed off.`);
    return now;
  }

  // ---------------------------------------------------------------------------
  // Where it is done
  // ---------------------------------------------------------------------------

  private machineCalled(named: string | undefined): string | undefined {
    const { clusterService } = this.daemon.live;
    if (!named) return undefined;
    const nodeId = clusterService && machineIdOf(clusterService, named);
    const isKnown = clusterService?.coordinator.listNodes().some(({ id }) => id === nodeId) === true;
    if (nodeId && isKnown) return nodeId;
    const names = clusterService?.coordinator.listNodes().map(({ label }) => label) ?? [];
    throw new Error(`There is no machine "${named}" in the group.${names.length > 0 ? ` There are ${list(names)}.` : ''}`);
  }

  /** The machines that have the project, or with `nodeId` that one. The assistant's own folder is on all of them. */
  private placesOf(project: KnownProject | undefined, nodeId: string | undefined): Places {
    if (project) return { project, machines: project.machines.filter((machine) => nodeId === undefined || machine.nodeId === nodeId) };
    const svc = this.daemon.live.clusterService;
    const projectId = this.assistant.chat?.projectId;
    if (nodeId === undefined || !svc || projectId === undefined) return { project, machines: [] };
    const lastOnAt = svc.known.lastOnAt(nodeId);
    return {
      project,
      machines: [{
        nodeId, name: machineName(svc, nodeId), isThisOne: nodeId === svc.group.nodeId, isOn: svc.known.isUp(nodeId), projectId,
        ...(lastOnAt === undefined ? {} : { lastOnAt }),
      }],
    };
  }

  /** One that can begin right now. This one, unless only another one has the work that was done last. */
  private async choose(machines: readonly ProjectMachine[], signal: AbortSignal): Promise<ProjectMachine | undefined> {
    const { projectStands } = this.daemon;
    const svc = this.daemon.live.clusterService;
    const canBegin = ({ nodeId, isThisOne }: ProjectMachine): boolean => isThisOne || svc?.isPeerReachableOnMesh(nodeId) === true;
    // One whose link was just lost, or is still being made after a start, may be there in a moment.
    if (svc && !machines.some(canBegin)) {
      await orAborted(Promise.all(machines.map(({ nodeId }) => svc.lookForPeer(nodeId))), signal);
      // Another machine can have gone on with this reply meanwhile, and have begun the same.
      await orAborted(this.daemon.assistantMachines.hearOthers(), signal);
    }
    const reachable = machines.filter(canBegin);
    const nodes = svc?.coordinator.listNodes() ?? [];
    const takeWork = reachable.filter(({ nodeId, isThisOne }) => isThisOne || nodes.some((node) => node.id === nodeId && isClusterNodeAwake(node)));
    const ready = takeWork.length > 0 ? takeWork : reachable;
    if (ready.length < 2) return ready[0];
    const here = ready.find(({ isThisOne }) => isThisOne);
    const others = ready.filter(({ isThisOne }) => !isThisOne);
    if (here) {
      const own = await projectStands.standOf(here);
      if (own && (own.branches.length > 0 || own.files > 0)) return here;
      const missing = await projectStands.missingOn(here, others, signal);
      return missing.length === 0 ? here : this.lastWorkedOn(missing.map(({ machine }) => machine), signal);
    }
    return this.lastWorkedOn(others, signal);
  }

  /** The one on which somebody has worked last without giving it to the others. */
  private async lastWorkedOn(machines: readonly ProjectMachine[], signal: AbortSignal): Promise<ProjectMachine | undefined> {
    const all = await Promise.all(machines.map(async (machine) => {
      const stand = await this.daemon.projectStands.standOf(machine, signal);
      return { machine, at: Math.max(0, ...(stand?.branches.map(({ at }) => at) ?? [])), files: stand?.files ?? 0 };
    }));
    // Files that are in no commit are what somebody works on right now.
    return all.sort((a, b) => Number(b.files > 0) - Number(a.files > 0) || b.at - a.at || (b.machine.lastOnAt ?? 0) - (a.machine.lastOnAt ?? 0))[0]?.machine;
  }

  private missingAt(place: ProjectMachine, project: KnownProject | undefined, signal: AbortSignal): Promise<MissingWork[]> {
    const others = project?.machines.filter(({ nodeId }) => nodeId !== place.nodeId) ?? [];
    return others.length === 0 ? Promise.resolve([]) : this.daemon.projectStands.missingOn(place, others, signal);
  }

  private whereText({ name, isThisOne }: ProjectMachine, project: KnownProject | undefined): string {
    const where = isThisOne ? (project && project.machines.length > 1 ? ' on this machine' : '') : ` on ${name}`;
    return `(It works in ${project ? `"${project.name}"` : 'the assistant\'s folder'}${where}.)`;
  }

  private missingText({ machine, branches, files }: MissingWork, place: ProjectMachine): string {
    const shown = branches.slice(0, 5).map((name) => `"${name}"`);
    const more = branches.length > shown.length ? [`${branches.length - shown.length} more`] : [];
    const what = [
      ...(branches.length > 0 ? [`commits that were never pushed on the ${branches.length === 1 ? 'branch' : 'branches'} ${list([...shown, ...more])}`] : []),
      ...(files > 0 ? [files === 1 ? '1 changed file that is in no commit' : `${files} changed files that are in no commit`] : []),
    ];
    return [`${machine.name} has work in this project that ${place.isThisOne ? 'this machine' : place.name} lacks: ${list(what)}.`, this.lastOnText(machine)].filter(Boolean).join(' ');
  }

  private readonly lastOnText = ({ name, isOn, lastOnAt }: ProjectMachine): string =>
    (isOn ? '' : `${name} is off${lastOnAt === undefined ? '' : `, and was last on at ${clockText(lastOnAt, this.timeZone())}`}.`);

  // ---------------------------------------------------------------------------
  // How it begins
  // ---------------------------------------------------------------------------

  private beginAt(req: DelegateRequest, place: ProjectMachine, { project }: Places, onSessionCreated: (sessionId: string) => void): Promise<SpawnDelegatedSessionResult> {
    const { targetNodeId: _target, placement: _placement, ...rest } = req;
    if (place.isThisOne) return this.begin({ ...rest, projectId: place.projectId, onSessionCreated });
    // Its chat here belongs to the same project, or to the assistant when that is only there.
    const projectId = project?.machines.find(({ isThisOne }) => isThisOne)?.projectId ?? this.assistant.chat?.projectId;
    return this.begin({ ...rest, projectId, targetNodeId: place.nodeId, projectIdThere: place.projectId, onSessionCreated });
  }

  /** The entry shows who works on it. One that was settled in this moment stays so. */
  private noteBegun(item: AssistantItem | undefined, agentSessionId: string, project: string | undefined, also?: () => void): void {
    if (!item) return;
    const { machine: _machine, ...now } = this.assistant.itemWith(item.id);
    const state = isOpenItem(item) && !isOpenItem(now) ? now.state : 'working';
    this.assistant.keep({ ...now, state, agentSessionId, ...(project !== undefined ? { project } : {}) }, also);
  }

  // ---------------------------------------------------------------------------
  // What waits
  // ---------------------------------------------------------------------------

  private async wait(
    req: DelegateToolRequest & { readonly signal: AbortSignal }, replies: readonly string[], asked: AssistantItem | undefined, { project, machines }: Places,
    nodeId: string | undefined,
  ): Promise<DelegatedForLater> {
    const { assistant } = this;
    const problems: string[] = [];
    const inOrder = await this.byLastWork(machines);
    let called: ProjectMachine | undefined;
    // One that is on lacks only a link to this machine. Another one that is off is of no more use than that one.
    for (const machine of inOrder.some(({ isOn }) => isOn) ? [] : inOrder) {
      const why = await this.call(machine, () => this.waitingFor(machine.nodeId));
      if (why === undefined) {
        called = machine;
        break;
      }
      problems.push(why);
    }
    req.signal.throwIfAborted();
    const before = this.asItIsNow(asked);
    const unlinked = inOrder.find(({ isOn }) => isOn);
    const awaited = called ?? unlinked ?? inOrder[0]!;
    const { agentSessionId: _agent, ...item } = before ?? { ...assistant.newItem(), title: req.title, about: { source: 'chat' as const } };
    const belongsTo = project ? { project: project.key } : {};
    assistant.keep({ ...item, state: 'waiting', machine: { nodeId: awaited.nodeId, name: awaited.name }, ...belongsTo }, () => {
      if (!before && req.parentSessionId !== undefined) assistant.noteWrittenIn(req.parentSessionId, item.id);
      assistant.store.put(WAITS, item.id, {
        sessionId: randomUUID(), ...belongsTo, ...(nodeId !== undefined ? { nodeId } : {}),
        title: req.title, prompt: req.prompt, driverId: req.driverId, model: req.model, askedIn: req.parentSessionId,
        on: assistant.store.origin, replies, isNewEntry: before === undefined,
      } satisfies Waiting);
    });
    const names = machines.map(({ name }) => name);
    return {
      notYet: [
        'This has not begun yet.',
        ...(project ? [`"${project.name}" is only on ${list(names)}.`] : []),
        ...machines.map(this.lastOnText).filter(Boolean),
        ...problems,
        unlinked ? `${unlinked.name} is on, but this machine can't reach it right now.`
          : called ? `${called.name} was sent the signal that turns it on over the network. You are told if it doesn't come.` : `Somebody has to turn on ${list(names, 'or')}.`,
        `The work begins by itself as soon as ${list(names, 'or')} can be reached. It stands on the list as [${item.id}], and with this ID \`delegate_manage\` tells the agent more or stops it.`,
      ].join(' '),
      summary: `Waits for ${list(names, 'or')}`,
    };
  }

  private async byLastWork(machines: readonly ProjectMachine[]): Promise<ProjectMachine[]> {
    const first = machines.length > 1 ? await this.lastWorkedOn(machines, this.stops.signal) : undefined;
    return first ? [first, ...machines.filter((machine) => machine !== first)] : [...machines];
  }

  /**
   * One of the assistant's agents has more to do on a machine that can't be reached, which is turned on for that. Gives why
   * that can't be done, and doesn't wait until it is there. `isWaiting` says whether it still waits for it.
   */
  async callFor(machine: Pick<ProjectMachine, 'nodeId' | 'name'>, title: string, isWaiting: () => boolean): Promise<string | undefined> {
    if (this.daemon.live.clusterService?.known.isUp(machine.nodeId)) return `${machine.name} is on, but this machine can't reach it right now.`;
    return this.call(machine, () => (isWaiting() ? [`more work for the agent "${title}"`] : []));
  }

  private waitingFor(nodeId: string): readonly string[] {
    return this.waiting().flatMap(({ id }) => {
      const item = this.itemOf(id);
      return item?.machine?.nodeId === nodeId ? [`"${item.title}" [${id}]`] : [];
    });
  }

  /** Turns a machine on. Gives why that can't be done, and doesn't wait until it is there. `waiting` names what waits for it. */
  private async call({ nodeId, name }: Pick<ProjectMachine, 'nodeId' | 'name'>, waitingNow: () => readonly string[]): Promise<string | undefined> {
    const { assistant } = this;
    const answer = this.daemon.assistantMachines.wake(nodeId, this.stops.signal);
    void answer.then(({ is }) => {
      if (is !== 'called' || this.isOff()) return;
      const waiting = waitingNow();
      if (waiting.length === 0) return;
      assistant.happened(`wake:${nodeId}:${randomUUID()}`, [
        `${name} was sent the signal that turns it on, and hasn't come. The user has to turn it on.`,
        `Until then this waits: ${waiting.join(', ')}. It begins by itself.`,
      ].join('\n'), { source: 'agent', text: `${name} did not turn on`, needsUser: true });
    }).catch(() => {});
    const first = await Promise.race([answer, inAMoment()]);
    return first?.is === 'unreachable' ? first.why : undefined;
  }

  private waiting(): Kept<Waiting>[] {
    return this.assistant.store.list<Waiting>(WAITS);
  }

  /** The agents for all work that waits. */
  toCome(): AgentToCome[] {
    return this.waiting().flatMap(({ id, value: { sessionId: agentId, title } }) => {
      const item = this.isToStop(agentId) ? undefined : this.itemOf(id);
      const on = item?.machine?.name ?? 'its computer';
      return item ? [{ agentId, item: id, title, stand: `It has not begun. It waits until ${on} can be reached, and then begins by itself.` }] : [];
    });
  }

  /** One of these, or one that has just begun and of which nothing is known here yet. */
  oneToCome(agentId: string): AgentToCome | undefined {
    const item = this.assistant.openItems().find(({ agentSessionId }) => agentSessionId === agentId);
    return this.toCome().find((one) => one.agentId === agentId)
      ?? (item && { agentId, item: item.id, title: item.title, stand: 'It is just beginning.' });
  }

  /** The agent for the work of an entry of the list. */
  agentOf(itemId: string): string | undefined {
    return this.assistant.store.get<Waiting>(WAITS, itemId)?.sessionId ?? this.assistant.openItems().find(({ id }) => id === itemId)?.agentSessionId;
  }

  /** Whether an entry of the list is for this agent. */
  isExpected(agentId: string): boolean {
    return this.waiting().some(({ value }) => value.sessionId === agentId) || this.assistant.openItems().some(({ agentSessionId }) => agentSessionId === agentId);
  }

  private isToStop(agentId: string): boolean {
    return this.daemon.live.assistantAgents?.isToStop(agentId) === true;
  }

  /** The entry, as long as its work is to wait: the user or the assistant can have settled it or taken it up themselves. */
  private itemOf(id: string): AssistantItem | undefined {
    return this.assistant.openItems().find((item) => item.id === id && item.state === 'waiting');
  }

  /** Begins what waited for a machine that is on now. */
  beginWaiting(): void {
    if (this.isBeginning) {
      this.isAskedAgain = true;
      return;
    }
    if (this.isOff() || this.waiting().length === 0) return;
    this.isBeginning = true;
    this.isAskedAgain = false;
    void this.beginAll().catch((err: unknown) => {
      if (!this.isOff()) console.error(`[goodvibes-daemon] Work that waits for another machine could not be looked at: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => {
      this.isBeginning = false;
      if (this.isAskedAgain) this.beginWaiting();
    });
  }

  private async beginAll(): Promise<void> {
    for (const { id, value } of this.waiting()) {
      if (this.isOff() || !this.daemon.assistantMachines.isHere()) return;
      const item = this.itemOf(id);
      if (!item) {
        this.assistant.store.drop(WAITS, id);
        continue;
      }
      // GoodVibes ended when it had just begun.
      if (this.daemon.sink.getSession(value.sessionId)) {
        this.settle(item, value);
        continue;
      }
      if (this.isToStop(value.sessionId)) {
        const { machine: _machine, ...open } = item;
        this.assistant.keep({ ...open, state: 'open' }, () => {
          this.assistant.store.drop(WAITS, id);
          this.daemon.live.assistantAgents?.neverCame(value.sessionId);
        });
        continue;
      }
      await this.beginOne(item, value);
    }
  }

  private settle(item: AssistantItem, { sessionId, project }: Waiting): void {
    this.noteBegun(item, sessionId, project, () => this.assistant.store.drop(WAITS, item.id));
  }

  private async beginOne(item: AssistantItem, waiting: Waiting): Promise<void> {
    const { assistant, daemon } = this;
    const { chat } = assistant;
    if (!chat) return;
    const project = waiting.project === undefined ? undefined : findProject(await daemon.assistantMachines.projects(), waiting.project);
    // After a start the other machines are only known once there is a link to one of them.
    if (waiting.project !== undefined && !project) return;
    const places = this.placesOf(project, waiting.nodeId);
    const place = await this.choose(places.machines, this.stops.signal);
    // A machine that is back can have begun this meanwhile, or have handed it off in a reply that goes on in another way here.
    if (place) await daemon.assistantMachines.hearOthers();
    if (!place || this.isOff() || !this.itemOf(item.id) || this.isToStop(waiting.sessionId)) return;
    if (this.isHandedOffAgain(item.id, waiting)) return this.dropWaiting(item.id, waiting);
    try {
      await this.beginAt({
        parentSessionId: chat.sessionId, title: waiting.title, prompt: waiting.prompt, driverId: waiting.driverId, model: waiting.model,
        session: { id: waiting.sessionId, options: undefined, acpAgentId: undefined }, signal: this.stops.signal,
      }, place, places, (sessionId) => {
        daemon.exposure.inherit(waiting.askedIn, sessionId);
        daemon.policy.taintLedger.inherit(waiting.askedIn, sessionId);
        this.settle(item, waiting);
      });
    } catch (err) {
      if (this.isOff()) return;
      // Its agent is there, and its end is told as that of every agent.
      if (daemon.sink.getSession(waiting.sessionId)) return;
      const now = assistant.openItems().find(({ id, state, agentSessionId }) => id === item.id && (state === 'waiting' || agentSessionId === waiting.sessionId));
      // The user or the assistant has settled it or taken it up themselves meanwhile.
      if (!now) {
        assistant.store.drop(WAITS, item.id);
        return;
      }
      const { agentSessionId: _agent, machine: _machine, ...left } = now;
      if (place.isThisOne || daemon.live.clusterService?.isPeerReachableOnMesh(place.nodeId) === true) {
        this.giveUp(left, waiting, err instanceof Error ? err.message : String(err), place.name);
        return;
      }
      // The machine has gone again, so it goes on waiting.
      assistant.keep({ ...left, state: 'waiting', ...(item.machine ? { machine: item.machine } : {}) }, () => assistant.store.put(WAITS, item.id, waiting));
    }
  }

  private giveUp(item: AssistantItem, waiting: Waiting, why: string, where: string): void {
    const { assistant } = this;
    assistant.keep({ ...item, state: 'open' }, () => assistant.store.drop(WAITS, item.id));
    assistant.happened(`waited:${item.id}:${waiting.sessionId}`, [
      `The work "${waiting.title}", which waited for a machine to be on, could not begin on ${where}: ${why}`,
      `It stands on your list as [${item.id}], and nobody works on it now.`,
    ].join('\n'), { source: 'agent', title: item.title, text: `"${waiting.title}" could not begin` });
  }
}
