/**
 * The accounts of the outside programs as a screen of the terminal app: their list, a page for each with
 * all that can be set, and adding one. What is typed counts once Enter has saved it.
 */
import {
  accountRemoval,
  addProgramAccount,
  addPublicAgent,
  addTypedAgent,
  beginProgramSetup,
  changeProgramAccount,
  followProgramSetup,
  lastProgramModels,
  loadProgramAccount,
  loadProgramAccounts,
  loadPublicAgents,
  programAccountKey,
  removeProgramAccount,
  signInRef,
  signOutOfProgram,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  ACCOUNT_STATE_LABELS,
  accountMarks,
  accountNameProblem,
  fieldProblem,
  fieldValue,
  FIRST_ACCOUNT,
  isAccountOn,
  movedOrder,
  programAccountLine,
  PROGRAM_NAMES,
  runningLine,
  sameAccount,
  sameProgram,
  shownFields,
  typedLevels,
  variableNameProblem,
  type AccountChange,
  type AccountField,
  type AccountModels,
  type AccountRef,
  type OwnModel,
  type ProgramAccountList,
  type ProgramAccountSettings,
  type ProgramAccountStatus,
  type ProgramModels,
  type PublicAgent,
} from '@goodvibes/contracts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice, failure } from './modals/notice.ts';
import type { AccountsEditorView, AccountsLine, AccountsRow, AccountsView } from './modals/program-accounts.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

type AccountPage =
  | { readonly at: 'list' | 'programs' | 'agents' }
  | { readonly at: 'account' | 'off' | 'remove' | 'variables' | 'models'; readonly account: AccountRef }
  | { readonly at: 'field'; readonly account: AccountRef; readonly field: string }
  | { readonly at: 'variable' | 'new-variable'; readonly account: AccountRef; readonly name: string }
  | { readonly at: 'model'; readonly account: AccountRef; readonly model: string };

interface Editor {
  readonly label: string;
  readonly help?: string | undefined;
  readonly isHidden?: boolean | undefined;
  /** What it held when it was opened. */
  readonly before: string;
  text: string;
  /** Esc was pressed once with something typed. */
  isLeaving?: boolean | undefined;
  readonly problemOf?: ((text: string) => string | undefined) | undefined;
  readonly save: (visit: AccountsVisit, text: string) => void;
}

interface UsageWindow {
  readonly label: string;
  readonly usedPct?: number | undefined;
}

export interface ProgramAccountsScreen {
  readonly kind: 'program-accounts';
  /** The pages gone through to the one shown, each with the row that was selected on it. */
  readonly path: Array<{ readonly page: AccountPage; selectedIndex: number }>;
  selectedIndex: number;
  answer?: { readonly list: ProgramAccountList; readonly live: readonly ProgramAccountSettings[] | undefined } | undefined;
  readonly statuses: Map<string, ProgramAccountStatus>;
  readonly limits: Map<string, readonly UsageWindow[]>;
  readonly models: Map<string, ProgramModels>;
  agents?: readonly PublicAgent[] | undefined;
  search: string;
  editor?: Editor | undefined;
  statusNotice?: string | undefined;
}

type Row = AccountsRow & { readonly run?: ((visit: AccountsVisit) => void) | undefined };
interface View extends Omit<AccountsView, 'rows'> {
  readonly rows: readonly Row[];
}
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal' | 'openWorkspaceModal'>;

const keyOf = (account: AccountRef): string => programAccountKey(signInRef(account));

/** What the service has sent since is newer than the answer. */
function accountsNow(tui: TuiSessionState, { answer }: ProgramAccountsScreen): readonly ProgramAccountSettings[] {
  const live = tui.client.getState().programAccounts;
  return (answer && (live === undefined || answer.live === live) ? answer.list.accounts : live) ?? [];
}

/** One visit to the screen; it has ended when another screen or another host is shown. */
class AccountsVisit {
  private readonly client: TuiSessionState['client'];
  private readonly hostGen: number;

  constructor(
    readonly tui: TuiSessionState,
    readonly actions: Actions,
    readonly screen: ProgramAccountsScreen,
  ) {
    this.client = tui.client;
    this.hostGen = tui.hostGen;
  }

