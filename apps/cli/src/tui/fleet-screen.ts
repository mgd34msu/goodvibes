/** The agents at work, as pages of the terminal app: open the chat of one, pause or stop it, tell it something, or start another one. */
import {
  AGENT_WORDS,
  elsewhereLine,
  fleetNodeStatus,
  isNotInstalled,
  isRefused,
  isUnknownMethod,
  nameOfProgram,
  notInstalled,
  programInList,
  stateInList,
  stateWords,
  whyNotDone,
  whyNotLoaded,
} from '@goodvibes/client-runtime';
import {
  agentsInOrder,
  controlAgent,
  endedAgents,
  isOnlyWatched,
  isPlaced,
  listedAgents,
  NEW_AGENT,
  otherMachinesOf,
  startAgent,
  tellAgent,
  watchOutsideAgents,
  type ListedMachines,
  type NewAgent,
  type OtherMachine,
} from '@goodvibes/client-runtime/agents-at-work';
import { DRIVER_IDS, isAtWork, mayCall, type FleetNodeRecord } from '@goodvibes/contracts';
import { openChatOfAgent, type OpenChatActions } from './open-chat.ts';
import { askFirst } from './page-parts.ts';
import { PagesScreen, type ChangeKind, type Row, type View as PagesView } from './pages.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'agents' }
  | { readonly at: 'new' }
  | { readonly at: 'program' }
  | { readonly at: 'machine' }
  | { readonly at: 'agent' | 'stop'; readonly id: string };
type View = PagesView<unknown>;
type Actions = OpenChatActions & Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const GONE: View = { title: 'Agent', lines: [{ text: 'This agent has ended.' }], rows: [] };

