/**
 * The accounts of the outside programs on the login screen, and signing in to them and to MCP servers:
 * those in the programs' own settings, and those of GoodVibes.
 */
import {
  answerProgramSignIn,
  cancelProgramSignIn,
  chooseForProgramServer,
  followProgramSignIn,
  loadProgramAccount,
  loadProgramAccounts,
  signInToMcpServer,
  signInToProgramServer,
  signOutOfMcpServer,
  signOutOfProgram,
  startProgramSignIn,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  isSameServer,
  isSignInLink,
  isSignInOver,
  programKey,
  programServerActions,
  signInElsewhere,
  type DriverId,
  type McpServerSignIn,
  type ProgramAccountStatus,
  type ProgramRef,
  type ProgramServerAction,
  type ProgramServerRef,
  type ProgramSignIn,
  type SignInAnswer,
} from '@goodvibes/contracts';
import { isReachedOverSsh } from '../program-login.ts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import {
  isModalInFlight,
  listStep,
  readMcpServers,
  reconcileProviderSelection,
  setModalInFlight,
  showMcpServers,
  type ModalKeyEvent,
  type ModalNav,
} from './modal-keys/loaders.ts';
import { fieldToFill, filterProviderModalEntries, type ProviderModalEntry } from './modals.ts';
import { copyNotice, doneNotice, failedNotice, failure } from './modals/notice.ts';
import { copyToClipboard } from './selection-clipboard.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { pressedInLine } from './text-input-line.ts';

type LoginScreen = Extract<ActiveWorkspaceModal, { kind: 'providers' }>;
type ServerScreen = Extract<ActiveWorkspaceModal, { kind: 'program-server' }>;
type McpScreen = Extract<ActiveWorkspaceModal, { kind: 'mcp' }>;
type SignInScreen = LoginScreen | ServerScreen | McpScreen;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'openInBrowser' | 'lendTerminal'>;

/** Ctrl+\ gives a terminal back that a program does not leave by itself. */
const GIVE_BACK_KEY = '\x1c';

const keyOf = ({ driverId, acpAgentId }: ProgramRef): string => programKey(driverId, acpAgentId);

function accountEntries(account: ProgramRef, status: ProgramAccountStatus, models: readonly string[]): readonly ProviderModalEntry[] {
  if (status.state === 'not-installed') return [];
  const id = account.acpAgentId ?? account.driverId;
  const name = sanitizeDisplayText(status.name);
  const shared = { configured: status.state === 'signed-in', defaultModels: models, modelCount: models.length };
  if (status.methods.length === 0) return [{ ...shared, id, displayName: name, program: { account, status } }];
  return status.methods.map((method, index) => ({
    ...shared,
    id: index === 0 ? id : `${id}-${method.id}`,
    displayName: `${name} (${sanitizeDisplayText(method.label)})`,
    program: { account, status, method },
  }));
}

/** Cancels a sign-in, and says how it stands then: it can have ended by itself just before. */
export async function cancelledSignIn(call: ProgramRpcCall, id: string): Promise<string> {
  return await cancelProgramSignIn(call, id) ? 'The sign-in was cancelled.' : 'The sign-in was over already.';
}

/** One visit to a screen that shows a sign-in; it has ended when another screen or another host is shown. */
class SignInVisit {
  protected readonly client: TuiSessionState['client'];
  private readonly hostGen: number;

  constructor(
    protected readonly tui: TuiSessionState,
    protected readonly actions: Actions,
    private readonly screen: SignInScreen,
  ) {
    this.client = tui.client;
    this.hostGen = tui.hostGen;
  }

  readonly call: ProgramRpcCall = (method, params, options) => this.client.call(method, params, options);

  /** The page a program opens can only return to it from a browser on its own machine. */
  get isRemote(): boolean {
    return this.tui.deps.sshActive === true || this.client.getActiveRoute()?.kind !== 'loopback' || isReachedOverSsh();
  }

  readonly isOver = (): boolean =>
    this.tui.closed || this.tui.hostGen !== this.hostGen || this.tui.activeWorkspaceModal !== this.screen;

  say(text: string | undefined): void {
    if (this.isOver()) return;
    this.screen.statusNotice = text === undefined ? undefined : sanitizeDisplayText(text);
    this.actions.renderNow();
  }

  readonly sayError = (err: unknown): void => this.say(failure(err));

  /** Shows what has changed on the screen, when it is still there. */
  render(): void {
    if (!this.isOver()) this.actions.renderNow();
  }

