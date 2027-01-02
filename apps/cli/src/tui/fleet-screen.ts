/** The agents at work, as pages of the terminal app: open the chat of one, pause or stop it, tell it something, or start another one. */
import {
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
import { agentWithCopy, BRING_IN, BRING_IN_WORDS, bringIn, type WhoseFiles } from '@goodvibes/client-runtime/agent-copies';
import {
  aboutAgent,
  AGENT_MODEL_WORDS,
  agentModelName,
  agentsInOrder,
  controlAgent,
  endedAgents,
  isOnlyWatched,
  isPlaced,
  listedAgents,
  modelOfNewAgent,
  NEW_AGENT,
  otherMachinesOf,
  readAgentModels,
  startAgent,
  tellAgent,
  watchOutsideAgents,
  type ListedMachines,
  type NewAgent,
  type OtherMachine,
} from '@goodvibes/client-runtime/agent-list';
import { DRIVER_IDS, isAtWork, mayCall, type DriverId, type FleetNodeRecord, type ListedAgentModel } from '@goodvibes/contracts';
import { ModelPages } from './model-page.ts';
import { openChatOfAgent, type OpenChatActions } from './open-chat.ts';
import { askFirst, foundRows, headed } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row, type View as PagesView } from './pages.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'agents' }
  | { readonly at: 'new' }
  | { readonly at: 'program' }
  | { readonly at: 'model' }
  | { readonly at: 'machine' }
  | { readonly at: 'agent' | 'stop'; readonly id: string }
  /** Whose files count of those that the project and this agent have both changed. */
  | { readonly at: 'whose'; readonly id: string; readonly text: string };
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
  private agentModels: readonly ListedAgentModel[] = [];
  /** Program or model of the new agent was chosen on its form. */
  private isModelChosen = false;
  private readonly toChoose = new ModelPages(this.call, (change) => this.keepingRows(change));

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'agents' });
  }

  begin(agentId: string | undefined): void {
    this.show();
    if (agentId !== undefined) this.open({ at: 'agent', id: agentId });
    void this.loadMachines();
    void this.loadAgentModels();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'machines') void this.loadMachines();
    if (kind === undefined || kind === 'agentModels') void this.loadAgentModels();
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

  private async loadAgentModels(): Promise<void> {
    if (this.tui.deps.sshActive) return;
    // Without them the form begins as new chats do
    const agentModels = await readAgentModels(this.call).catch(() => undefined);
    if (!agentModels) return;
    this.keepingRows(() => {
      this.agentModels = agentModels;
      if (!this.isModelChosen) this.fill(this.usualModel());
    });
  }

  private usualModel(chosen?: DriverId): Pick<NewAgent, 'driverId' | 'model'> {
    return modelOfNewAgent(this.agentModels, this.client.getState().defaultDriver, chosen);
  }

  private stateOf(node: FleetNodeRecord): string {
    return stateWords(fleetNodeStatus(this.client.getState(), node));
  }

  private about(node: FleetNodeRecord): string {
    const { hostNodeId } = node;
    return [
      aboutAgent(this.client.getState(), node),
      ...(hostNodeId ? [`on ${this.machines.find(({ id }) => id === hostNodeId)?.name ?? 'another machine'}`] : []),
    ].join(' · ');
  }

  protected view(page: Page): View {
    if (page.at === 'agents') return this.agentsView();
    if (page.at === 'new') return this.newView();
    if (page.at === 'program') return this.programView();
    if (page.at === 'model') return this.modelView();
    if (page.at === 'machine') return this.machineView();
    const { id } = page;
    const node = this.client.getState().fleet.find((agent) => agent.id === id);
    if (!node) return GONE;
    if (page.at === 'whose') return this.whoseView(node, page.text);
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
    this.isModelChosen = false;
    this.draft = { ...NEW_AGENT, ...this.usualModel() };
    this.open({ at: 'new' });
  }

  private agentView(node: FleetNodeRecord): View {
    const { sessionId, status, label } = node;
    const elsewhere = sessionId === undefined ? undefined : elsewhereLine(this.client.getState(), sessionId);
    const { rights, sessions } = this.client.getState();
    const mayControl = mayCall(rights, 'fleet.stop') && !isOnlyWatched(node);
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
        ...(mayCall(rights, BRING_IN) && agentWithCopy(sessions, node) ? [
          { id: 'bring', label: BRING_IN_WORDS.label, detail: 'It works in a copy of the project', decides: true, run: () => this.bring(node) },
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

  private whoseView(node: FleetNodeRecord, text: string): View {
    return {
      title: `The work of "${node.label}"`,
      lines: [{ text }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        ...(['project', 'agent'] as const).map((whose) => ({
          id: whose,
          label: BRING_IN_WORDS[whose],
          decides: true,
          run: () => {
            this.back();
            this.bring(node, whose);
          },
        })),
      ],
    };
  }

  private bring(node: FleetNodeRecord, whose?: WhoseFiles): void {
    const { id, sessionId, label } = node;
    if (sessionId === undefined) return;
    this.work(`${BRING_IN_WORDS.doing} from "${label}"`, async () => {
      const { ok, text, conflicts } = await bringIn(this.call, sessionId, whose);
      if (ok) return text;
      const { page } = this;
      if (conflicts.length === 0 || this.isOver() || page.at !== 'agent' || page.id !== id) return { said: text, isPartly: true };
      this.open({ at: 'whose', id, text });
      return { said: `Nothing was brought in from "${label}".`, isPartly: true };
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
        {
          id: 'model', label: 'Model', detail: this.modelName(draft),
          run: () => {
            this.open({ at: 'model' });
            // Each ACP agent has models of its own
            if (draft.driverId !== 'acp') void this.toChoose.load({ driverId: draft.driverId });
          },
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
          run: () => (isMissing ? this.say(notInstalled(driverId)) : this.chooseModel(this.usualModel(driverId))),
        };
      }),
    };
  }

  private modelName({ driverId, model }: Pick<NewAgent, 'driverId' | 'model'>): string {
    if (model === undefined) return AGENT_MODEL_WORDS.usual;
    const listed = this.agentModels.find((one) => one.driverId === driverId && one.model === model);
    return listed ? agentModelName(listed) : this.toChoose.nameOf({ driverId }, model);
  }

  private modelView(): View {
    const { driverId, model: chosen } = this.draft;
    const { search } = this.screen;
    const choose = (model: string | undefined): void => this.chooseModel({ driverId, model });
    const all = this.toChoose.view({ program: { driverId }, title: 'Model of the new agent', search, unset: AGENT_MODEL_WORDS.usual, chosen, choose });
    const forAgents = this.agentModels.flatMap((entry): Row<unknown>[] => (entry.driverId !== driverId || entry.model === undefined ? [] : [{
      id: `model:${entry.model}`,
      label: agentModelName(entry),
      detail: entry.note,
      right: entry.model === chosen ? '✓' : entry.canBeUsed ? undefined : AGENT_MODEL_WORDS.notHere,
      run: () => choose(entry.model),
    }]));
    const others = all.rows.filter(({ id }) => !forAgents.some((row) => row.id === id));
    return {
      ...all,
      ...(driverId === 'acp' ? { lines: [], search: undefined } : {}),
      rows: [...headed(AGENT_MODEL_WORDS.title, foundRows(forAgents, search)), ...(forAgents.length > 0 ? headed('Others', others) : others)],
    };
  }

  private chooseModel(change: Pick<NewAgent, 'driverId' | 'model'>): void {
    this.isModelChosen = true;
    this.choose({ driverId: change.driverId, model: change.model });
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
