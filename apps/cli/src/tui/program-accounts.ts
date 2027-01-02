/**
 * The outside programs as a screen of the terminal app: their list, a page for each with all that can be
 * set, and adding an ACP agent. What is typed counts once Enter has saved it.
 */
import {
  ACCOUNT_RESET_NOTE,
  AGENT_REMOVE_NOTE,
  accountSavedLine,
  addPublicAgent,
  addTypedAgent,
  beginProgramSetup,
  changeProgramAccount,
  followProgramSetup,
  followProgramSignIn,
  lastProgramModels,
  loadAddedAgents,
  loadProgramAccount,
  loadProgramAccounts,
  loadProgramSetups,
  loadPublicAgents,
  resetProgramAccount,
  setupJobLine,
  signOutOfProgram,
} from '@goodvibes/client-runtime';
import {
  accountNameProblem,
  accountStateLabel,
  agentToAddAgain,
  fieldProblem,
  isAccountOn,
  isAgentGone,
  isSigningIn,
  movedOrder,
  programAccountLine,
  programKey,
  programOfKey,
  runningLine,
  sameProgram,
  shownFields,
  typedLevels,
  variableNameProblem,
  type AccountChange,
  type AccountField,
  type AccountModels,
  type OwnModel,
  type ProgramAccountList,
  type ProgramAccountSettings,
  type ProgramAccountStatus,
  type ProgramModels,
  type ProgramRef,
  type ProgramSetup,
  type ProgramSetupJob,
  type ProgramSignIn,
  type PublicAgent,
} from '@goodvibes/contracts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice, listNotLoaded, saysAway } from './modals/notice.ts';
import type { PageLine } from './modals/pages.ts';
import {
  escapeOnPage,
  pagesOnScreen,
  PagesVisit,
  pressOnPage,
  selectClicked,
  typeOnPage,
  type PageEditor,
  type Pages,
  type PagesOnScreen,
  type Row as PagesRow,
  type View as PagesView,
} from './pages.ts';
import { cancelledSignIn } from './program-sign-in.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

type AccountPage =
  | { readonly at: 'list' | 'agents' }
  | { readonly at: 'account' | 'off' | 'reset' | 'sign-out' | 'variables' | 'models'; readonly account: ProgramRef }
  | { readonly at: 'field'; readonly account: ProgramRef; readonly field: string }
  | { readonly at: 'variable' | 'new-variable'; readonly account: ProgramRef; readonly name: string }
  | { readonly at: 'model'; readonly account: ProgramRef; readonly model: string };

interface UsageWindow {
  readonly label: string;
  readonly usedPct?: number | undefined;
}

interface PageOnPath {
  readonly page: AccountPage;
  selectedIndex: number;
  /** The row that led on to the next page. */
  leftFrom?: string | undefined;
  /** A key was pressed or a row clicked there. */
  isUsed?: boolean | undefined;
}

export interface ProgramAccountsScreen extends Pages<AccountPage, AccountsVisit> {
  readonly kind: 'program-accounts';
  readonly path: PageOnPath[];
  answer?: { readonly list: ProgramAccountList; readonly live: readonly ProgramAccountSettings[] | undefined } | undefined;
  readonly statuses: Map<string, ProgramAccountStatus>;
  /** The programs that were asked how they stand, as each was set up then. */
  readonly asked: Map<string, Pick<ProgramAccountSettings, 'problem' | 'revision'> | undefined>;
  readonly limits: Map<string, readonly UsageWindow[]>;
  /** The last reading of each, which may still go on. */
  readonly limitReadings: Map<string, object>;
  readonly models: Map<string, ProgramModels>;
  /** What is being installed. */
  readonly installs: Map<string, ProgramSetupJob>;
  /** The ids of those whose end is waited for. */
  readonly signIns: Set<string>;
  agents?: readonly PublicAgent[] | undefined;
  /** The ids of the ACP agents that can be removed. */
  added?: ReadonlySet<string> | undefined;
  /** The program that is selected as soon as the list is there. */
  wanted?: string | undefined;
}

type Editor = PageEditor<AccountsVisit>;
type Row = PagesRow<AccountsVisit>;
type View = PagesView<AccountsVisit>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal' | 'openWorkspaceModal'>;

const keyOf = ({ driverId, acpAgentId }: ProgramRef): string => programKey(driverId, acpAgentId);

/** GoodVibes runs the installers of these. */
const canBeInstalled = ({ driverId }: ProgramRef): boolean => driverId === 'claude-code' || driverId === 'antigravity';

/** What the service has sent since is newer than the answer. */
function accountsNow(tui: TuiSessionState, { answer }: ProgramAccountsScreen): readonly ProgramAccountSettings[] {
  const live = tui.client.getState().programAccounts;
  return (answer && (live === undefined || answer.live === live) ? answer.list.accounts : live) ?? [];
}

class AccountsVisit extends PagesVisit<AccountPage, AccountsVisit, ProgramAccountsScreen> {
  readonly name = 'Accounts of Other Programs';