  /** Over SSH it would open on the wrong machine; the link can be copied there. */
  openPage(url: string): void {
    if (!isReachedOverSsh()) this.actions.openInBrowser(url);
  }

  /** Cancels one that runs on another device. */
  async cancelElsewhere(id: string): Promise<void> {
    const spendAgain = this.tui.onePress.spend();
    this.say('Cancelling the sign-in…');
    const said = await cancelledSignIn(this.call, id);
    // The same key begins one here now.
    spendAgain();
    this.say(said);
  }

  /** Shows a sign-in until it is over. One that was asked for just now opens its pages. */
  async follow(name: string, begun: ProgramSignIn, opensPages: boolean): Promise<void> {
    if (this.isOver()) return;
    const { screen } = this;
    // Each screen says of one on another device that it runs, and offers to cancel it.
    if (begun.isElsewhere) {
      await followProgramSignIn(this.call, begun, () => {}, this.isOver);
      return;
    }
    screen.mode = 'sign-in';
    screen.codeDraft = '';
    screen.statusNotice = undefined;
    const opened = new Set<string>();
    const isGone = (): boolean => this.isOver() || (screen.programSignIn !== undefined && screen.programSignIn.signIn.id !== begun.id);
    let terminal: string | undefined;
    const ended = await followProgramSignIn(this.call, begun, (signIn) => {
      if (isGone()) return;
      const { step } = signIn;
      const filled = screen.programSignIn?.signIn.id === signIn.id ? screen.programSignIn.filled : {};
      screen.programSignIn = { name, signIn, filled };
      if (opensPages && step?.kind === 'page' && !step.needsConsent && !opened.has(step.url)) {
        opened.add(step.url);
        this.openPage(step.url);
      }
      if (step?.kind === 'terminal' && terminal !== step.ptyId) {
        terminal = step.ptyId;
        this.handOver(name, signIn.id, step.ptyId);
      }
      this.actions.renderNow();
    }, isGone);
    if (isGone()) return;
    screen.mode = 'browse';
    screen.programSignIn = undefined;
    screen.codeDraft = '';
    this.say(
      ended?.state === 'signed-in' ? doneNotice(`Signed in to ${name}`)
        : ended?.state === 'cancelled' ? 'The sign-in was cancelled.'
          : failedNotice(this.whyNot(name, ended?.error)),
    );
  }

  protected whyNot(name: string, error: string | undefined): string {
    return error ??`The sign-in to ${name} did not succeed.`;
  }

  /** Connects the user's own terminal to the program, until the program ends. */
  private handOver(name: string, signInId: string, ptyId: string): void {
    const { client, tui } = this;
    let position = 0;
    let isHydrated = false;
    const waiting: Array<{ chunk: string; offset: number }> = [];
    const write = (chunk: string, offset: number): void => {
      const fresh = chunk.slice(Math.max(0, chunk.length - (offset - position)));
      if (offset <= position || !fresh) return;
      position = offset;
      tui.writeStdout(fresh);
    };
    const fit = (): void => {
      const { cols, rows } = tui.getSize();
      void client.call('pty.resize', { ptyId, cols, rows }).catch(() => {});
    };
    let giveBack = (): void => {};
    const stopListening = client.subscribeEvents(({ event }) => {
      if (event.type === 'pty.output' && event.ptyId === ptyId) {
        if (isHydrated) write(event.chunk, event.offset ?? position + event.chunk.length);
        else waiting.push({ chunk: event.chunk, offset: event.offset ?? 0 });
      } else if (event.type === 'pty.exited' && event.ptyId === ptyId) {
        giveBack();
      }
    });
    const takeBack = this.actions.lendTerminal((typed) => {
      if (typed.includes(GIVE_BACK_KEY)) {
        giveBack();
        void cancelProgramSignIn(this.call, signInId).catch(this.sayError);
        return;
      }
      void client.call('pty.write', { ptyId, data: typed }).catch(() => giveBack());
    }, fit);
    giveBack = () => {
      giveBack = () => {};
      stopListening();
      // A link that the program has left open would go on over the whole screen.
      tui.writeStdout('\x1b]8;;\x1b\\');
      takeBack();
    };
    tui.writeStdout(`${sanitizeDisplayText(name)} asks its questions here. Ctrl+\\ cancels the sign-in.\r\n\r\n`);
    fit();
    void client.call<{ buffer?: string; vtBuffer?: string; totalChars?: number }>('pty.buffer', { ptyId }).then((read) => {
      const text = read.vtBuffer ?? read.buffer?.replace(/\r?\n/g, '\r\n') ?? '';
      position = read.totalChars ?? 0;
      tui.writeStdout(text);
      isHydrated = true;
      for (const { chunk, offset } of waiting) write(chunk, offset);
    }).catch(() => giveBack());
  }

