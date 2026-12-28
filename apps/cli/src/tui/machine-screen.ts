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
  connectMachine,
  createMachineGroup,
  disconnectMachine,
  enteredByHand,
  joinGroupOf,
  joinWithAnswer,
  leaveMachineGroup,
  letMachineIn,
  letOthersReach,
  LONGEST_MACHINE_NAME,
  MACHINE_GROUP_MODULE,
  MACHINE_GROUP_WORDS as WORDS,
  machineLine,
  makeNewJoinKey,
  newNameFor,
  readGroupOfAnother,
  readMachines,
  removeEnteredByHand,
  removeMachine,
  renameMachine,
  requestToJoin,
  stopBeingReachable,
  storeAccessToken,
  tokenFieldOf,
  tokenLine,
  typedPort,
  unreachableLine,
  whyNotDone,
  whyNotLoaded,
  type GroupMachine,
  type MachineGroup,
  type Machines,
  type ProgramRpcCall,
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
  | { readonly at: 'group' | 'reachable' | 'key' | 'join' | 'request' | 'letIn' | 'answer' | 'newKey' | 'leave' }
  | { readonly at: 'machine' | 'remove'; readonly id: string };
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

const LONGEST_GROUP_NAME = 64;
/** An older service doesn't tell when something about the group changes, so it is read again after this time. */
const OLDER_READ_MS = 5_000;