  constructor(tui: TuiSessionState, private readonly actions: Actions, screen: ProgramAccountsScreen) {
    super(tui, actions.renderNow, screen);
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  get accounts(): readonly ProgramAccountSettings[] {
    return accountsNow(this.tui, this.screen);
  }

  async read(again = false): Promise<void> {
    const list = await loadProgramAccounts(this.call, again);
    if (this.isOver()) return;
    this.screen.answer = { list, live: this.client.getState().programAccounts };
    this.actions.renderNow();
  }

  async readStatus(account: ProgramRef): Promise<void> {
    const { asked, statuses } = this.screen;
    const asSetUp = this.accounts.find((known) => sameProgram(known, account));
    asked.set(keyOf(account), asSetUp);
    const status = await loadProgramAccount(this.call, account, (read) => {
      statuses.set(keyOf(account), read);
      this.actions.renderNow();
    }, () => this.isOver() || asked.get(keyOf(account)) !== asSetUp);
    if (status?.signIn && isSigningIn(status)) void this.followSignIn(account, status.signIn).catch(() => {});
  }

  /** The account is asked again once its sign-in is over, wherever that runs. */
  private async followSignIn(account: ProgramRef, signIn: ProgramSignIn): Promise<void> {
    const { signIns } = this.screen;
    if (signIns.has(signIn.id)) return;
    signIns.add(signIn.id);
    await followProgramSignIn(this.call, signIn, () => {}, this.isOver);
    if (!this.isOver()) await this.readAgain(account);
  }

  /** Another account may be signed in now: its limits count, where the page shows them. */
  async readAgain(account: ProgramRef): Promise<void> {
    if (this.screen.limitReadings.has(keyOf(account))) void this.readLimits(account);
    await this.readStatus(account);
  }

  cancelSignIn(account: ProgramRef, id: string): void {
    this.attempt(async () => {
      const said = await cancelledSignIn(this.call, id);
      await this.readStatus(account);
      this.say(said);
    });
  }

  /** A program that does not answer is no reason to leave the others out. */
  readStatuses(): void {
    for (const account of this.accounts) if (account.isOn) void this.readStatus(account).catch(() => {});
  }

  /** Asks those that were added, turned on, changed or can be used again. One that was removed is asked anew when it comes back. */
  readNewStatuses(): void {
    const { asked, statuses } = this.screen;
    const { accounts } = this;
    const known = new Map(accounts.map((account) => [keyOf(account), account]));
    for (const [key, before] of [...asked]) {
      const now = known.get(key);
      const isSame = now !== undefined && now.problem === before?.problem;
      if (isSame && now.revision === before?.revision) continue;
      asked.delete(key);
      // After a mere change of its settings the last answer is shown until the next one is there.
      if (!isSame) statuses.delete(key);
    }
    for (const account of accounts) if (account.isOn && !asked.has(keyOf(account))) void this.readAgain(account).catch(() => {});
  }

  async readLimits({ driverId }: ProgramRef): Promise<void> {
    if (driverId === 'acp') return;
    const key = keyOf({ driverId });
    const { limits, limitReadings } = this.screen;
    const reading = {};
    limitReadings.set(key, reading);
    let windows: readonly UsageWindow[] = [];
    try {
      const { usage } = await this.call('drivers.usage', { driverId }) as { usage: ReadonlyArray<{ readonly windows: readonly UsageWindow[] }> };
      windows = usage[0]?.windows ?? [];
    } catch {
      // The line of the account says when the program does not answer.
    }
    // Of two readings the one that began last counts.
    if (this.isOver() || limitReadings.get(key) !== reading) return;
    limits.set(key, windows);
    this.actions.renderNow();
  }

  async readModels(account: ProgramRef): Promise<void> {
    const list = await lastProgramModels(this.call, account, true);
    this.screen.models.set(keyOf(account), list);
    if (!this.isOver()) this.actions.renderNow();
  }

  override open(page: AccountPage, selectedIndex = 0): void {
    const { screen } = this;
    const { rows } = shownView(this.tui, screen);
    const from = screen.path.at(-1);
    if (from) from.leftFrom = rows[screen.selectedIndex]?.id;
    super.open(page, selectedIndex);
    this.readPage(page);
  }

  /** The row that was chosen there is chosen again, wherever it stands by now. */
  override back(pages = 1): void {
    const { screen } = this;
    const to = screen.path.at(-1 - pages);
    if (to) to.selectedIndex = placeOf(viewOf(this.tui, screen, to.page), to.leftFrom) ?? to.selectedIndex;
    super.back(pages);
  }

  /** Reads a list for the page; when it can't be read, the notice says why. */
  private load(list: Promise<unknown>): void {
    void list.catch((err: unknown) => this.say(listNotLoaded(err)));
  }

  /** What a page shows besides the settings of the programs. */
  private readPage(page: AccountPage): void {
    if (page.at === 'account') {
      if (page.account.acpAgentId) {
        this.load(loadAddedAgents(this.call).then((added) => {
          this.screen.added = added;
          if (!this.isOver()) this.renderNow();
        }));
      }
      if (this.accounts.find((account) => sameProgram(account, page.account))?.isOn) {
        void this.readStatus(page.account).catch(() => {});
        void this.readLimits(page.account);
        if (canBeInstalled(page.account)) void this.readInstall(page.account).catch(() => {});
      }
    } else if (page.at === 'models') {
      this.load(this.readModels(page.account));
    } else if (page.at === 'agents') {
      this.load(loadPublicAgents(this.call).then((agents) => {
        this.screen.agents = agents.filter(({ command }) => command);
        if (!this.isOver()) this.renderNow();
      }));
    }
  }

  /** Reads all that is shown. */
  readAll(): void {
    const { screen } = this;
    this.load(this.read().then(() => {
      if (this.isOver()) return;
      const { wanted } = screen;
      const at = this.accounts.findIndex(({ driverId, acpAgentId }) => driverId === wanted || (acpAgentId ?? driverId) === wanted);
      const isGone = wanted !== undefined && !programOfKey(wanted) && isAgentGone({ driverId: 'acp', acpAgentId: wanted }, this.accounts);
      if (isGone) this.say(agentToAddAgain(wanted));
      if ((at > 0 || isGone) && screen.path.length === 1 && screen.selectedIndex === 0) {
        // Behind the last program stands the row that adds one.
        screen.selectedIndex = isGone ? this.accounts.length : at;
        screen.underSelection = undefined;
      }
      screen.wanted = undefined;
      this.readStatuses();
      this.renderNow();
    }));
    const shown = screen.path.at(-1);
    if (shown) this.readPage(shown.page);
  }

  /** The editor stays open until the service has taken the change. */
  change(account: ProgramAccountSettings, change: AccountChange, said?: string): void {
    const close = this.closeOnceTaken();
    let changed = account;
    this.attempt(async () => {
      changed = await changeProgramAccount(this.call, account, change);
      close();
      await this.read();
      if (change.models) await this.readModels(account);
      else this.readNewStatuses();
    }, said ?? (() => accountSavedLine(changed)));
  }

  turn(account: ProgramAccountSettings, isOn: boolean): void {
    if (isOn) this.change(account, { isOn }, `${account.name} is on.`);
    else {
      const { path } = this.screen;
      const from = path.at(-1);
      this.attemptHere(async () => {
        await this.read();
        if (!this.isOver() && path.at(-1) === from && !this.screen.editor) this.open({ at: 'off', account });
      });
    }
  }

  install(account: ProgramRef): void {
    this.attempt(async () => this.followInstall(account, await beginProgramSetup(this.call, 'install', account.driverId)));
  }

  stopInstall({ driverId }: ProgramRef): void {
    this.attempt(() => this.call('drivers.cancelInstall', { driverId }));
  }

  /** Shows an installation until it has ended, wherever it was begun. */
  private async followInstall(account: ProgramRef, begun: ProgramSetup): Promise<void> {
    const { installs } = this.screen;
    const key = keyOf(account);
    if (installs.has(key) || begun.job === undefined) return;
    try {
      const ended = await followProgramSetup(this.call, begun, ({ job }) => {
        if (job?.status !== 'running') return;
        installs.set(key, job);
        this.renderNow();
      }, this.isOver);
      const { status, message } = ended?.job ?? {};
      this.say(message && (status === 'done' ? doneNotice(message) : status === 'failed' ? failedNotice(message) : message));
    } finally {
      installs.delete(key);
    }
    if (!this.isOver()) await this.readStatus(account);
  }

  private async readInstall(account: ProgramRef): Promise<void> {
    const [setup] = await loadProgramSetups(this.call, account.driverId);
    if (setup?.job?.status === 'running' && !this.isOver()) await this.followInstall(account, setup);
  }

  signIn(account: ProgramAccountSettings): void {
    void this.actions.openWorkspaceModal('providers', {
      initialQuery: account.acpAgentId ?? account.driverId,
      initialTab: 'subscriptions',
      signInTo: { driverId: account.driverId, acpAgentId: account.acpAgentId },
    });
  }

  addAgent(add: () => Promise<string>): void {
    const { screen } = this;
    const { editor, search } = screen;
    const typed = editor?.text;
    this.attempt(async () => {
      const account = { driverId: 'acp', acpAgentId: await add() } as const;
      await this.read();
      if (this.isOver()) return;
      // Adding one can take long, and the person may do something else meanwhile.
      const isElsewhere = screen.path.length > 1 && screen.path.at(-1)?.page.at !== 'agents';
      const hasTyped = screen.editor ? screen.editor !== editor || screen.editor.text !== typed : screen.search !== '' && screen.search !== search;
      if (isElsewhere || hasTyped) {
        const name = this.accounts.find((known) => sameProgram(known, account))?.name ?? account.acpAgentId;
        this.say(doneNotice(`${name} was added.`));
        return;
      }
      // The way back leads to the new one.
      const [list] = screen.path;
      if (list) list.leftFrom = keyOf(account);
      // The list itself can be shown again by now, with Esc.
      if (screen.path.length > 1) this.back(screen.path.length - 1);
      this.open({ at: 'account', account });
      this.say(doneNotice('Added. Sign in next, or change its settings first.'));
    });
  }

  removeAgent({ name }: ProgramAccountSettings, id: string): void {
    const back = this.backFromHere();
    this.attempt(async () => {
      await this.call('acp.agents.remove', { id });
      await this.read();
      back();
    }, `Removed ${name}.`);
  }
}

// --- What each page shows ----------------------------------------------------------------------------

function listView(screen: ProgramAccountsScreen, accounts: readonly ProgramAccountSettings[]): View {
  return {
    title: '',
    lines: screen.answer || accounts.length > 0 || screen.statusNotice ? [] : [{ text: 'Reading the programs…' }],
    rows: [
      ...accounts.map((account): Row => {
        const status = screen.statuses.get(keyOf(account));
        return {
          id: keyOf(account),
          label: account.name,
          ...(account.isOn && status?.version ? { detail: status.version } : {}),
          right: !account.isOn ? 'off' : account.problem ? 'cannot be used' : status ? accountStateLabel(status) : '',
          isMuted: !account.isOn || status?.state === 'not-installed',
          run: (visit) => visit.open({ at: 'account', account }),
        };
      }),
      ...(accounts.length > 0 ? [{ id: 'add', label: 'Add an ACP agent…', run: (visit: AccountsVisit) => visit.open({ at: 'agents' }) }] : []),
    ],
    keys: [['space', 'on or off']],
  };
}

function fieldRow(account: ProgramAccountSettings, field: AccountField, shortensAt: number | 'off' | undefined): Row {
  const value = account.fields[field.id] ?? '';
  const row = { id: field.id, label: field.label };
  if (field.kind === 'choice') {
    return {
      ...row,
      right: field.choices?.find((choice) => choice.value === value)?.label,
      run: (visit) => visit.open({ at: 'field', account, field: field.id }),
    };
  }
  if (field.kind === 'long') {
    const count = value.split('\n').filter(Boolean).length;
    return { ...row, right: count > 0 ? String(count) : 'empty', run: (visit) => visit.open({ at: 'field', account, field: field.id }) };
  }
  if (account.storedFields.includes(field.id) && !value) {
    return { ...row, right: 'stored', run: (visit) => visit.open({ at: 'field', account, field: field.id }) };
  }
  const now = field.id === 'compactAt' && shortensAt !== undefined
    ? ` Now: ${shortensAt === 'off' ? 'it does not shorten by itself' : `at ${shortensAt} tokens`}.`
    : '';
  return { ...row, right: value || 'empty', run: (visit) => visit.edit(fieldEditor(account, field, value, now)) };
}

function fieldEditor(account: ProgramAccountSettings, field: AccountField, before: string, more = ''): Omit<Editor, 'text'> {
  const help = [field.help, more.trim(), field.example ? `Example: ${field.example}` : ''].filter(Boolean).join(' ');
  return {
    label: field.label,
    ...(help ? { help } : {}),
    isHidden: field.kind === 'secret' && !before,
    before,
    problemOf: (text) => fieldProblem(account.driverId, field, text),
    save: (visit, text) => visit.change(account, { fields: { [field.id]: text.trim() || null } }),
  };
}

function accountView(tui: TuiSessionState, screen: ProgramAccountsScreen, account: ProgramAccountSettings): View {
  const key = keyOf(account);
  const { acpAgentId } = account;
  const status = screen.statuses.get(key);
  const limits = screen.limits.get(key) ?? [];
  const { projectId } = getActiveSession(tui);
  const project = tui.client.getState().projects.find(({ id }) => id === projectId);
  const lines: PageLine[] = account.isOn
    ? [
        // Of one that can't be used the status says no more than the problem below.
        ...(status && !account.problem ? [{ text: [programAccountLine(status).replace(/\.$/, ''), status.version ? `Version ${status.version}` : ''].filter(Boolean).join('. ') }] : []),
        ...(limits.length > 0
          ? [{ text: `Limits: ${limits.map(({ label, usedPct }) => `${label} ${usedPct === undefined ? 'ok' : `${Math.round(usedPct)}% used`}`).join(', ')}` }]
          : []),
        ...(account.problem ? [{ text: account.problem, isWarning: true }] : []),
      ]
    : [{ text: 'This program is off. No conversation can use it.' }];
  const install = account.isOn ? screen.installs.get(key) : undefined;
  const signIn = status && isSigningIn(status) ? status.signIn : undefined;
  const canInstall = account.isOn && !install && status?.state === 'not-installed' && !account.fields['path'] && canBeInstalled(account);
  return {
    title: account.name,
    lines: install ? [...lines, { text: setupJobLine(install) }] : lines,
    rows: [
      ...(canInstall ? [{ id: 'install', label: 'Install it', decides: true, run: (visit: AccountsVisit) => visit.install(account) }] : []),
      ...(install?.canCancel
        ? [{ id: 'stop-install', label: `Stop the ${install.kind === 'install' ? 'installation' : 'update'}`, decides: true, run: (visit: AccountsVisit) => visit.stopInstall(account) }]
        : []),
      ...(account.isOn && signIn
        ? [signIn.isElsewhere
            ? { id: 'cancel-sign-in', label: 'Cancel the sign-in', decides: true, run: (visit: AccountsVisit) => visit.cancelSignIn(account, signIn.id) }
            : { id: 'sign-in', label: 'Go on with the sign-in…', decides: true, run: (visit: AccountsVisit) => visit.signIn(account) }]
        : []),
      ...(account.isOn && status && status.methods.length > 0
        ?[{ id: 'sign-in', label: status.state === 'signed-in' ? 'Sign in with another account…' : 'Sign in…', decides: true, run: (visit: AccountsVisit) => visit.signIn(account) }]
        : []),
      ...(account.isOn && status?.canSignOut
        ? [{ id: 'sign-out', label: 'Sign out…', run: (visit: AccountsVisit) => visit.open({ at: 'sign-out', account }) }]
        : []),
      ...(account.isOn && account.canReadAgain
        ? [{ id: 'read-again', label: 'Read the password manager again', run: (visit: AccountsVisit) => visit.attempt(() => visit.read(true)) }]
        : []),
      { id: 'on', label: 'Use this program', right: account.isOn ? 'on' : 'off', decides: true, run: (visit) => visit.turn(account, !account.isOn) },
      ...(account.isOn && project
        ? [{
            id: 'project',
            label: `Use it in ${project.name}`,
            right: isAccountOn(account, project.id) ? 'on' : 'off',
            decides: true,
            run: (visit: AccountsVisit) => visit.change(account, { project: { id: project.id, isOn: isAccountOn(account, project.id) ? false : null } }),
          }]
        : []),
      {
        id: 'name',
        label: 'Name',
        right: account.name,
        run: (visit) => visit.edit({
          label: 'Name',
          before: account.name,
          problemOf: accountNameProblem,
          save: (_, text) => visit.change(account, { name: text.trim() }),
        }),
      },
      ...shownFields(account.driverId, account.fields).map((field) => fieldRow(account, field, screen.answer?.list.shortening)),
      { id: 'variables', label: 'Environment variables…', right: String(account.variables.length), run: (visit) => visit.open({ at: 'variables', account }) },
      ...(account.isOn ? [{ id: 'models', label: 'Models…', run: (visit: AccountsVisit) => visit.open({ at: 'models', account }) }] : []),
      { id: 'reset', label: 'Reset to defaults…', isDanger: true, run: (visit) => visit.open({ at: 'reset', account }) },
      ...(acpAgentId && screen.added?.has(acpAgentId)
        ? [{
            id: 'remove',
            label: 'Remove',
            detail: AGENT_REMOVE_NOTE,
            isDanger: true,
            decides: true,
            run: (visit: AccountsVisit) => visit.removeAgent(account, acpAgentId),
          }]
        : []),
    ],
  };
}

function resetView(account: ProgramAccountSettings): View {
  return {
    title: `Reset ${account.name}?`,
    lines: [{ text: ACCOUNT_RESET_NOTE }],
    rows: [
      { id: 'keep', label: 'Leave it as it is', run: (visit) => visit.back() },
      {
        id: 'reset',
        label: 'Reset',
        isDanger: true,
        decides: true,
        run: (visit) => {
          const back = visit.backFromHere();
          visit.attempt(async () => {
            await resetProgramAccount(visit.call, account);
            await visit.read();
            back();
          }, `${account.name} is back at its defaults.`);
        },
      },
    ],
  };
}

function signOutView(account: ProgramAccountSettings): View {
  return {
    title: `Sign out of ${account.name}?`,
    lines: [{ text: 'Running conversations of this account stop. Their history stays.' }],
    rows: [
      { id: 'keep', label: 'Stay signed in', run: (visit) => visit.back() },
      {
        id: 'sign-out',
        label: 'Sign out',
        decides: true,
        run: (visit) => {
          const back = visit.backFromHere();
          visit.attempt(async () => {
            await signOutOfProgram(visit.call, account);
            await visit.readAgain(account);
            back();
          }, `Signed out of ${account.name}.`);
        },
      },
    ],
  };
}

function offView(account: ProgramAccountSettings): View {
  return {
    title: `Turn off ${account.name}?`,
    lines: [{ text: `${runningLine(account.running)} Its settings, sign-in and conversations stay.` }],
    rows: [
      { id: 'keep', label: 'Leave it on', run: (visit) => visit.back() },
      {
        id: 'off',
        label: 'Turn off',
        decides: true,
        run: (visit) => {
          const back = visit.backFromHere();
          visit.attempt(async () => {
            await changeProgramAccount(visit.call, account, { isOn: false });
            await visit.read();
            back();
          }, `${account.name} is off.`);
        },
      },
    ],
  };
}

/** The page of a field that is more than one line to type. */
function fieldView(account: ProgramAccountSettings, field: AccountField): View {
  const value = account.fields[field.id] ?? '';
  const set = (visit: AccountsVisit, next: string | null): void => {
    visit.back();
    visit.change(account, { fields: { [field.id]: next } });
  };
  if (field.kind === 'choice') {
    return {
      title: `${account.name}: ${field.label}`,
      lines: field.help ? [{ text: field.help }] : [],
      rows: (field.choices ?? []).map((choice) => ({
        id: `choice:${choice.value}`,
        label: choice.label,
        ...(choice.value === value ? { right: '✓' } : {}),
        run: (visit) => set(visit, choice.value || null),
      })),
    };
  }
  if (field.kind === 'secret') {
    return {
      title: `${account.name}: ${field.label}`,
      lines: [{ text: 'A value is stored. It is not shown.' }],
      rows: [
        { id: 'replace', label: 'Replace it…', run: (visit) => { visit.back(); visit.edit(fieldEditor(account, field, '')); } },
        { id: 'delete', label: 'Delete it', isDanger: true, decides: true, run: (visit) => set(visit, null) },
      ],
    };
  }
  const written = value.split('\n').filter((line) => line !== '');
  const edit = (at: number) => (visit: AccountsVisit): void => visit.edit({
    label: at < written.length ? `Argument ${at + 1}` : 'New argument',
    help: 'Passed on exactly as written. Empty takes it out.',
    before: written[at] ?? '',
    save: (_, text) => {
      const next = [...written.slice(0, at), ...(text ? [text] : []), ...written.slice(at + 1)];
      visit.change(account, { fields: { [field.id]: next.join('\n') || null } });
    },
  });
  return {
    title: `${account.name}: ${field.label}`,
    lines: field.help ? [{ text: field.help }] : [],
    rows: [
      ...written.map((line, at): Row => ({ id: `line:${at}`, label: line, run: edit(at) })),
      { id: 'add', label: 'Add an argument…', run: edit(written.length) },
    ],
  };
}

function variablesView(account: ProgramAccountSettings): View {
  return {
    title: `${account.name}: environment variables`,
    lines: [{ text: 'The program is started with these. Secret values are stored encrypted and never shown again.' }],
    rows: [
      ...account.variables.map(({ name, value, isStored }): Row => ({
        id: name,
        label: name,
        right: isStored ? 'stored' : value ?? '',
        run: (visit) => visit.open({ at: 'variable', account, name }),
      })),
      {
        id: ' add',
        label: 'Add a variable…',
        run: (visit) => visit.edit({
          label: 'Name of the variable',
          before: '',
          problemOf: (text) => (text.trim() === ''
            ? undefined
            : variableNameProblem(text.trim())
              ?? (account.variables.some(({ name }) => name === text.trim()) ? `${text.trim()} is there already.` : undefined)),
          save: (_, text) => { if (text.trim()) visit.open({ at: 'new-variable', account, name: text.trim() }); },
        }),
      },
    ],
  };
}

function valueEditor(account: ProgramAccountSettings, name: string, isSecret: boolean, before = '', pagesBack = 0): Omit<Editor, 'text'> {
  return {
    label: `Value of ${name}`,
    help: 'A reference into a password manager, like op://vault/item/field, is read at each start.',
    isHidden: isSecret && !before,
    before,
    problemOf: (text) => (text ? undefined : `Type the value of ${name}.`),
    save: (visit, text) => {
      if (pagesBack > 0) visit.back(pagesBack);
      visit.change(account, { variables: [{ name, value: text, isSecret }] });
    },
  };
}

function newVariableView(account: ProgramAccountSettings, name: string): View {
  return {
    title: `${account.name}: ${name}`,
    lines: [],
    rows: [
      { id: 'secret', label: 'Secret value…', detail: 'stored encrypted, never shown again', run: (visit) => visit.edit(valueEditor(account, name, true, '', 1)) },
      { id: 'plain', label: 'Value that may be shown…', run: (visit) => visit.edit(valueEditor(account, name, false, '', 1)) },
    ],
  };
}

function variableView(account: ProgramAccountSettings, name: string): View {
  const known = account.variables.find((variable) => variable.name === name);
  const { value, isSecret = true, isStored } = known ?? {};
  return {
    title: `${account.name}: ${name}`,
    lines: isStored ? [{ text: 'A value is stored. It is not shown.' }] : [],
    rows: !known ? [] : [
      { id: 'value', label: isStored ? 'Replace the value…' : 'Value…', ...(value ? { right: value } : {}), run: (visit) => visit.edit(valueEditor(account, name, isSecret, value)) },
      ...(!isStored && value !== undefined
        ? [{ id: 'secret', label: 'Secret', right: isSecret ? 'yes' : 'no', decides: true, run: (visit: AccountsVisit) => visit.change(account, { variables: [{ name, isSecret: !isSecret }] }) }]
        : []),
      {
        id: 'remove',
        label: 'Remove it',
        isDanger: true,
        decides: true,
        run: (visit) => { visit.back(); visit.change(account, { variables: [{ name, value: null }] }); },
      },
    ],
  };
}

function toggled(ids: readonly string[] | undefined, id: string): readonly string[] {
  return ids?.includes(id) ? ids.filter((other) => other !== id) : [...(ids ?? []), id];
}

function isFound(search: string, ...texts: ReadonlyArray<string | undefined>): boolean {
  const needle = search.trim().toLowerCase();
  return !needle || texts.some((text) => text?.toLowerCase().includes(needle));
}

function modelsView(screen: ProgramAccountsScreen, account: ProgramAccountSettings): View {
  const list = screen.models.get(keyOf(account));
  const { hidden, favourites, own } = account.models;
  return {
    title: `${account.name}: models`,
    lines: list ? (list.problem ? [{ text: list.problem.message, isWarning: true }] : []) : screen.statusNotice ? [] : [{ text: 'Reading the models…' }],
    search: screen.search,
    rows: [
      ...(list?.models ?? []).filter(({ id, displayName }) => isFound(screen.search, id, displayName)).map(({ id, displayName }): Row => ({
        id: `model:${id}`,
        label: displayName,
        right: [favourites?.includes(id) ? 'favorite' : '', hidden?.includes(id) ? 'hidden' : '', own?.some((model) => model.id === id) ? 'yours' : ''].filter(Boolean).join(', '),
        isMuted: hidden?.includes(id) === true,
        run: (visit) => visit.open({ at: 'model', account, model: id }),
      })),
      ...(screen.search ? [] : [{
        id: 'add',
        label: 'Add a model the program does not list…',
        run: (visit: AccountsVisit) => visit.edit({
          label: 'Model',
          help: 'Its id, as the program takes it.',
          before: '',
          save: (_, text) => {
            const id = text.trim();
            if (id) visit.change(account, { models: { own: [...(own ?? []), { id }] } }, `Added ${id}.`);
          },
        }),
      }]),
    ],
  };
}

function modelView(screen: ProgramAccountsScreen, account: ProgramAccountSettings, id: string): View {
  const wanted = account.models;
  const list = screen.models.get(keyOf(account));
  const name = list?.models.find((model) => model.id === id)?.displayName ?? id;
  const isFavourite = wanted.favourites?.includes(id) === true;
  const isHidden = wanted.hidden?.includes(id) === true;
  const mine = wanted.own?.find((model) => model.id === id);
  const save = (models: AccountModels) => (visit: AccountsVisit): void => visit.change(account, { models }, 'Saved.');
  const move = (by: -1 | 1) => (visit: AccountsVisit): void => {
    const order = movedOrder(list?.models ?? [], wanted, id, by);
    if (order) save({ order })(visit);
    else visit.say(by < 0 ? 'It is the first one.' : 'It is the last one.');
  };
  const setOwn = (visit: AccountsVisit, next: OwnModel): void => save({ own: (wanted.own ?? []).map((model) => (model.id === id ? next : model)) })(visit);
  return {
    title: `${account.name}: ${name}`,
    lines: name === id ? [] : [{ text: id }],
    rows: [
      { id: 'favourite', label: 'Favorite', right: isFavourite ? 'yes' : 'no', run: save({ favourites: toggled(wanted.favourites, id) }) },
      { id: 'up', label: 'Move up', run: move(-1) },
      { id: 'down', label: 'Move down', run: move(1) },
      ...(mine
        ? [
            {
              id: 'name',
              label: 'Name to show',
              right: mine.name ?? 'empty',
              run: (visit: AccountsVisit) => visit.edit({
                label: 'Name to show',
                before: mine.name ?? '',
                save: (_, text) => setOwn(visit, { id, ...(text.trim() ? { name: text.trim() } : {}), ...(mine.thinking ? { thinking: mine.thinking } : {}) }),
              }),
            },
            {
              id: 'thinking',
              label: 'Thinking levels',
              right: mine.thinking?.join(', ') ?? 'empty',
              run: (visit: AccountsVisit) => visit.edit({
                label: 'Thinking levels',
                help: 'From the least to the most, with commas between them. Example: low, medium, high',
                before: mine.thinking?.join(', ') ?? '',
                save: (_, text) => {
                  const thinking = typedLevels(text);
                  setOwn(visit, { id, ...(mine.name ? { name: mine.name } : {}), ...(thinking.length > 0 ? { thinking } : {}) });
                },
              }),
            },
            {
              id: 'remove',
              label: 'Remove it',
              isDanger: true,
              decides: true,
              run: (visit: AccountsVisit) => {
                visit.back();
                save({ own: (wanted.own ?? []).filter((model) => model.id !== id) })(visit);
              },
            },
          ]
        : [{ id: 'hidden', label: 'Hide it in the pickers', right: isHidden ? 'yes' : 'no', run: save({ hidden: toggled(wanted.hidden, id) }) }]),
    ],
  };
}

function agentsView(screen: ProgramAccountsScreen, accounts: readonly ProgramAccountSettings[]): View {
  const known = new Set(accounts.flatMap(({ acpAgentId }) => acpAgentId ?? []));
  return {
    title: 'Add an ACP agent',
    lines: screen.agents || screen.statusNotice ? [] : [{ text: 'Reading the public list of ACP agents…' }],
    search: screen.search,
    rows: [
      {
        id: ' command',
        label: 'By its command…',
        run: (visit) => visit.edit({
          label: 'Name of the agent',
          before: '',
          save: (_, name) => {
            if (!name.trim()) return;
            visit.edit({
              label: `Command or path of ${name.trim()}`,
              help: 'Its arguments are set on the next page.',
              before: '',
              save: (__, command) => { if (command.trim()) visit.addAgent(() => addTypedAgent(visit.call, { name, command, args: '' }, known)); },
            });
          },
        }),
      },
      ...(screen.agents ?? []).filter(({ id, name, description }) => isFound(screen.search, id, name, description)).map(({ id, name, description }): Row => ({
        id,
        label: name,
        ...(description ? { detail: description } : {}),
        ...(known.has(id) ? { right: 'added', isMuted: true } : {}),
        run: (visit) => { if (!known.has(id)) visit.addAgent(() => addPublicAgent(visit.call, id)); },
      })),
    ],
  };
}

const GONE: View = { title: 'Removed', lines: [{ text: 'This program was removed.' }], rows: [] };

/** Where a row stands on a page; missing when it is no longer there. */
function placeOf({ rows }: View, id: string | undefined): number | undefined {
  const at = rows.findIndex((row) => row.id === id);
  return at < 0 ? undefined : at;
}

/** The page that is shown. Rows come and go by themselves, so the selection stays on its row and not at its place. */
function shownView(tui: TuiSessionState, screen: ProgramAccountsScreen): View {
  const { page, isUsed }: Omit<PageOnPath, 'selectedIndex'> = screen.path.at(-1) ?? { page: { at: 'list' } };
  const view = viewOf(tui, screen, page);
  // These begin with rows that come late, such as the sign-in. Whoever has done nothing there yet begins with them.
  const beginsAtTop = !isUsed && (page.at === 'account' || page.at === 'models');
  if (!beginsAtTop) screen.selectedIndex = placeOf(view, screen.underSelection?.id) ?? screen.selectedIndex;
  return view;
}

function viewOf(tui: TuiSessionState, screen: ProgramAccountsScreen, page: AccountPage): View {
  const accounts = accountsNow(tui, screen);
  if (!('account' in page)) return page.at === 'agents' ? agentsView(screen, accounts) : listView(screen, accounts);
  const account = accounts.find((known) => sameProgram(known, page.account));
  if (!account) return GONE;
  switch (page.at) {
    case 'account':
      return accountView(tui, screen, account);
    case 'off':
      return offView(account);
    case 'reset':
      return resetView(account);
    case 'sign-out':
      return signOutView(account);
    case 'variables':
      return variablesView(account);
    case 'variable':
      return variableView(account, page.name);
    case 'new-variable':
      return newVariableView(account, page.name);
    case 'models':
      return modelsView(screen, account);
    case 'model':
      return modelView(screen, account, page.model);
    case 'field': {
      const field = shownFields(account.driverId, account.fields).find(({ id }) => id === page.field);
      return field ? fieldView(account, field) : GONE;
    }
  }
}

// --- The screen --------------------------------------------------------------------------------------

export function programAccountsOnScreen(tui: TuiSessionState, screen: ProgramAccountsScreen): PagesOnScreen & { readonly machine: string | undefined } {
  return { ...pagesOnScreen(screen, shownView(tui, screen)), machine: screen.answer?.list.machine };
}

/** `wanted`: the program that is selected. */
export function openProgramAccounts(tui: TuiSessionState, actions: Actions, wanted?: string): void {
  const screen: ProgramAccountsScreen = {
    kind: 'program-accounts',
    path: [{ page: { at: 'list' }, selectedIndex: 0 }],
    selectedIndex: 0,
    statuses: new Map(),
    asked: new Map(),
    limits: new Map(),
    limitReadings: new Map(),
    installs: new Map(),
    signIns: new Set(),
    models: new Map(),
    search: '',
    wanted,
  };
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  new AccountsVisit(tui, actions, screen).readAll();
}

/** The connection is back: what is shown is read again. */
export function refreshProgramAccounts(tui: TuiSessionState, actions: Actions): void {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'program-accounts') return;
  if (saysAway(screen.statusNotice)) screen.statusNotice = undefined;
  new AccountsVisit(tui, actions, screen).readAll();
}