  answer(given: SignInAnswer): void {
    const shown = this.screen.programSignIn;
    if (!shown) return;
    this.screen.codeDraft = '';
    this.screen.statusNotice = undefined;
    this.actions.renderNow();
    void answerProgramSignIn(this.call, shown.signIn.id, given).then((signIn) => {
      if (this.isOver() || this.screen.programSignIn?.signIn.id !== signIn.id) return;
      this.screen.programSignIn = { ...this.screen.programSignIn, signIn };
      this.actions.renderNow();
    }).catch((err: unknown) => {
      if (this.screen.programSignIn?.signIn.id === shown.signIn.id) this.screen.programSignIn = { ...this.screen.programSignIn, filled: {} };
      this.sayError(err);
    });
  }
}

class LoginVisit extends SignInVisit {
  constructor(tui: TuiSessionState, actions: Actions, private readonly login: LoginScreen) {
    super(tui, actions, login);
  }

  /** Reads every account; each one shows as soon as its program has answered. */
  async readAll(onAccount: (status: ProgramAccountStatus, account: ProgramRef) => void): Promise<void> {
    const { drivers } = await this.client.call<{
      drivers: ReadonlyArray<{ id: DriverId; models?: readonly string[] }>;
    }>('drivers.status', {});
    const { accounts } = await loadProgramAccounts(this.call);
    const refs = accounts.filter(({ isOn }) => isOn).map(({ driverId, acpAgentId }): ProgramRef => ({ driverId, acpAgentId }));
    const keys = new Set(refs.map(keyOf));
    for (const key of this.tui.programAccounts.keys()) if (!keys.has(key)) this.tui.programAccounts.delete(key);
    await Promise.all(refs.map(async (account) => {
      const models = account.driverId === 'acp' ? [] : drivers.find(({ id }) => id === account.driverId)?.models ?? [];
      // A program that does not answer is no reason to leave the others out.
      const status = await this.read(account, models).catch(() => undefined);
      if (status) onAccount(status, account);
    }));
  }

  private read(account: ProgramRef, models = this.modelsOf(account)): Promise<ProgramAccountStatus | undefined> {
    return loadProgramAccount(this.call, account, (status) => this.showAccount(account, status, models), () => this.isOver());
  }

  private showAccount(account: ProgramRef, status: ProgramAccountStatus, models: readonly string[]): void {
    const { login, tui } = this;
    tui.programAccounts.set(keyOf(account), accountEntries(account, status, models));
    const focused = this.selectedId;
    login.providers = [
      ...login.providers.filter(({ program }) => !program),
      ...[...tui.programAccounts.values()].flat(),
    ];
    reconcileProviderSelection(login, focused);
    this.actions.renderNow();
  }

  select(account: ProgramRef): void {
    reconcileProviderSelection(this.login, this.tui.programAccounts.get(keyOf(account))?.[0]?.id);
  }

  private modelsOf(account: ProgramRef): readonly string[] {
    return this.tui.programAccounts.get(keyOf(account))?.[0]?.defaultModels ?? [];
  }

  async show(name: string, account: ProgramRef, begun: ProgramSignIn, opensPages: boolean): Promise<void> {
    const opKey = `sign-in:${begun.id}`;
    if (!opensPages && isModalInFlight(this.login, opKey)) return;
    setModalInFlight(this.login, opKey, true);
    try {
      await this.follow(name, begun, opensPages);
      if (!this.isOver()) await this.read(account);
    } finally {
      setModalInFlight(this.login, opKey, false);
    }
  }

  private get selectedId(): string | undefined {
    const { login } = this;
    return filterProviderModalEntries(login.providers, login.query, login.filter)[login.selectedIndex]?.id;
  }