  readonly call: ProgramRpcCall = (method, params, options) => this.client.call(method, params, options);

  readonly isOver = (): boolean =>
    this.tui.closed || this.tui.hostGen !== this.hostGen || this.tui.activeWorkspaceModal !== this.screen;

  say(text: string | undefined): void {
    if (this.isOver()) return;
    this.screen.statusNotice = text;
    this.actions.renderNow();
  }

  /** Does something the service may refuse, and says so then. */
  attempt(work: () => Promise<unknown>, said?: string): void {
    void work().then(
      () => { if (said) this.say(doneNotice(said)); },
      (err: unknown) => this.say(failure(err)),
    );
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

  async readStatus(account: AccountRef): Promise<void> {
    const status = await loadProgramAccount(this.call, signInRef(account));
    this.screen.statuses.set(keyOf(account), status);
    if (!this.isOver()) this.actions.renderNow();
  }

  /** A program that does not answer is no reason to leave the others out. */
  readStatuses(): void {
    for (const account of this.accounts) if (account.isOn) void this.readStatus(account).catch(() => {});
  }

  async readLimits({ driverId, id }: AccountRef): Promise<void> {
    if (driverId === 'acp') return;
    const { usage } = await this.call('drivers.usage', { driverId, profileId: id }) as { usage: ReadonlyArray<{ readonly windows: readonly UsageWindow[] }> };
    this.screen.limits.set(keyOf({ driverId, id }), usage[0]?.windows ?? []);
    if (!this.isOver()) this.actions.renderNow();
  }

  async readModels({ driverId, acpAgentId, id }: AccountRef): Promise<void> {
    const list = await lastProgramModels(this.call, { driverId, acpAgentId, accountId: id }, true);
    this.screen.models.set(keyOf({ driverId, acpAgentId, id }), list);
    if (!this.isOver()) this.actions.renderNow();
  }

  open(page: AccountPage, selectedIndex = 0): void {
    const { screen } = this;
    const shown = screen.path.at(-1);
    if (shown) shown.selectedIndex = screen.selectedIndex;
    screen.path.push({ page, selectedIndex });
    screen.selectedIndex = selectedIndex;
    this.clear();
    if (page.at === 'account') {
      if (this.accounts.find((account) => sameAccount(account, page.account))?.isOn) {
        void this.readStatus(page.account).catch(() => {});
        void this.readLimits(page.account).catch(() => {});
      }
    } else if (page.at === 'models') {
      this.attempt(() => this.readModels(page.account));
    } else if (page.at === 'agents') {
      this.attempt(async () => { screen.agents = await loadPublicAgents(this.call).then((agents) => agents.filter(({ command }) => command)); });
    }
    this.actions.renderNow();
  }

  /** Goes back `pages` pages; from the first one the screen closes. */
  back(pages = 1): void {
    const { path } = this.screen;
    if (path.length <= pages) {
      this.actions.closeModal(null);
      return;
    }
    path.splice(-pages);
    this.screen.selectedIndex = path.at(-1)?.selectedIndex ?? 0;
    this.clear();
    this.actions.renderNow();
  }

  private clear(): void {
    this.screen.editor = undefined;
    this.screen.search = '';
    this.screen.statusNotice = undefined;
  }

  edit(editor: Omit<Editor, 'text'>): void {
    this.screen.statusNotice = undefined;
    this.screen.editor = { ...editor, text: editor.before };
    this.actions.renderNow();
  }

  /** The editor stays open until the service has taken the change. */
  change(account: ProgramAccountSettings, change: AccountChange, said = `Saved. It counts from the next message with ${change.name ?? account.name}.`): void {
    this.attempt(async () => {
      await changeProgramAccount(this.call, account, change);
      this.screen.editor = undefined;
      await this.read();
      if (change.models) await this.readModels(account);
      else if (change.isOn !== false) void this.readStatus(account).catch(() => {});
    }, said);
  }

  turn(account: ProgramAccountSettings, isOn: boolean): void {
    if (isOn) this.change(account, { isOn }, `${account.name} is on.`);
    else this.attempt(async () => {
      await this.read();
      if (!this.isOver()) this.open({ at: 'off', account });
    });
  }

  install(account: ProgramAccountSettings): void {
    this.attempt(async () => {
      const begun = await beginProgramSetup(this.call, 'install', account.driverId);
      await followProgramSetup(this.call, begun, ({ job }) => this.say(
        job?.status === 'done' ? doneNotice(job.message) : job?.status === 'failed' ? failedNotice(job.message) : job?.message,
      ), this.isOver);
      await this.readStatus(account);
    });
  }

  signIn(account: ProgramAccountSettings): void {
    void this.actions.openWorkspaceModal('providers', {
      initialQuery: account.acpAgentId ?? account.driverId,
      initialTab: 'subscriptions',
      signInTo: signInRef(account),
    });
  }

  added(account: AccountRef): void {
    this.attempt(async () => {
      await this.read();
      if (this.isOver()) return;
      this.back(this.screen.path.length - 1);
      this.open({ at: 'account', account });
      this.say(doneNotice('Added. Sign in next, or change its settings first.'));
    });
  }
}

// --- What each page shows ----------------------------------------------------------------------------

function markedName(account: ProgramAccountSettings, accounts: readonly ProgramAccountSettings[]): string {
  const mark = accountMarks(accounts.filter((other) => sameProgram(other, account))).get(account);
  return mark ? `${mark}  ${account.name}` : account.name;
}

function listView(screen: ProgramAccountsScreen, accounts: readonly ProgramAccountSettings[]): View {
  return {
    title: '',
    lines: screen.answer || accounts.length > 0 ? [] : [{ text: 'Reading the accounts…' }],
    rows: [
      ...accounts.map((account): Row => {
        const status = screen.statuses.get(keyOf(account));
        return {
          id: keyOf(account),
          label: markedName(account, accounts),
          ...(account.isOn && status?.version ? { detail: status.version } : {}),
          right: !account.isOn ? 'off' : account.problem ? 'cannot be used' : status ? ACCOUNT_STATE_LABELS[status.state] : '',
          isMuted: !account.isOn || status?.state === 'not-installed',
          run: (visit) => visit.open({ at: 'account', account }),
        };
      }),
      ...(accounts.length > 0 ? [{ id: 'add', label: 'Add an account…', run: (visit: AccountsVisit) => visit.open({ at: 'programs' }) }] : []),
    ],
    keys: [['space', 'on or off']],
  };
}

function fieldRow(account: ProgramAccountSettings, field: AccountField, shortensAt: number | 'off' | undefined): Row {
  const value = account.fields[field.id] ?? '';
  const row = { id: field.id, label: field.label };
  if (field.kind === 'switch') {
    const isOn = fieldValue(field, account.fields) === 'on';
    return { ...row, right: isOn ? 'on' : 'off', run: (visit) => visit.change(account, { fields: { [field.id]: isOn ? 'off' : 'on' } }) };
  }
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
  const status = screen.statuses.get(key);
  const limits = screen.limits.get(key) ?? [];
  const { projectId } = getActiveSession(tui);
  const project = tui.client.getState().projects.find(({ id }) => id === projectId);
  const isFirst = account.id === FIRST_ACCOUNT;
  const lines: AccountsLine[] = account.isOn
    ? [
        ...(status ? [{ text: [programAccountLine(status), status.version ? `Version ${status.version}` : ''].filter(Boolean).join('. ') }] : []),
        ...(limits.length > 0
          ? [{ text: `Limits: ${limits.map(({ label, usedPct }) => `${label} ${usedPct === undefined ? 'ok' : `${Math.round(usedPct)}% used`}`).join(', ')}` }]
          : []),
        ...(account.problem ? [{ text: account.problem, isWarning: true }] : []),
        ...(account.warning ? [{ text: account.warning }] : []),
      ]
    : [{ text: 'This account is off. No conversation can use it.' }];
  const canInstall = status?.state === 'not-installed' && !account.fields['path'] && (account.driverId === 'claude-code' || account.driverId === 'antigravity');
  return {
    title: account.name,
    lines,
    rows: [
      ...(account.isOn && canInstall ? [{ id: 'install', label: 'Install it', run: (visit: AccountsVisit) => visit.install(account) }] : []),
      ...(account.isOn && status && status.methods.length > 0
        ? [{ id: 'sign-in', label: status.state === 'signed-in' ? 'Sign in with another account…' : 'Sign in…', run: (visit: AccountsVisit) => visit.signIn(account) }]
        : []),
      ...(account.isOn && status?.canSignOut
        ? [{
            id: 'sign-out',
            label: 'Sign out',
            run: (visit: AccountsVisit) => visit.attempt(async () => {
              await signOutOfProgram(visit.call, signInRef(account));
              await visit.readStatus(account);
            }, `Signed out of ${account.name}.`),
          }]
        : []),
      ...(account.isOn && account.canReadAgain
        ? [{ id: 'read-again', label: 'Read the password manager again', run: (visit: AccountsVisit) => visit.attempt(() => visit.read(true)) }]
        : []),
      { id: 'on', label: 'Use this account', right: account.isOn ? 'on' : 'off', run: (visit) => visit.turn(account, !account.isOn) },
      ...(account.isOn && project
        ? [{
            id: 'project',
            label: `Use it in ${project.name}`,
            right: isAccountOn(account, project.id) ? 'on' : 'off',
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
          problemOf: (text) => accountNameProblem(account, text, visit.accounts),
          save: (_, text) => visit.change(account, { name: text.trim() }),
        }),
      },
      ...shownFields(account, account.fields).map((field) => fieldRow(account, field, screen.answer?.list.shortening[account.id])),
      { id: 'variables', label: 'Environment variables…', right: String(account.variables.length), run: (visit) => visit.open({ at: 'variables', account }) },
      ...(account.isOn ? [{ id: 'models', label: 'Models…', run: (visit: AccountsVisit) => visit.open({ at: 'models', account }) }] : []),
      {
        id: 'remove',
        label: isFirst ? 'Reset to defaults…' : 'Remove account…',
        isDanger: true,
        run: (visit) => visit.attempt(async () => {
          await visit.read();
          if (!visit.isOver()) visit.open({ at: 'remove', account }, 0);
        }),
      },
    ],
  };
}

function removeView(account: ProgramAccountSettings, accounts: readonly ProgramAccountSettings[]): View {
  const { title, message, confirm, canSignOut } = accountRemoval(account, accounts);
  const remove = (signOut: boolean) => (visit: AccountsVisit): void => visit.attempt(async () => {
    await removeProgramAccount(visit.call, account, signOut);
    await visit.read();
    visit.back(account.id === FIRST_ACCOUNT ? 1 : 2);
  }, account.id === FIRST_ACCOUNT ? `${account.name} is back at its defaults.` : `${account.name} was removed.`);
  return {
    title,
    lines: [{ text: message }],
    rows: [
      { id: 'keep', label: 'Leave it as it is', run: (visit) => visit.back() },
      { id: 'remove', label: confirm, isDanger: true, run: remove(false) },
      ...(canSignOut ? [{ id: 'remove-sign-out', label: 'Remove and sign out', isDanger: true, run: remove(true) }] : []),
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
        run: (visit) => visit.attempt(async () => {
          await changeProgramAccount(visit.call, account, { isOn: false });
          await visit.read();
          visit.back();
        }, `${account.name} is off.`),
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
        { id: 'delete', label: 'Delete it', isDanger: true, run: (visit) => set(visit, null) },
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
        ? [{ id: 'secret', label: 'Secret', right: isSecret ? 'yes' : 'no', run: (visit: AccountsVisit) => visit.change(account, { variables: [{ name, value, isSecret: !isSecret }] }) }]
        : []),
      {
        id: 'remove',
        label: 'Remove it',
        isDanger: true,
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
    lines: list ? (list.problem ? [{ text: list.problem.message, isWarning: true }] : []) : [{ text: 'Reading the models…' }],
    search: screen.search,
    rows: [
      ...(list?.models ?? []).filter(({ id, displayName }) => isFound(screen.search, id, displayName)).map(({ id, displayName }): Row => ({
        id: `model:${id}`,
        label: displayName,
        right: [favourites?.includes(id) ? 'favourite' : '', hidden?.includes(id) ? 'hidden' : '', own?.some((model) => model.id === id) ? 'yours' : ''].filter(Boolean).join(', '),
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
      { id: 'favourite', label: 'Favourite', right: isFavourite ? 'yes' : 'no', run: save({ favourites: toggled(wanted.favourites, id) }) },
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

function programsView(accounts: readonly ProgramAccountSettings[]): View {
  return {
    title: 'Add an account',
    lines: [{ text: 'Another account of a program has its own sign-in, limits and settings.' }],
    rows: [
      ...accounts.filter(({ id }) => id === FIRST_ACCOUNT).map((first): Row => ({
        id: keyOf(first),
        label: first.driverId === 'acp' ? first.name : PROGRAM_NAMES[first.driverId],
        run: (visit) => visit.edit({
          label: `Name of the new ${first.driverId === 'acp' ? first.name : PROGRAM_NAMES[first.driverId]} account`,
          help: 'Example: Work',
          before: '',
          problemOf: (text) => (text ? accountNameProblem({ ...first, id: 'new' }, text, visit.accounts) : undefined),
          save: (_, text) => {
            if (text.trim()) visit.attempt(async () => visit.added(await addProgramAccount(visit.call, first, { name: text.trim() })));
          },
        }),
      })),
      { id: 'agent', label: 'Another ACP agent…', run: (visit) => visit.open({ at: 'agents' }) },
    ],
  };
}

function agentsView(screen: ProgramAccountsScreen, accounts: readonly ProgramAccountSettings[]): View {
  const known = new Set(accounts.flatMap(({ acpAgentId }) => acpAgentId ?? []));
  const add = (visit: AccountsVisit, adding: () => Promise<string>): void =>
    visit.attempt(async () => visit.added({ driverId: 'acp', acpAgentId: await adding(), id: FIRST_ACCOUNT }));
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
              save: (__, command) => { if (command.trim()) add(visit, () => addTypedAgent(visit.call, { name, command, args: '' }, known)); },
            });
          },
        }),
      },
      ...(screen.agents ?? []).filter(({ id, name, description }) => isFound(screen.search, id, name, description)).map(({ id, name, description }): Row => ({
        id,
        label: name,
        ...(description ? { detail: description } : {}),
        ...(known.has(id) ? { right: 'added', isMuted: true } : {}),
        run: (visit) => { if (!known.has(id)) add(visit, () => addPublicAgent(visit.call, id)); },
      })),
    ],
  };
}

