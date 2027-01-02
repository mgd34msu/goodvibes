/** The user's machines as a group, as pages of the terminal app: which there are, letting one in, connecting it or taking it out. */
import {
  ABOUT_ACCESS_TOKEN,
  aboutAnswer,
  aboutNoGroup,
  aboutOlder,
  aboutOlderMember,
  aboutOlderNewMachine,
  aboutRemovingMachine,
  answerRequest,
  changeTakesWork,
  clockOffLine,
  clockOffText,
  connectMachine,
  createMachineGroup,
  disconnectedThereLine,
  disconnectMachine,
  enterByHand,
  enteredByHand,
  joinGroupOf,
  joinWithAnswer,
  leaveMachineGroup,
  letMachineIn,
  letOthersReach,
  LONGEST_GROUP_NAME,
  LONGEST_MACHINE_NAME,
  MACHINE_GROUP_MODULE,
  MACHINE_GROUP_WORDS as WORDS,
  machineLine,
  makeNewJoinKey,
  newNameFor,
  projectsOf,
  readGroupOfAnother,
  readMachines,
  removeEnteredByHand,
  removeMachine,
  renameMachine,
  renameMachineGroup,
  requestToJoin,
  stopBeingReachable,
  storeAccessToken,
  tokenFieldOf,
  tokenLine,
  turnOnMachine,
  typedPort,
  unreachableLine,
  wakeOf,
  whyNotDone,
  whyNotLoaded,
  worksHereLine,
  type GroupMachine,
  type MachineGroup,
  type Machines,
  type ProgramRpcCall,
  type TypedComputer,
  type WorkingMachine,
} from '@goodvibes/client-runtime';
import { typedSecret, unrefTimer } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { copyNotice, failedNotice } from './modals/notice.ts';
import type { PageLine } from './modals/pages.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { copyToClipboard } from './selection-clipboard.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'group' | 'reachable' | 'key' | 'join' | 'request' | 'letIn' | 'answer' | 'newKey' | 'leave' | 'byHand' }
  | { readonly at: 'machine' | 'projects' | 'remove'; readonly id: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

/** Another machine this terminal knows, and what it says about its group. */
interface OtherMachine {
  readonly id: string;
  readonly name: string;
  readonly call: ProgramRpcCall;
  readonly group?: MachineGroup | 'off' | undefined;
  readonly problem?: string | undefined;
}

const NO_COMPUTER: TypedComputer = { name: '', address: '', abilities: '' };
/** An older service doesn't tell when something about the group changes, so it is read again after this time. */
const OLDER_READ_MS = 5_000;

const headed = (heading: string, rows: readonly Row[]): Row[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));
const onOrOff = (isOn: boolean): string => (isOn ? 'on' : 'off');
const problemOfGroupName = (text: string): string | undefined =>
  (!text.trim() ? 'Enter a name for the group.' : text.trim().length > LONGEST_GROUP_NAME ? `At most ${LONGEST_GROUP_NAME} characters.` : undefined);