  begin(name: string, account: ProgramRef, method: string | undefined): void {
    const opKey = `sign-in:start:${keyOf(account)}`;
    if (isModalInFlight(this.login, opKey)) return;
    setModalInFlight(this.login, opKey, true);
    const chosen = this.selectedId;
    const spendAgain = this.tui.onePress.spend();
    this.say(`Starting the sign-in to ${name}…`);
    void startProgramSignIn(this.call, account, { method, remote: this.isRemote })
      .finally(() => setModalInFlight(this.login, opKey, false))
      .then(async (begun) => {
        if (begun.isElsewhere) {
          await this.read(account);
          // The same key cancels it now.
          spendAgain();
          this.say(undefined);
        } else if (this.login.mode !== 'browse' || this.selectedId !== chosen) {
          // What is typed for something else mustn't end up in this sign-in.
          this.say(`The sign-in to ${name} can begin. Press Enter on it to go on.`);
          return;
        }
        await this.show(name, account, begun, !begun.isElsewhere);
      })
      .catch(this.sayError);
  }

  /** One that runs on another device. */
  cancel(account: ProgramRef, id: string): void {
    const opKey = `sign-in:cancel:${id}`;
    if (isModalInFlight(this.login, opKey)) return;
    setModalInFlight(this.login, opKey, true);
    void this.cancelElsewhere(id)
      .then(() => this.read(account))
      .catch(this.sayError)
      .finally(() => setModalInFlight(this.login, opKey, false));
  }

  useServersAgain(account: ProgramRef, servers: readonly ProgramServerRef[]): void {
    void Promise.all(servers.map((server) => chooseForProgramServer(this.call, server, 'use'))).then(async () => {
      this.say(doneNotice(`Used again: ${servers.map(({ name }) => name).join(', ')}`));
      await this.read(account);
    }).catch(this.sayError);
  }

  signOut(name: string, account: ProgramRef): Promise<void> {
    return signOutOfProgram(this.call, account).then(async () => {
      this.say(doneNotice(`Signed out of ${name}`));
      await this.read(account);
    }).catch(this.sayError);
  }
}

/** The MCP servers that GoodVibes connects itself. */
class McpVisit extends SignInVisit {
  constructor(tui: TuiSessionState, actions: Actions, private readonly mcp: McpScreen) {
    super(tui, actions, mcp);
  }

  protected override whyNot(name: string, error: string | undefined): string {
    return `The sign-in to ${name} failed${error ? `: ${error}` : '.'}`;
  }

  /** Shows how the servers stand now. Why a sign-in failed stands at its server. */
  private async read(id: string): Promise<void> {
    this.tui.mcpLoadSeq += 1;
    const read = await readMcpServers(this.tui);
    if (this.isOver()) return;
    showMcpServers(this.mcp, read);
    if (read.servers?.find((server) => server.id === id)?.signIn?.state === 'failed') this.mcp.statusNotice = undefined;
    this.actions.renderNow();
  }

  private run(id: string, what: string, work: () => Promise<void>): void {
    const opKey = `mcp:sign-in:${id}`;
    if (isModalInFlight(this.mcp, opKey)) return;
    setModalInFlight(this.mcp, opKey, true);
    void work()
      .catch((err: unknown) => this.say(failure(err, `${what} failed`)))
      .then(() => this.read(id))
      .finally(() => setModalInFlight(this.mcp, opKey, false));
  }

  signIn(id: string): void {
    const spendAgain = this.tui.onePress.spend();
    this.run(id, 'The sign-in', async () => {
      this.say(`Starting the sign-in to "${id}"…`);
      const begun = await signInToMcpServer(this.call, id, this.isRemote);
      if (!begun.isElsewhere) {
        await this.follow(`"${id}"`, begun, true);
        return;
      }
      // The list says that it runs and hears of its end by itself. The same key cancels it now.
      spendAgain();
      this.say(undefined);
    });
  }

  /** One that runs on another device. */
  cancel(id: string, signInId: string): void {
    this.run(id, 'Cancelling the sign-in', () => this.cancelElsewhere(signInId));
  }

  signOut(id: string): void {
    this.run(id, 'Signing out', async () => {
      this.say(`Signing out of "${id}"…`);
      await signOutOfMcpServer(this.call, id);
      this.say(doneNotice(`Signed out of "${id}"`));
    });
  }
}

/** Signs in, or cancels the sign-in that runs on another device. */
export function signInToMcp(tui: TuiSessionState, actions: Actions, screen: McpScreen, server: McpServerSignIn & { readonly id: string }): void {
  const visit = new McpVisit(tui, actions, screen);
  const running = signInElsewhere(server);
  if (running) visit.cancel(server.id, running.id);
  else visit.signIn(server.id);
}

export function signOutOfMcp(tui: TuiSessionState, actions: Actions, screen: McpScreen, id: string): void {
  new McpVisit(tui, actions, screen).signOut(id);
}