const GONE: View = { title: 'Removed', lines: [{ text: 'This account was removed.' }], rows: [] };

function shownView(tui: TuiSessionState, screen: ProgramAccountsScreen): View {
  const accounts = accountsNow(tui, screen);
  const page: AccountPage = screen.path.at(-1)?.page ?? { at: 'list' };
  if (!('account' in page)) {
    if (page.at === 'programs') return programsView(accounts);
    return page.at === 'agents' ? agentsView(screen, accounts) : listView(screen, accounts);
  }
  const account = accounts.find((known) => sameAccount(known, page.account));
  if (!account) return GONE;
  switch (page.at) {
    case 'account':
      return accountView(tui, screen, account);
    case 'off':
      return offView(account);
    case 'remove':
      return removeView(account, accounts);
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
      const field = shownFields(account, account.fields).find(({ id }) => id === page.field);
      return field ? fieldView(account, field) : GONE;
    }
  }
}

// --- The screen --------------------------------------------------------------------------------------

/** What is drawn; everything that can change on the screen is in it. */
export function programAccountsOnScreen(tui: TuiSessionState, screen: ProgramAccountsScreen): {
  readonly view: AccountsView;
  readonly machine: string | undefined;
  readonly selectedIndex: number;
  readonly editor: AccountsEditorView | undefined;
  readonly notice: string | undefined;
} {
  const { editor } = screen;
  return {
    view: shownView(tui, screen),
    machine: screen.answer?.list.machine,
    selectedIndex: screen.selectedIndex,
    editor: editor && {
      label: editor.label,
      help: editor.help,
      isHidden: editor.isHidden === true,
      text: editor.text,
      problem: editor.problemOf?.(editor.text),
    },
    notice: screen.statusNotice,
  };
}