class FleetScreen extends PagesScreen<Page> {
  readonly name = 'Fleet';
  private hasEnded = false;
  private hasServices = false;
  private machines: readonly OtherMachine[] = [];
  private machinesProblem: unknown;
  private draft: NewAgent = NEW_AGENT;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'agents' });
  }

  begin(agentId: string | undefined): void {
    this.show();
    if (agentId !== undefined) this.open({ at: 'agent', id: agentId });
    void this.loadMachines();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'machines') void this.loadMachines();
  }

  protected override isFilledIn({ at }: Page): boolean {
    return at === 'new' && (this.draft.title !== '' || this.draft.task !== '');
  }

  private async loadMachines(): Promise<void> {
    // A connection that may not do everything isn't told of them.
    if (this.tui.deps.sshActive || this.client.getState().rights !== undefined) return;
    try {
      this.machines = otherMachinesOf(await this.call('cluster.listNodes', {}) as ListedMachines);
      this.machinesProblem = undefined;
    } catch (err) {
      // Without the module for it there are no other machines.
      this.machinesProblem = isUnknownMethod(err) || isRefused(err, 'FORBIDDEN') ? undefined : whyNotLoaded(err);
    }
    if (!this.isOver()) this.renderNow();
  }

  private stateOf(node: FleetNodeRecord): string {
    return stateWords(fleetNodeStatus(this.client.getState(), node));
  }

  private about({ kind, driverId, hostNodeId }: FleetNodeRecord): string {
    return [
      AGENT_WORDS[kind],
      ...(driverId ? [nameOfProgram(driverId)] : []),
      ...(hostNodeId ? [`on ${this.machines.find(({ id }) => id === hostNodeId)?.name ?? 'another machine'}`] : []),
    ].join(' · ');
  }

  protected view(page: Page): View {
    if (page.at === 'agents') return this.agentsView();
    if (page.at === 'new') return this.newView();
    if (page.at === 'program') return this.programView();
    if (page.at === 'machine') return this.machineView();
    const { id } = page;
    const node = this.client.getState().fleet.find((agent) => agent.id === id);
    if (!node) return GONE;
    return page.at === 'agent' ? this.agentView(node) : askFirst({
      title: 'Stop this agent?',
      about: `"${node.label}" stops in the middle of its work.`,
      label: 'Stop it',
      back: () => this.back(),
      act: () => {
        this.back();
        this.control('stop', node, `Stopping "${node.label}"`, `"${node.label}" is stopped.`);
      },
    });
  }

  private agentsView(): View {
    const { fleet } = this.client.getState();
    const agents = agentsInOrder(listedAgents(fleet, { ended: this.hasEnded, services: this.hasServices }));
    const ended = endedAgents(fleet);
    return {
      title: '',
      lines: agents.length === 0 ? [{ text: 'No agent is at work.' }] : [],
      rows: [
        ...agents.map(({ node, depth }): Row<unknown> => ({
          id: node.id,
          label: `${'  '.repeat(Math.max(0, depth - 1))}${depth > 0 ? '↳ ' : ''}${node.label}`,
          detail: this.about(node),
          right: this.stateOf(node),
          run: () => this.open({ at: 'agent', id: node.id }),
        })),
        ...(this.tui.deps.sshActive ? [] : [{ id: 'new', label: 'New agent beside this chat', run: () => this.fillIn() }]),
        ...(ended > 0 ? [{
          id: 'ended',
          label: `Those that have ended (${ended.toLocaleString('en-US')})`,
          detail: this.hasEnded ? 'shown' : 'hidden',
          run: () => this.keepingRows(() => { this.hasEnded = !this.hasEnded; }),
        }] : []),
        ...(fleet.some(({ isBackgroundService }) => isBackgroundService) ? [{
          id: 'services',
          label: 'Background services',
          detail: this.hasServices ? 'shown' : 'hidden',
          run: () => this.keepingRows(() => { this.hasServices = !this.hasServices; }),
        }] : []),
      ],
    };
  }

  private fillIn(): void {
    this.draft = { ...NEW_AGENT, driverId: this.client.getState().defaultDriver };
    this.open({ at: 'new' });
  }

  private agentView(node: FleetNodeRecord): View {
    const { sessionId, status, label } = node;
    const elsewhere = sessionId === undefined ? undefined : elsewhereLine(this.client.getState(), sessionId);
    const mayControl = mayCall(this.client.getState().rights, 'fleet.stop') && !isOnlyWatched(node);
    return {
      title: label,
      lines: [{ text: `${this.about(node)} · ${this.stateOf(node)}` }, ...(elsewhere ? [{ text: elsewhere }] : [])],
      rows: [
        ...(sessionId === undefined || sessionId === this.tui.activeSessionId ? [] : [{ id: 'open', label: 'Open its chat', run: () => this.openChat(sessionId) }]),
        ...(status === 'running' && (sessionId !== undefined || node.hostNodeId !== undefined)
          ? [{ id: 'tell', label: 'Tell it something now', run: () => this.tell(node) }]
          : []),
        ...(status === 'running' && mayControl ? [
          { id: 'pause', label: 'Pause', decides: true, run: () => this.control('pause', node, `Pausing "${label}"`, `"${label}" is paused.`) },
        ] : []),
        ...(status === 'waiting' && mayControl ? [
          { id: 'resume', label: 'Resume', decides: true, run: () => this.control('resume', node, `Resuming "${label}"`, `"${label}" goes on.`) },
        ] : []),
        ...(isAtWork(node) && mayControl ? [{ id: 'stop', label: 'Stop', isDanger: true, run: () => this.open({ at: 'stop', id: node.id }) }] : []),
      ],
    };
  }

  private control(what: 'pause' | 'resume' | 'stop', node: FleetNodeRecord, doing: string, done: string): void {
    this.work(doing, async () => {
      await controlAgent(this.call, what, node);
      return node.hostNodeId === undefined ? done : 'The machine it works on has been told.';
    });
  }

  private openChat(sessionId: string): void {
    const { tui, actions } = this;
    actions.closeModal(null);
    void openChatOfAgent(tui, actions, sessionId, [...tui.openedFrom, tui.activeSessionId]);
  }

  private tell(node: FleetNodeRecord): void {
    this.write({
      label: `To "${node.label}"`,
      enter: 'send',
      before: '',
      problemOf: (text) => (text.trim() === '' ? 'Nothing is written yet.' : undefined),
      save: (_, text) => {
        const close = this.closeOnceTaken();
        this.attempt(async () => {
          await tellAgent(this.call, node, text.trim());
          close();
        }, `Sent to "${node.label}".`);
      },
    });
  }

  private fill(change: Partial<NewAgent>): void {
    this.draft = { ...this.draft, ...change };
  }

  private newView(): View {
    const { draft, machines, machinesProblem } = this;
    const { drivers } = this.client.getState();
    return {
      title: 'New agent beside this chat',
      lines: machinesProblem === undefined ? [] : [{ text: whyNotDone('Your other machines could not be loaded', machinesProblem), isWarning: true }],
      rows: [
        this.field({ id: 'title', label: 'Title', value: draft.title }, (title) => this.fill({ title })),
        this.field({ id: 'task', label: 'What it is to do', value: draft.task, isLong: true }, (task) => this.fill({ task })),
        {
          id: 'program', label: 'Program', detail: programInList(drivers, draft.driverId, this.mayWorkElsewhere()),
          run: () => this.openPrograms(),
        },
        ...(machines.length === 0 ? [] : [
          {
            id: 'machine', label: 'Machine', detail: machines.find(({ id }) => id === draft.machineId)?.name ?? 'no particular one',
            run: () => this.open({ at: 'machine' }, 1 + machines.findIndex(({ id }) => id === draft.machineId)),
          },
          this.field({
            id: 'needs', label: 'What its machine needs', value: draft.needs, whenEmpty: 'nothing', help: 'Such as gpu. Several are divided by commas.',
          }, (needs) => this.fill({ needs })),
          ...(isPlaced(draft) && !isNotInstalled(drivers, draft.driverId) ? [{
            id: 'here', label: 'If no such machine is free', detail: draft.canRunHere ? 'it runs here' : 'it does not start',
            run: () => this.keepingRows(() => this.fill({ canRunHere: !draft.canRunHere })),
          }] : []),
        ]),
        ...(machinesProblem === undefined ? [] : [{ id: 'again', label: 'Load the machines again', run: () => void this.loadMachines() }]),
        { id: 'start', label: 'Start it', decides: true, run: () => this.start() },
      ],
    };
  }

  private mayWorkElsewhere(): boolean {
    return this.machines.length > 0 && isPlaced(this.draft);
  }

  private openPrograms(): void {
    this.open({ at: 'program' }, DRIVER_IDS.findIndex((id) => id === this.draft.driverId));
    // What is known of them stands there already.
    void this.client.openDrivers().catch(() => {});
  }

  private programView(): View {
    const { drivers } = this.client.getState();
    const mayWorkElsewhere = this.mayWorkElsewhere();
    return {
      title: 'Program of the new agent',
      lines: [],
      rows: DRIVER_IDS.map((driverId) => {
        const isMissing = !mayWorkElsewhere && isNotInstalled(drivers, driverId);
        return {
          id: driverId,
          label: nameOfProgram(driverId),
          right: stateInList(drivers, driverId, mayWorkElsewhere),
          isMuted: isMissing,
          run: () => (isMissing ? this.say(notInstalled(driverId)) : this.choose({ driverId })),
        };
      }),
    };
  }

  private machineView(): View {
    return {
      title: 'Machine of the new agent',
      lines: [],
      rows: [
        { id: '', label: 'No particular machine', run: () => this.choose({ machineId: '' }) },
        ...this.machines.map(({ id, name, state }) => ({ id, label: name, ...(state ? { right: state } : {}), run: () => this.choose({ machineId: id }) })),
      ],
    };
  }

  private choose(change: Partial<NewAgent>): void {
    this.fill(change);
    this.back();
  }

  private start(): void {
    const { draft } = this;
    if (draft.title.trim() === '' || draft.task.trim() === '') {
      this.say('It needs a title and what it is to do.');
      return;
    }
    const { projectId, id: sessionId } = getActiveSession(this.tui);
    const back = this.backFromHere();
    this.work('Starting the new agent', async () => {
      const whyHere = await startAgent(this.client, draft, { projectId, sessionId }, this.machines.length > 0);
      back();
      return whyHere ?? 'The new agent has started.';
    });
  }
}

/** @param agentId The agent whose page is opened. */
export function openFleetScreen(tui: TuiSessionState, actions: Actions, agentId?: string): void {
  new FleetScreen(tui, actions).begin(agentId);
}

/** While the agents are on the screen, GoodVibes looks for those that were started elsewhere. */
export function watchShownAgents(tui: TuiSessionState): void {
  const { client, watchedAgents } = tui;
  const isShown = !tui.closed && (tui.fleetPaneOpen || tui.activeWorkspaceModal instanceof FleetScreen) && client.getState().rights === undefined;
  if (watchedAgents?.client === (isShown ? client : undefined)) return;
  watchedAgents?.end();
  tui.watchedAgents = isShown ? { client, end: watchOutsideAgents(client) } : undefined;
}