/** The accounts read earlier show at once with the other providers. */
export function knownProgramAccounts(tui: TuiSessionState): readonly ProviderModalEntry[] {
  return [...tui.programAccounts.values()].flat();
}

/** Asks the programs how their accounts stand. `wanted` is signed in to as soon as its program has answered. */
export function showProgramAccounts(tui: TuiSessionState, actions: Actions, screen: LoginScreen, wanted?: ProgramRef): void {
  const visit = new LoginVisit(tui, actions, screen);
  void visit.readAll((status, account) => {
    if (wanted && screen.mode === 'browse' && keyOf(account) === keyOf(wanted)) {
      visit.select(account);
      const [method] = status.methods;
      if (method) {
        visit.begin(status.name, account, method.id);
        return;
      }
    }
    // One that was started here earlier goes on. When another device does it, the row changes at its end.
    if (status.signIn && !isSignInOver(status.signIn) && screen.mode === 'browse') {
      void visit.show(status.name, account, status.signIn, false).catch(visit.sayError);
    }
    // A host of an older version has nothing to say here.
  }).catch(() => {});
}

/** Signs in, or cancels the sign-in that runs on another device. */
export function signInToProgram(tui: TuiSessionState, actions: Actions, screen: LoginScreen, entry: ProviderModalEntry): void {
  const { program } = entry;
  if (!program) return;
  const visit = new LoginVisit(tui, actions, screen);
  const { status, account, method } = program;
  const running = signInElsewhere(status);
  if (running) visit.cancel(account, running.id);
  else if (method) visit.begin(status.name, account, method.id);
  else if (status.help) visit.say(status.help);
}

/** The program gets the MCP servers back that the user did not want in GoodVibes. */
export function useProgramServersAgain(tui: TuiSessionState, actions: Actions, screen: LoginScreen, { program }: ProviderModalEntry): void {
  const names = program?.status.leftOutServers;
  if (!program || !names?.length) return;
  const { driverId } = program.status;
  new LoginVisit(tui, actions, screen).useServersAgain(program.account, names.map((name) => ({ driverId, name })));
}

/** Opens what can be done about an MCP server that needs a sign-in, from the line that says so. */
export function openProgramServer(tui: TuiSessionState, actions: Actions, server: ProgramServerRef): void {
  tui.keybindings.cancelLeader();
  tui.modalGen += 1;
  tui.activeWorkspaceModal = { kind: 'program-server', sessionId: tui.activeSessionId, server, selectedIndex: 0, mode: 'browse', codeDraft: '' };
  actions.renderNow();
}

/** What is known of the server on screen, and what can be done about it. */
export function programServerOnScreen(tui: TuiSessionState, { server, signInElsewhere: elsewhere }: ServerScreen) {
  const known = tui.client.getState().programServers?.find((other) => isSameServer(other, server));
  const choices: ReadonlyArray<{ readonly id: 'cancel' | ProgramServerAction['id']; readonly label: string }> = elsewhere === undefined
    ? programServerActions(server, known)
    : [{ id: 'cancel', label: 'Cancel the sign-in' }];
  return { known, isElsewhere: elsewhere !== undefined, choices };
}

/** Signs in to the server on screen. One that runs on another device can be cancelled from here until it is over. */
function signInToServerOnScreen(visit: SignInVisit, tui: TuiSessionState, screen: ServerScreen): void {
  if (isModalInFlight(screen, 'sign-in')) return;
  setModalInFlight(screen, 'sign-in', true);
  const { server } = screen;
  const spendAgain = tui.onePress.spend();
  visit.say(`Starting the sign-in to ${server.name}…`);
  void signInToProgramServer(visit.call, screen.sessionId, server, visit.isRemote)
    .finally(() => setModalInFlight(screen, 'sign-in', false))
    .then(async (begun) => {
      if (begun.isElsewhere) {
        screen.signInElsewhere = begun.id;
        // The same key cancels it now.
        spendAgain();
        visit.say(undefined);
      }
      await visit.follow(server.name, begun, true);
      if (begun.isElsewhere) endedElsewhere(visit, screen, begun.id);
    })
    .catch(visit.sayError);
}

function endedElsewhere(visit: SignInVisit, screen: ServerScreen, id: string): void {
  if (screen.signInElsewhere !== id) return;
  screen.signInElsewhere = undefined;
  visit.render();
}