/** `wanted`: the program whose first account is selected. */
export function openProgramAccounts(tui: TuiSessionState, actions: Actions, wanted?: string): void {
  const screen: ProgramAccountsScreen = {
    kind: 'program-accounts',
    path: [{ page: { at: 'list' }, selectedIndex: 0 }],
    selectedIndex: 0,
    statuses: new Map(),
    limits: new Map(),
    models: new Map(),
    search: '',
  };
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  const visit = new AccountsVisit(tui, actions, screen);
  visit.attempt(async () => {
    await visit.read();
    if (visit.isOver()) return;
    const at = visit.accounts.findIndex(({ driverId }) => driverId === wanted);
    if (at > 0 && screen.path.length === 1 && screen.selectedIndex === 0) screen.selectedIndex = at;
    visit.readStatuses();
    actions.renderNow();
  });
}

/** Esc: out of the line that is typed in, then a page back. */
export function leaveProgramAccounts(tui: TuiSessionState, actions: Actions, screen: ProgramAccountsScreen): void {
  const { editor } = screen;
  if (editor && editor.text !== editor.before && !editor.isLeaving) {
    editor.isLeaving = true;
    screen.statusNotice = 'Esc again drops what you typed. Enter keeps it.';
  } else if (editor) {
    screen.editor = undefined;
    screen.statusNotice = undefined;
  } else if (screen.search) {
    screen.search = '';
    screen.selectedIndex = 0;
  } else {
    new AccountsVisit(tui, actions, screen).back();
    return;
  }
  actions.renderNow();
}