class MachineScreen extends PagesScreen<Page> {
  readonly name = 'Your Machines';
  private machines: Machines | undefined;
  private problem: string | undefined;
  /** Why the port that was asked for can't be used. */
  private refusal: string | undefined;
  /** The port that was typed while the others can't reach this machine. */
  private port: number | undefined;
  private others: readonly OtherMachine[] = [];
  /** The one that was just made; the service doesn't show it again. */
  private newKey: { readonly text: string } | undefined;
  private typedKey = '';
  private ownRequest: { readonly text: string } | undefined;
  private typedRequest = '';
  private typedAnswer = '';
  private made: { readonly text: string; readonly machine: string } | undefined;
  /** What is typed about a computer that isn't in the group. */
  private typedComputer = NO_COMPUTER;
  /** Those that are being turned on. That takes minutes, so nothing else waits for it. */
  private readonly waking = new Set<string>();
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'group' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    clearTimeout(this.timer);
    this.actions.closeModal(null);
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'byHand' && Object.values(this.typedComputer).some(Boolean);
  }

  protected override drop(page: Page): void {
    if (page.at === 'byHand') this.typedComputer = NO_COMPUTER;
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined && kind !== 'machines') return;
    void this.load();
    if (this.screen.path.some(({ page }) => page.at === 'join' || page.at === 'letIn')) void this.askOthers();
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const machines = await withModule(this.tui, MACHINE_GROUP_MODULE, () => readMachines(this.call));
      put(() => {
        this.machines = machines;
        this.problem = undefined;
      });
    } catch (err) {
      put(() => { this.problem = whyNotLoaded(err); });
    }
    if (turn !== this.turn || !this.machines?.group.isOlder) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (!this.isOver()) void this.load(); }, OLDER_READ_MS);
    unrefTimer(this.timer);
  }

  /** Asks the other machines of this terminal, for those that can be let in or joined without copying anything. */
  private async askOthers(): Promise<void> {
    const { listHosts, usageMachines, getActiveHostSummary } = this.tui.deps;
    await listHosts?.().catch(() => undefined);
    const here = getActiveHostSummary?.()?.id;
    this.keepingRows(() => {
      // What one of them said before stays until it has answered again.
      const said = new Map(this.others.map(({ id, group, problem }) => [id, { group, problem }]));
      this.others = (usageMachines?.() ?? []).flatMap(({ id, name, client, isReachable }): OtherMachine[] =>
        isReachable && id !== here && client !== this.client ? [{ id, name, call: (method, params, options) => client.call(method, params, options), ...said.get(id) }] : []);
    });
    for (const { id, name, call } of this.others) {
      const put = ({ group, problem }: Pick<OtherMachine, 'group' | 'problem'>): void => this.keepingRows(() => {
        this.others = this.others.map((other) => (other.id === id ? { id, name, call, group, problem } : other));
      });
      readGroupOfAnother(call).then((group) => put({ group }), (err: unknown) => put({ problem: whyNotLoaded(err) }));
    }
  }

  /** Does something with the group, says what came of it and shows the group as it is then. `pages`: those that are over once it is done. */
  private change(doing: string, act: () => Promise<string>, pages = 0): void {
    const back = this.backFromHere(pages);
    this.work(doing, async () => {
      try {
        const said = await act();
        back();
        return said;
      } finally {
        void this.load();
      }
    });
  }

  protected view(page: Page): View {
    const { group } = this.machines ?? {};
    switch (page.at) {
      case 'group': return this.groupView();
      case 'key': return this.keyView();
      case 'request': return this.textView(WORDS.request, WORDS.aboutRequest, this.ownRequest, 'the request');
      case 'answer': return this.textView(WORDS.answer, aboutAnswer(this.made?.machine ?? ''), this.made, 'the answer');
      case 'join': return this.joinView();
      case 'letIn': return this.letInView();
      case 'byHand': return this.byHandView();
      case 'reachable': return this.reachableView(group);
      case 'newKey': return this.question('Make a new join key?', WORDS.aboutNewKey, 'Make it', 'Making a new join key', async () => {
        const { joinKey, said } = await makeNewJoinKey(this.call);
        this.showKey(joinKey);
        return said;
      });
      case 'leave': return this.question('Leave this group?', WORDS.aboutLeaving, 'Leave the group', 'Leaving the group', async () => {
        const said = await leaveMachineGroup(this.call);
        this.newKey = undefined;
        return said;
      }, 1);
      case 'machine':
      case 'projects':
      case 'remove': {
        const { machines } = this;
        const machine = group?.machines.find(({ id }) => id === page.id);
        if (!machines || !machine) return { title: 'Machine', lines: [{ text: 'This machine is not in the group any more.', isWarning: true }], rows: [] };
        if (page.at === 'projects') {
          return { title: `Projects on "${machine.name}"`, lines: [], rows: projectsOf(machines, machine).map((label, at) => ({ id: `${at}`, label })) };
        }
        return page.at === 'machine' ? this.machineView(machines, machine) : this.question(
          `Remove "${machine.name}" from the group?`, aboutRemovingMachine(machine.name), 'Remove', `Removing "${machine.name}"`,
          () => removeMachine(this.call, machine), 2,
        );
      }
    }
  }

  private question(title: string, about: string, label: string, doing: string, act: () => Promise<string>, pages = 0): View {
    return {
      title,
      lines: [{ text: about }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        { id: 'do', label, isDanger: true, decides: true, run: () => this.change(doing, act, pages) },
      ],
    };
  }

  private groupView(): View {
    const { machines, problem } = this;
    const again: Row[] = problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }];
    const said = problem === undefined ? [] : [{ text: whyNotDone('This could not be loaded', problem), isWarning: true }];
    if (!machines) return { title: '', lines: problem === undefined ? [{ text: 'Loading…' }] : said, rows: again };
    const { group } = machines;
    const strangers = enteredByHand(machines).flatMap((stranger): Row[] => [
      { id: `token:${stranger.id}`, label: `${tokenFieldOf(stranger)}…`, detail: tokenLine(stranger), run: () => this.enterToken(stranger) },
      {
        id: `stranger:${stranger.id}`,
        label: `Remove "${stranger.label}" from the list`,
        isDanger: true,
        decides: true,
        run: () => this.change(`Removing "${stranger.label}"`, () => removeEnteredByHand(this.call, stranger)),
      },
    ]);
    const byHand = headed(WORDS.enteredByHand, [...strangers, { id: 'byHand', label: WORDS.enterByHand, run: () => this.open({ at: 'byHand' }) }]);
    const unreachable = unreachableLine(machines);
    const lines = [
      ...said,
      { text: group.name === undefined ? aboutNoGroup(group) : `Your group "${group.name}".`, isWarning: group.removedFrom !== undefined && group.name === undefined },
      { text: WORDS.about },
      ...(group.isOlder ? [{ text: aboutOlder(group), isWarning: true }] : []),
      ...(unreachable === undefined ? [] : [{ text: unreachable, isWarning: true }]),
      ...(group.name !== undefined && group.reachable.problem !== undefined ? [{ text: group.reachable.problem, isWarning: true }] : []),
      ...(strangers.length > 0 ? [{ text: `${WORDS.enteredByHand} stand at the end. ${WORDS.aboutEnteredByHand}` }] : []),
    ];
    if (group.name === undefined) {
      return {
        title: '',
        lines,
        rows: [
          ...again,
          { id: 'create', label: WORDS.create, run: () => this.create() },
          ...(group.isOlder ? [] : [{ id: 'join', label: WORDS.join, run: () => this.openForOthers({ at: 'join' }) }]),
          ...byHand,
        ],
      };
    }
    const { isOn, port, problem: why } = group.reachable;
    return {
      title: '',
      lines,
      rows: [
        ...again,
        ...headed('Machines', group.machines.map((machine) => ({
          id: `machine:${machine.id}`,
          label: machine.name,
          detail: [
            this.waking.has(machine.id) ? 'waking…' : machineLine(machines, machine, this.client.serviceNow()),
            clockOffText(this.workerOf(machine) ?? {}),
            worksHereLine(machines, machine),
            this.workerOf(machine)?.draining ? 'takes no new work' : undefined,
          ].filter(Boolean).join(', '),
          run: () => {
            this.open({ at: 'machine', id: machine.id });
            // How busy it is changes all the time, and nobody tells of that.
            void this.load();
          },
        }))),
        ...headed('Group', [
          { id: 'reachable', label: `${WORDS.reachable}…`, right: why !== undefined ? 'not working' : isOn ? `on, port ${port}` : 'off', run: () => this.open({ at: 'reachable' }) },
          ...this.letInRow(),
          { id: 'rename', label: WORDS.renameGroup, run: () => this.renameGroup(group.name ?? '') },
          ...(this.newKey ? [{ id: 'key', label: 'Show the join key', run: () => this.open({ at: 'key' }) }] : []),
          { id: 'newKey', label: WORDS.newKey, run: () => this.open({ at: 'newKey' }) },
          { id: 'leave', label: WORDS.leave, isDanger: true, run: () => this.open({ at: 'leave' }) },
        ]),
        ...byHand,
      ],
    };
  }

  private enterToken(machine: WorkingMachine): void {
    this.edit({
      label: tokenFieldOf(machine),
      help: ABOUT_ACCESS_TOKEN,
      before: '',
      enter: 'store it',
      isHidden: true,
      save: (_, text) => {
        if (!text.trim()) return;
        this.screen.editor = undefined;
        this.change('Storing it', () => storeAccessToken(this.call, machine, text));
      },
    });
  }

  private byHandView(): View {
    const { typedComputer: { name, address, abilities } } = this;
    const type = (typed: Partial<TypedComputer>): void => { this.typedComputer = { ...this.typedComputer, ...typed }; };
    return {
      title: 'Enter a computer by hand',
      lines: [{ text: WORDS.aboutEnteredByHand }],
      rows: [
        this.field({ id: 'name', label: WORDS.itsName, value: name }, (text) => type({ name: text })),
        this.field({ id: 'address', label: WORDS.itsAddress, help: WORDS.aboutItsAddress, value: address }, (text) => type({ address: text })),
        this.field(
          { id: 'abilities', label: WORDS.itsAbilities, help: WORDS.aboutItsAbilities, value: abilities, whenEmpty: 'nothing special' },
          (text) => type({ abilities: text }),
        ),
        {
          id: 'enter',
          label: 'Enter it',
          decides: true,
          run: () => {
            if (!name || !address) {
              this.say(failedNotice('Fill in what it is called and its address first.'));
              return;
            }
            this.change(`Entering "${name}"`, async () => {
              const said = await enterByHand(this.call, this.typedComputer);
              this.typedComputer = NO_COMPUTER;
              return said;
            }, 1);
          },
        },
      ],
    };
  }

  private openForOthers(page: Page): void {
    this.open(page);
    void this.askOthers();
  }

  private create(): void {
    this.edit({
      label: WORDS.groupName,
      before: '',
      enter: 'create it',
      problemOf: problemOfGroupName,
      save: (_, text) => {
        const name = text.trim();
        this.screen.editor = undefined;
        this.change('Creating the group', async () => {
          const { joinKey, said } = await createMachineGroup(this.call, name);
          this.showKey(joinKey);
          return said;
        });
      },
    });
  }

  private showKey(text: string): void {
    this.newKey = { text };
    this.typedKey = '';
    if (this.isOver()) return;
    // It is needed at once, wherever the person is now
    if (this.screen.path.length > 1) this.back(this.screen.path.length - 1);
    this.open({ at: 'key' });
  }

  private keyView(): View {
    const view = this.textView('Join key', WORDS.shownKey, this.newKey, 'the join key');
    return { ...view, rows: [...view.rows, ...this.letInRow()] };
  }

  private letInRow(): Row[] {
    return this.machines?.group.isOlder ? [] : [{ id: 'letIn', label: WORDS.letIn, run: () => this.openForOthers({ at: 'letIn' }) }];
  }

  /** A text that is needed on another machine. */
  private textView(title: string, about: string, written: { readonly text: string } | undefined, what: string): View {
    return {
      title,
      lines: [{ text: about }],
      written,
      rows: written ? [{ id: 'copy', label: 'Copy it', run: () => this.copy(written.text, what) }] : [],
    };
  }

  private copy(text: string, what: string): void {
    void copyToClipboard(text, { writeTerminal: this.tui.writeStdout, cwd: this.tui.cwd })
      .catch(() => 'failed' as const)
      .then((outcome) => this.say(copyNotice(outcome, what)));
  }

  private workerOf({ id }: GroupMachine): WorkingMachine | undefined {
    return this.machines?.workers.find((worker) => worker.id === id);
  }

  private wake(machine: GroupMachine): void {
    const { id, name } = machine;
    if (this.waking.has(id)) return;
    this.waking.add(id);
    this.say(`Waking "${name}"…`);
    let said = '';
    this.attempt(async () => {
      try {
        said = await turnOnMachine(this.call, machine);
      } finally {
        this.waking.delete(id);
        void this.load();
      }
    }, () => said);
  }

  private machineView(machines: Machines, machine: GroupMachine): View {
    const { id, name, isThis, isConnected, isDisconnected } = machine;
    const worker = this.workerOf(machine);
    const waking = wakeOf(machines, machine);
    const projects = projectsOf(machines, machine);
    const assistant = worksHereLine(machines, machine);
    const clock = clockOffLine(machines, machine);
    const disconnected = disconnectedThereLine(machine);
    const connect: Row = isDisconnected
      ? { id: 'connect', label: WORDS.connectAgain, decides: true, run: () => this.connect(machine) }
      : isConnected
        ? { id: 'disconnect', label: WORDS.disconnect, decides: true, run: () => this.change(`Disconnecting "${name}"`, () => disconnectMachine(this.call, machine)) }
        : { id: 'address', label: WORDS.connect, run: () => this.connectByAddress(machine) };
    return {
      title: name,
      lines: [
        { text: `${machineLine(machines, machine, this.client.serviceNow())}${worker && (isThis || isConnected) ? `, ${Math.round(worker.loadScore)}% busy` : ''}` },
        ...(assistant ? [{ text: `${assistant}.` }] : []),
        ...(clock ? [{ text: clock }] : []),
        ...(disconnected ? [{ text: disconnected }] : []),
        ...(waking?.whyNot ? [{ text: waking.whyNot }] : []),
      ],
      rows: [
        ...(waking && !waking.whyNot
          ? [{ id: 'wake', label: this.waking.has(id) ? WORDS.waking : WORDS.wake, decides: true, run: () => this.wake(machine) }]
          : []),
        ...(isThis ? [] : [connect]),
        ...(projects.length > 0 ? [{ id: 'projects', label: 'Projects…', right: String(projects.length), run: () => this.open({ at: 'projects', id }) }] : []),
        ...(worker ? [{
          id: 'work',
          label: WORDS.takesWork,
          right: onOrOff(!worker.draining),
          decides: true,
          run: () => this.change('Changing it', () => changeTakesWork(this.call, worker, name)),
        }] : []),
        { id: 'name', label: WORDS.rename, run: () => this.rename(machine) },
        ...(isThis ? [] : [{ id: 'remove', label: WORDS.remove, isDanger: true, run: () => this.open({ at: 'remove', id }) }]),
      ],
    };
  }

  private renameGroup(before: string): void {
    this.edit({
      label: newNameFor(before),
      help: WORDS.aboutGroupName,
      before,
      problemOf: problemOfGroupName,
      save: (_, text) => {
        this.screen.editor = undefined;
        this.change('Renaming the group', () => renameMachineGroup(this.call, before, text));
      },
    });
  }

  private rename(machine: GroupMachine): void {
    this.edit({
      label: newNameFor(machine.name),
      help: WORDS.aboutName,
      before: machine.name,
      problemOf: (text) => (text.trim().length > LONGEST_MACHINE_NAME ? `At most ${LONGEST_MACHINE_NAME} characters.` : undefined),
      save: (_, text) => {
        this.screen.editor = undefined;
        this.change(`Renaming "${machine.name}"`, () => renameMachine(this.call, machine, text));
      },
    });
  }

  private connect(machine: GroupMachine, address?: string): void {
    this.change(`Connecting "${machine.name}"`, () => connectMachine(this.call, machine, address));
  }

  private connectByAddress(machine: GroupMachine): void {
    this.edit({
      label: `Address of "${machine.name}"`,
      help: WORDS.aboutAddress,
      before: '',
      enter: 'connect',
      save: (_, text) => {
        const address = text.trim();
        if (!address) return;
        this.screen.editor = undefined;
        this.connect(machine, address);
      },
    });
  }

  private reachableView(group: MachineGroup | undefined): View {
    if (group?.name === undefined) return { title: WORDS.reachable, lines: [{ text: 'This machine is in no group.', isWarning: true }], rows: [] };
    const { isOn, problem } = group.reachable;
    const port = isOn ? group.reachable.port : this.port ?? group.reachable.port;
    const why = this.refusal ?? problem;
    return {
      title: WORDS.reachable,
      lines: [{ text: WORDS.aboutReachable }, ...(why === undefined ? [] : [{ text: why, isWarning: true }])],
      rows: [
        { id: 'switch', label: WORDS.reachable, right: onOrOff(isOn), run: () => this.reach(isOn ? undefined : port) },
        ...(isOn && why !== undefined ? [{ id: 'again', label: 'Try again', run: () => this.reach(port) }] : []),
        {
          id: 'port',
          label: WORDS.port,
          right: String(port),
          run: () => this.edit({
            label: WORDS.port,
            before: String(port),
            enter: 'use it',
            problemOf: (text) => (typedPort(text) === undefined ? 'A number from 1 to 65535.' : undefined),
            save: (_, text) => {
              this.screen.editor = undefined;
              if (isOn) this.reach(typedPort(text));
              else this.port = typedPort(text);
              this.renderNow();
            },
          }),
        },
      ],
    };
  }

  /** Without a port it is no longer reachable. */
  private reach(port: number | undefined): void {
    this.refusal = undefined;
    this.change('Changing it', async () => {
      if (port === undefined) return stopBeingReachable(this.call);
      try {
        return await letOthersReach(this.call, port);
      } catch (err) {
        this.refusal = err instanceof Error ? err.message : String(err);
        throw err;
      }
    });
  }

  private keyField(): Row {
    return this.field({ id: 'joinKey', label: WORDS.joinKey, value: this.typedKey, isSecret: true }, (text) => { this.typedKey = typedSecret(text); });
  }

  /** A field for a text from another machine. Nobody can read anything in it, so its row only says whether it is there. */
  private longField(id: string, label: string, help: string, value: string, save: (text: string) => void): Row {
    return { ...this.field({ id, label, help, value }, save), detail: value ? 'filled in' : 'missing' };
  }

  /** Those that could not be asked, with the way to ask them again. */
  private silentOnes(): Pick<View, 'lines' | 'rows'> {
    const silent = this.others.flatMap(({ name, problem }) => (problem === undefined ? [] : [{ text: `"${name}" could not be asked whether it is in a group: ${problem}`, isWarning: true }]));
    return { lines: silent, rows: silent.length > 0 ? [{ id: 'askAgain', label: 'Ask them again', run: () => void this.askOthers() }] : [] };
  }

  /** Says what is missing for something that needs the join key, or does it. */
  private withKey(use: (joinKey: string) => void): void {
    const joinKey = this.newKey?.text ?? this.typedKey;
    if (joinKey) use(joinKey);
    else this.say(failedNotice('Fill in the join key first.'));
  }

  private joinView(): View {
    const silent = this.silentOnes();
    const older: PageLine[] = [];
    const members = this.others.flatMap(({ id, name, call, group }): Row[] => {
      if (group === undefined || group === 'off' || group.name === undefined) return [];
      const { name: groupName, isOlder } = group;
      if (isOlder) older.push({ text: aboutOlderMember(name, groupName), isWarning: true });
      return isOlder ? [] : [{
        id: `member:${id}`,
        label: `Join "${groupName}"`,
        detail: `"${name}" is in it`,
        decides: true,
        run: () => this.withKey((joinKey) => this.join(() => joinGroupOf(this.call, { name, call }, groupName, joinKey))),
      }];
    });
    return {
      title: 'Join a group',
      lines: [...silent.lines, ...older],
      rows: [
        this.keyField(),
        ...members,
        ...silent.rows,
        ...headed(members.length > 0 ? 'A group on a machine this terminal doesn\'t know' : 'With a machine of the group', [
          {
            id: 'request',
            label: `1. ${WORDS.request}…`,
            decides: true,
            run: () => this.change('Making the request', async () => {
              this.ownRequest = { text: await requestToJoin(this.call) };
              if (!this.isOver() && this.page.at === 'join') this.open({ at: 'request' });
              return 'The request is made.';
            }),
          },
          this.longField('answer', `2. ${WORDS.typedAnswer}`, 'Paste it here.', this.typedAnswer, (text) => { this.typedAnswer = text; }),
          {
            id: 'join',
            label: 'Join the group',
            decides: true,
            run: () => this.withKey((joinKey) => {
              if (this.typedAnswer) this.join(() => joinWithAnswer(this.call, this.typedAnswer, joinKey));
              else this.say(failedNotice('Paste the answer from the machine of the group first.'));
            }),
          },
        ]),
      ],
    };
  }

  private join(act: () => Promise<string>): void {
    this.change('Joining the group', async () => {
      const said = await act();
      this.typedKey = this.typedAnswer = '';
      this.ownRequest = undefined;
      return said;
    }, this.screen.path.length - 1);
  }

  private letInView(): View {
    const silent = this.silentOnes();
    const older: PageLine[] = [];
    const candidates = this.others.flatMap(({ id, name, call, group }): Row[] => {
      const isSwitchedOff = group === 'off';
      if (group === undefined || (!isSwitchedOff && group.name !== undefined)) return [];
      const isOlder = !isSwitchedOff && group.isOlder;
      if (isOlder) older.push({ text: aboutOlderNewMachine(name), isWarning: true });
      return isOlder ? [] : [{
        id: `other:${id}`,
        label: `Let "${name}" in`,
        detail: 'is in no group yet',
        decides: true,
        run: () => this.withKey((joinKey) => this.change(`Letting "${name}" in`, async () => {
          const said = await letMachineIn(this.call, { name, call, isSwitchedOff }, joinKey);
          this.typedKey = '';
          return said;
        }, this.screen.path.length - 1)),
      }];
    });
    return {
      title: 'Let a machine in',
      lines: [...silent.lines, ...older],
      rows: [
        ...(this.newKey ? [] : [this.keyField()]),
        ...candidates,
        ...silent.rows,
        ...headed(candidates.length > 0 ? 'A machine this terminal doesn\'t know' : 'The new machine', [
          this.longField('request', WORDS.typedRequest, WORDS.whereRequest, this.typedRequest, (text) => { this.typedRequest = text; }),
          {
            id: 'make',
            label: 'Make the answer',
            decides: true,
            run: () => this.withKey((joinKey) => {
              if (this.typedRequest) this.makeAnswer(this.typedRequest, joinKey);
              else this.say(failedNotice('Paste the request of the new machine first.'));
            }),
          },
        ]),
      ],
    };
  }

  private makeAnswer(request: string, joinKey: string): void {
    this.change('Making the answer', async () => {
      const { said, ...made } = await answerRequest(this.call, request, joinKey);
      this.made = made;
      if (this.typedRequest === request) this.typedRequest = '';
      if (!this.isOver() && this.page.at === 'letIn') this.open({ at: 'answer' });
      return said;
    });
  }
}

export function openMachineScreen(tui: TuiSessionState, actions: Actions): void {
  new MachineScreen(tui, actions).begin();
}