export function handleProgramServerKey(tui: TuiSessionState, actions: Actions, screen: ServerScreen, ev: ModalKeyEvent, nav: ModalNav): void {
  if (screen.mode === 'sign-in') {
    handleSignInKey(tui, actions, screen, ev);
    return;
  }
  const { choices } = programServerOnScreen(tui, screen);
  const last = Math.max(0, choices.length - 1);
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    screen.selectedIndex = Math.max(0, screen.selectedIndex - listStep(ev));
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    screen.selectedIndex = Math.min(last, screen.selectedIndex + listStep(ev));
  } else if (nav === 'choose' || ev.name === 'return') {
    const choice = choices[Math.min(last, screen.selectedIndex)];
    if (!choice) return;
    const visit = new SignInVisit(tui, actions, screen);
    const { server, signInElsewhere: running } = screen;
    if (choice.id === 'sign-in') {
      signInToServerOnScreen(visit, tui, screen);
      return;
    }
    if (choice.id === 'cancel') {
      if (running === undefined) return;
      void visit.cancelElsewhere(running).then(() => endedElsewhere(visit, screen, running)).catch(visit.sayError);
      return;
    }
    screen.selectedIndex = 0;
    screen.statusNotice = undefined;
    void chooseForProgramServer(visit.call, server, choice.id).then(() => visit.render()).catch(visit.sayError);
  } else {
    return;
  }
  actions.renderNow();
}

export function signOutOfProgramAccount(tui: TuiSessionState, actions: Actions, screen: LoginScreen, entry: ProviderModalEntry): Promise<void> {
  const { program } = entry;
  const visit = new LoginVisit(tui, actions, screen);
  if (!program) return Promise.resolve();
  if (!program.status.canSignOut) {
    visit.say(program.status.help ?? `${program.status.name} cannot be signed out from here.`);
    return Promise.resolve();
  }
  visit.say(`Signing out of ${program.status.name}…`);
  return visit.signOut(program.status.name, program.account);
}

export function cancelShownSignIn(tui: TuiSessionState, actions: Actions, screen: SignInScreen): void {
  const shown = screen.programSignIn;
  if (!shown) return;
  const visit = new SignInVisit(tui, actions, screen);
  visit.say('Cancelling the sign-in…');
  void cancelProgramSignIn(visit.call, shown.signIn.id).catch(visit.sayError);
}

function copy(tui: TuiSessionState, visit: SignInVisit, text: string, what: string): void {
  void copyToClipboard(text, { writeTerminal: tui.writeStdout, cwd: tui.cwd }).then((outcome) => visit.say(copyNotice(outcome, what))).catch(visit.sayError);
}

/** The keys of a sign-in that is on screen. */
export function handleSignInKey(tui: TuiSessionState, actions: Actions, screen: SignInScreen, ev: ModalKeyEvent): void {
  const shown = screen.programSignIn;
  const step = shown?.signIn.step;
  if (!shown || !step || step.kind === 'terminal') return;
  const visit = new SignInVisit(tui, actions, screen);
  const agree = (): void => visit.answer({ kind: 'consent', agrees: true });

  if (ev.ctrl && ev.name === 'y') {
    if (step.kind === 'code') copy(tui, visit, step.code, 'the code');
    if (step.kind === 'form' && step.toCopy) copy(tui, visit, step.toCopy.text, step.toCopy.what);
    if (step.kind === 'page' && isSignInLink(step.url)) {
      copy(tui, visit, step.url, 'the link');
      if (step.needsConsent) agree();
    }
    return;
  }
  if (step.kind === 'code') return;
  if (step.kind === 'page' && step.needsConsent) {
    if (ev.name === 'return') {
      visit.openPage(step.url);
      agree();
    } else if (ev.char === 'n' && !ev.ctrl && !ev.alt) {
      visit.answer({ kind: 'consent', agrees: false });
    }
    return;
  }
  if (step.kind === 'page' && !step.bringsBack) return;
  if (ev.name === 'return') {
    const typed = screen.codeDraft.trim();
    if (step.kind === 'page') {
      if (typed) visit.answer({ kind: 'text', text: typed });
      return;
    }
    const field = fieldToFill(shown);
    if (!field || (!typed && !field.isStored && !field.isOptional)) return;
    const filled = { ...shown.filled, [field.name]: typed };
    screen.codeDraft = '';
    screen.programSignIn = { ...shown, filled };
    if (fieldToFill(screen.programSignIn)) actions.renderNow();
    else visit.answer({ kind: 'form', values: filled });
    return;
  }
  const press = pressedInLine(screen, ev);
  if (!press) return;
  screen.codeDraft = press(screen.codeDraft);
  actions.renderNow();
}
