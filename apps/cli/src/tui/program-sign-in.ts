/** The accounts of the outside programs on the login screen, and signing in to them. */
import {
  answerProgramSignIn,
  cancelProgramSignIn,
  followProgramSignIn,
  listProgramAccounts,
  loadProgramAccount,
  programAccountKey,
  signOutOfProgram,
  startProgramSignIn,
  type ProgramAccountRef,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  isSignInLink,
  isSignInOver,
  type DriverId,
  type ProgramAccountStatus,
  type ProgramSignIn,
  type SignInAnswer,
} from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { reconcileProviderSelection, type ModalKeyEvent } from './modal-keys/loaders.ts';
import { fieldToFill, filterProviderModalEntries, type ProviderModalEntry } from './modals.ts';
import { copyToClipboard } from './selection-clipboard.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

type LoginScreen = Extract<ActiveWorkspaceModal, { kind: 'providers' }>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'openInBrowser' | 'lendTerminal'>;

/** Ctrl+\ gives a terminal back that a program does not leave by itself. */
const GIVE_BACK_KEY = '\x1c';

function accountEntries(account: ProgramAccountRef, status: ProgramAccountStatus, models: readonly string[]): readonly ProviderModalEntry[] {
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

/** One visit to the screen; it has ended when another screen or another host is shown. */
class Visit {
  private readonly client: TuiSessionState['client'];
  private readonly hostGen: number;

  constructor(
    private readonly tui: TuiSessionState,
    private readonly actions: Actions,
    private readonly screen: LoginScreen,
  ) {
    this.client = tui.client;
    this.hostGen = tui.hostGen;
  }

  readonly call: ProgramRpcCall = (method, params, options) => this.client.call(method, params, options);

  readonly isOver = (): boolean =>
    this.tui.closed || this.tui.hostGen !== this.hostGen || this.tui.activeWorkspaceModal !== this.screen;

  say(text: string): void {
    if (this.isOver()) return;
    this.screen.statusNotice = sanitizeDisplayText(text);
    this.actions.renderNow();
  }

  readonly sayError = (err: unknown): void => this.say(err instanceof Error ? err.message : String(err));

  /** Reads every account; each one shows as soon as its program has answered. */
  async readAll(onAccount: (status: ProgramAccountStatus, account: ProgramAccountRef) => void): Promise<void> {
    const { drivers } = await this.client.call<{
      drivers: ReadonlyArray<{ id: DriverId; models?: readonly string[] }>;
    }>('drivers.status', {});
    const accounts = await listProgramAccounts(this.call, drivers);
    await Promise.all(accounts.map(async (account) => {
      const models = account.driverId === 'acp' ? [] : drivers.find(({ id }) => id === account.driverId)?.models ?? [];
      // A program that does not answer is no reason to leave the others out.
      const status = await this.read(account, models).catch(() => undefined);
      if (status) onAccount(status, account);
    }));
  }

  async read(account: ProgramAccountRef, models: readonly string[]): Promise<ProgramAccountStatus | undefined> {
    const status = await loadProgramAccount(this.call, account);
    if (this.isOver()) return undefined;
    const { screen, tui } = this;
    tui.programAccounts.set(programAccountKey(account), accountEntries(account, status, models));
    const focused = filterProviderModalEntries(screen.providers, screen.query, screen.filter)[screen.selectedIndex]?.id;
    screen.providers = [
      ...screen.providers.filter(({ program }) => !program),
      ...[...tui.programAccounts.values()].flat(),
    ];
    reconcileProviderSelection(screen, focused);
    this.actions.renderNow();
    return status;
  }

  /** Shows a sign-in until it is over. */
  async follow(name: string, account: ProgramAccountRef, begun: ProgramSignIn, opensPages: boolean): Promise<void> {
    if (this.isOver()) return;
    const { screen } = this;
    if (begun.isElsewhere) {
      this.say(`A sign-in to ${name} is running on another device.`);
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
        this.actions.openInBrowser(step.url);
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
      ended?.state === 'signed-in' ? `✓ Signed in to ${name}`
        : ended?.state === 'cancelled' ? 'The sign-in was cancelled.'
          : ended?.error ?? `The sign-in to ${name} did not succeed.`,
    );
    await this.read(account, this.modelsOf(account));
  }

  private modelsOf(account: ProgramAccountRef): readonly string[] {
    return this.tui.programAccounts.get(programAccountKey(account))?.[0]?.defaultModels ?? [];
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

  begin(name: string, account: ProgramAccountRef, method: string | undefined): void {
    this.say(`Starting the sign-in to ${name}…`);
    // The page a program opens can only return to it from a browser on its own machine.
    const remote = this.tui.deps.sshActive === true || this.client.getActiveRoute()?.kind !== 'loopback';
    void startProgramSignIn(this.call, account, { method, remote })
      .then((begun) => this.follow(name, account, begun, true))
      .catch(this.sayError);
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

  signOut(name: string, account: ProgramAccountRef): Promise<void> {
    return signOutOfProgram(this.call, account).then(async () => {
      this.say(`Signed out of ${name}`);
      await this.read(account, this.modelsOf(account));
    }).catch(this.sayError);
  }
}

/** The accounts read earlier show at once with the other providers. */
export function knownProgramAccounts(tui: TuiSessionState): readonly ProviderModalEntry[] {
  return [...tui.programAccounts.values()].flat();
}

/** Asks the programs how their accounts stand. `wanted` is signed in to as soon as its program has answered. */
export function showProgramAccounts(tui: TuiSessionState, actions: Actions, screen: LoginScreen, wanted?: string): void {
  const visit = new Visit(tui, actions, screen);
  let isWanted = wanted !== undefined;
  void visit.readAll((status, account) => {
    if (isWanted && screen.mode === 'browse' && (account.acpAgentId ?? account.driverId) === wanted) {
      isWanted = false;
      if (status.methods[0]) {
        visit.begin(status.name, account, status.methods[0].id);
        return;
      }
    }
    // One that was started here earlier goes on.
    if (status.signIn && !status.signIn.isElsewhere && !isSignInOver(status.signIn) && screen.mode === 'browse') {
      void visit.follow(status.name, account, status.signIn, false).catch(visit.sayError);
    }
    // A host of an older version has nothing to say here.
  }).catch(() => {});
}

export function signInToProgram(tui: TuiSessionState, actions: Actions, screen: LoginScreen, entry: ProviderModalEntry): void {
  const { program } = entry;
  if (!program) return;
  const visit = new Visit(tui, actions, screen);
  const { status, account, method } = program;
  if (method) visit.begin(status.name, account, method.id);
  else if (status.help) visit.say(status.help);
}

export function signOutOfProgramAccount(tui: TuiSessionState, actions: Actions, screen: LoginScreen, entry: ProviderModalEntry): Promise<void> {
  const { program } = entry;
  const visit = new Visit(tui, actions, screen);
  if (!program) return Promise.resolve();
  if (!program.status.canSignOut) {
    visit.say(program.status.help ?? `${program.status.name} cannot be signed out from here.`);
    return Promise.resolve();
  }
  visit.say(`Signing out of ${program.status.name}…`);
  return visit.signOut(program.status.name, program.account);
}

export function cancelShownSignIn(tui: TuiSessionState, actions: Actions, screen: LoginScreen): void {
  const shown = screen.programSignIn;
  if (!shown) return;
  const visit = new Visit(tui, actions, screen);
  visit.say('Cancelling the sign-in…');
  void cancelProgramSignIn(visit.call, shown.signIn.id).catch(visit.sayError);
}

function copy(tui: TuiSessionState, visit: Visit, text: string, said: string): void {
  void copyToClipboard(text, { writeTerminal: tui.writeStdout, cwd: tui.cwd }).then(() => visit.say(said)).catch(() => {});
}

/** The keys of a sign-in that is on screen. */
export function handleSignInKey(tui: TuiSessionState, actions: Actions, screen: LoginScreen, ev: ModalKeyEvent): void {
  const shown = screen.programSignIn;
  const step = shown?.signIn.step;
  if (!shown || !step || step.kind === 'terminal') return;
  const visit = new Visit(tui, actions, screen);
  const agree = (): void => visit.answer({ kind: 'consent', agrees: true });

  if (ev.ctrl && ev.name === 'y') {
    if (step.kind === 'code') copy(tui, visit, step.code, '✓ Copied the code');
    if (step.kind === 'page' && isSignInLink(step.url)) {
      copy(tui, visit, step.url, '✓ Copied the link');
      if (step.needsConsent) agree();
    }
    return;
  }
  if (step.kind === 'code') return;
  if (step.kind === 'page' && step.needsConsent) {
    if (ev.name === 'return') {
      actions.openInBrowser(step.url);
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
  if (ev.name === 'backspace') screen.codeDraft = deleteLastCodePoint(screen.codeDraft);
  else if (ev.ctrl && ev.name === 'u') screen.codeDraft = '';
  else if (ev.char && !ev.ctrl && !ev.alt) screen.codeDraft += ev.char;
  else return;
  actions.renderNow();
}