/** The service sent the accounts: an agent that was added elsewhere is asked how it stands, whichever page is open. */
export function noteProgramAccounts(tui: TuiSessionState, actions: Actions): void {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind === 'program-accounts' && screen.answer) new AccountsVisit(tui, actions, screen).readNewStatuses();
}

/** Esc: out of the line that is typed in, then a page back. */
export function leaveProgramAccounts(tui: TuiSessionState, actions: Actions, screen: ProgramAccountsScreen): void {
  if (escapeOnPage(screen)) actions.renderNow();
  else new AccountsVisit(tui, actions, screen).back();
}

export function handleProgramAccountsKey(
  tui: TuiSessionState,
  actions: Actions,
  screen: ProgramAccountsScreen,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const visit = new AccountsVisit(tui, actions, screen);
  const shown = screen.path.at(-1);
  if (ev.char === ' ' && !screen.editor && shown?.page.at === 'list') {
    const row = shownView(tui, screen).rows[screen.selectedIndex];
    const account = visit.accounts.find((known) => keyOf(known) === row?.id);
    if (!account) return;
    // The one that was chosen is gone, and this one took its place.
    if (tui.rowsOnScreen.hasJustChanged()) visit.say('Press Space again: this just came up');
    else visit.turn(account, !account.isOn);
    return;
  }
  if (!pressOnPage(screen, () => shownView(tui, screen), visit, ev, nav)) return;
  if (shown) shown.isUsed = true;
  actions.renderNow();
}

export function pasteIntoProgramAccounts(tui: TuiSessionState, actions: Actions, screen: ProgramAccountsScreen, text: string): void {
  if (typeOnPage(screen, text, shownView(tui, screen).search !== undefined)) actions.renderNow();
}

export function clickProgramAccount(tui: TuiSessionState, actions: Actions, screen: ProgramAccountsScreen, hitId: string): void {
  if (selectClicked(screen, hitId)) handleProgramAccountsKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