const headed = (heading: string, rows: readonly Row[]): Row[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));
const onOrOff = (isOn: boolean): string => (isOn ? 'on' : 'off');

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

  /** Does something with the group, says what came of it and shows the group as it is then. */
  private change(doing: string, act: () => Promise<string>): void {
    this.work(doing, async () => {
      try {
        return await act();
      } finally {
        void this.load();
      }
    });
  }

  /** Goes back to the page of the group, wherever the person is now. */
  private toGroup(): void {
    const pages = this.screen.path.length - 1;
    if (!this.isOver() && pages > 0) this.back(pages);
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
      case 'reachable': return this.reachableView(group);
      case 'newKey': return this.question('Make a new join key?', WORDS.aboutNewKey, 'Make it', 'Making a new join key', async () => {
        const { joinKey, said } = await makeNewJoinKey(this.call);
        this.showKey(joinKey);
        return said;
      });
      case 'leave': return this.question('Leave this group?', WORDS.aboutLeaving, 'Leave the group', 'Leaving the group', async () => {
        const said = await leaveMachineGroup(this.call);
        this.newKey = undefined;
        this.toGroup();
        return said;
      });
      case 'machine':
      case 'remove': {
        const machine = group?.machines.find(({ id }) => id === page.id);
        if (!machine) return { title: 'Machine', lines: [{ text: 'This machine is not in the group any more.', isWarning: true }], rows: [] };
        return page.at === 'machine' ? this.machineView(machine) : this.question(
          `Remove "${machine.name}" from the group?`, aboutRemovingMachine(machine.name), 'Remove', `Removing "${machine.name}"`, async () => {
            const said = await removeMachine(this.call, machine);
            this.toGroup();
            return said;
          },
        );
      }
    }
  }

  private question(title: string, about: string, label: string, doing: string, act: () => Promise<string>): View {
    return {
      title,
      lines: [{ text: about }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        { id: 'do', label, isDanger: true, decides: true, run: () => this.change(doing, act) },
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
    const unreachable = unreachableLine(group);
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
          ...headed(WORDS.enteredByHand, strangers),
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
          detail: `${machineLine(machine)}${this.workerOf(machine)?.draining ? ', takes no new work' : ''}`,
          run: () => {
            this.open({ at: 'machine', id: machine.id });
            // How busy it is changes all the time, and nobody tells of that.
            void this.load();
          },
        }))),
        ...headed('Group', [
          { id: 'reachable', label: `${WORDS.reachable}…`, right: why !== undefined ? 'not working' : isOn ? `on, port ${port}` : 'off', run: () => this.open({ at: 'reachable' }) },
          ...this.letInRow(),
          ...(this.newKey ? [{ id: 'key', label: 'Show the join key', run: () => this.open({ at: 'key' }) }] : []),
          { id: 'newKey', label: WORDS.newKey, run: () => this.open({ at: 'newKey' }) },
          { id: 'leave', label: WORDS.leave, isDanger: true, run: () => this.open({ at: 'leave' }) },
        ]),
        ...headed(WORDS.enteredByHand, strangers),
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

  private openForOthers(page: Page): void {
    this.open(page);
    void this.askOthers();
  }

  private create(typed = ''): void {
    this.edit({
      label: WORDS.groupName,
      before: '',
      enter: 'create it',
      problemOf: (text) => (text.trim().length > LONGEST_GROUP_NAME ? `At most ${LONGEST_GROUP_NAME} characters.` : undefined),
      save: (_, text) => {
        const name = text.trim();
        if (!name) return;
        this.screen.editor = undefined;
        this.change('Creating the group', async () => {
          try {
            const { joinKey, said } = await createMachineGroup(this.call, name);
            this.showKey(joinKey);
            return said;
          } catch (err) {
            if (!this.isOver() && this.page.at === 'group' && !this.screen.editor) this.create(name);
            throw err;
          }
        });
      },
    }, typed);
  }

  private showKey(text: string): void {
    this.newKey = { text };
    this.typedKey = '';
    this.toGroup();
    if (!this.isOver()) this.open({ at: 'key' });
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

  private machineView(machine: GroupMachine): View {
    const { id, name, isThis, isConnected, isDisconnected } = machine;
    const worker = this.workerOf(machine);
    const connect: Row = isDisconnected
      ? { id: 'connect', label: WORDS.connectAgain, decides: true, run: () => this.connect(machine) }
      : isConnected
        ? { id: 'disconnect', label: WORDS.disconnect, decides: true, run: () => this.change(`Disconnecting "${name}"`, () => disconnectMachine(this.call, machine)) }
        : { id: 'address', label: WORDS.connect, run: () => this.connectByAddress(machine) };
    return {
      title: name,
      lines: [{ text: `${machineLine(machine)}${worker && (isThis || isConnected) ? `, ${Math.round(worker.loadScore)}% busy` : ''}` }],
      rows: [
        ...(isThis ? [] : [connect]),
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

  private rename(machine: GroupMachine, typed = machine.name): void {
    this.edit({
      label: newNameFor(machine.name),
      help: WORDS.aboutName,
      before: machine.name,
      problemOf: (text) => (text.trim().length > LONGEST_MACHINE_NAME ? `At most ${LONGEST_MACHINE_NAME} characters.` : undefined),
      save: (_, text) => {
        this.screen.editor = undefined;
        this.change(`Renaming "${machine.name}"`, async () => {
          try {
            return await renameMachine(this.call, machine, text);
          } catch (err) {
            if (this.isAt(machine)) this.rename(machine, text);
            throw err;
          }
        });
      },
    }, typed);
  }

  /** Whether its page is shown, with nothing being typed on it. */
  private isAt({ id }: GroupMachine): boolean {
    const { page } = this;
    return !this.isOver() && page.at === 'machine' && page.id === id && !this.screen.editor;
  }

  private connect(machine: GroupMachine, address?: string): void {
    this.change(`Connecting "${machine.name}"`, () => connectMachine(this.call, machine, address));
  }

  private connectByAddress(machine: GroupMachine, typed = ''): void {
    this.edit({
      label: `Address of "${machine.name}"`,
      help: WORDS.aboutAddress,
      before: '',
      enter: 'connect',
      save: (_, text) => {
        const address = text.trim();
        if (!address) return;
        this.screen.editor = undefined;
        this.change(`Connecting "${machine.name}"`, async () => {
          try {
            return await connectMachine(this.call, machine, address);
          } catch (err) {
            if (this.isAt(machine)) this.connectByAddress(machine, text);
            throw err;
          }
        });
      },
    }, typed);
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
      this.toGroup();
      return said;
    });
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
          this.toGroup();
          return said;
        })),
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