export function typeInProgramAccounts(actions: Actions, screen: ProgramAccountsScreen, text: string, isSearchable: boolean): void {
  if (screen.editor) {
    screen.editor.text += text;
    screen.editor.isLeaving = false;
  } else if (isSearchable) {
    screen.search += text;
    screen.selectedIndex = 0;
  } else {
    return;
  }
  screen.statusNotice = undefined;
  actions.renderNow();
}

export function handleProgramAccountsKey(
  tui: TuiSessionState,
  actions: Actions,
  screen: ProgramAccountsScreen,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const { editor } = screen;
  const visit = new AccountsVisit(tui, actions, screen);
  if (editor) {
    if (ev.name === 'return') {
      if (editor.problemOf?.(editor.text)) return;
      if (editor.text === editor.before && editor.before) screen.editor = undefined;
      else editor.save(visit, editor.text);
    } else if (ev.name === 'backspace') {
      editor.text = deleteLastCodePoint(editor.text);
    } else if (ev.ctrl && ev.name === 'u') {
      editor.text = '';
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      typeInProgramAccounts(actions, screen, ev.char, false);
      return;
    }
    actions.renderNow();
    return;
  }

  const { rows, search } = shownView(tui, screen);
  const last = Math.max(0, rows.length - 1);
  const selected = Math.min(last, screen.selectedIndex);
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    screen.selectedIndex = Math.max(0, selected - (ev.name === 'home' ? last : ev.name === 'pageup' ? 5 : 1));
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    screen.selectedIndex = Math.min(last, selected + (ev.name === 'end' ? last : ev.name === 'pagedown' ? 5 : 1));
  } else if (nav === 'choose' || ev.name === 'return') {
    screen.selectedIndex = selected;
    screen.statusNotice = undefined;
    rows[selected]?.run?.(visit);
  } else if (ev.name === 'backspace' && screen.search) {
    screen.search = deleteLastCodePoint(screen.search);
    screen.selectedIndex = 0;
  } else if (ev.char === ' ' && screen.path.at(-1)?.page.at === 'list') {
    const account = visit.accounts[selected];
    if (account) visit.turn(account, !account.isOn);
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    typeInProgramAccounts(actions, screen, ev.char, search !== undefined);
    return;
  } else {
    return;
  }
  actions.renderNow();
}

export function pasteIntoProgramAccounts(tui: TuiSessionState, actions: Actions, screen: ProgramAccountsScreen, text: string): void {
  typeInProgramAccounts(actions, screen, text, shownView(tui, screen).search !== undefined);
}

export function clickProgramAccount(tui: TuiSessionState, actions: Actions, screen: ProgramAccountsScreen, hitId: string): void {
  const at = hitId.startsWith('paccount:') ? Number.parseInt(hitId.slice('paccount:'.length), 10) : Number.NaN;
  if (screen.editor || !Number.isInteger(at)) return;
  screen.selectedIndex = at;
  handleProgramAccountsKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
