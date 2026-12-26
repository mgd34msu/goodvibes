/** Installing and updating outside programs from the drivers screen. */
import { beginProgramSetup, followProgramSetup, loadProgramSetups, withNewestVersion, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { DriverId, DriverStatusRecord, ProgramSetup } from '@goodvibes/contracts';
import { failure } from './modals/notice.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

type DriversScreen = Extract<ActiveWorkspaceModal, { kind: 'drivers' }>;

function showStatuses(screen: DriversScreen, statuses: readonly DriverStatusRecord[]): void {
  screen.drivers = screen.drivers.map((driver) => {
    const now = statuses.find(({ id }) => id === driver.id);
    return now ? { ...driver, installed: now.installed, authenticated: now.authenticated, signInUnknown: now.signInUnknown } : driver;
  });
}

/** The service says what the programs are like now: something was added, removed or signed in, here or elsewhere. */
export function noteDriverStatuses({ activeWorkspaceModal: open }: TuiSessionState, statuses: readonly DriverStatusRecord[]): void {
  if (open?.kind === 'drivers') showStatuses(open, statuses);
}

/** One visit to the screen; it has ended when another screen or another host is shown. */
class Visit {
  private readonly client: TuiSessionState['client'];
  private readonly hostGen: number;

  constructor(
    private readonly tui: TuiSessionState,
    private readonly actions: Pick<TuiSessionActions, 'renderNow'>,
    private readonly screen: DriversScreen,
  ) {
    this.client = tui.client;
    this.hostGen = tui.hostGen;
  }

  readonly call: ProgramRpcCall = (method, params, options) => this.client.call(method, params, options);

  readonly isOver = (): boolean =>
    this.tui.closed || this.tui.hostGen !== this.hostGen || this.tui.activeWorkspaceModal !== this.screen;

  show(setup: ProgramSetup): void {
    if (this.isOver()) return;
    this.screen.drivers = this.screen.drivers.map((driver) => (driver.id === setup.driverId ? { ...driver, setup } : driver));
    this.actions.renderNow();
  }

  say(err: unknown): void {
    if (this.isOver()) return;
    this.screen.statusNotice = failure(err);
    this.actions.renderNow();
  }

  async read(): Promise<void> {
    for (const setup of await loadProgramSetups(this.call)) {
      this.show(setup);
      if (setup.job?.status === 'running') void this.follow(setup).catch((err) => this.say(err));
      else if (setup.isLooking) void this.askForNewest(setup).catch(() => {});
    }
    const { drivers } = await this.client.call<{ drivers: readonly DriverStatusRecord[] }>('drivers.status', { refresh: true });
    if (this.isOver()) return;
    showStatuses(this.screen, drivers);
    this.actions.renderNow();
  }

  private async askForNewest(setup: ProgramSetup): Promise<void> {
    const known = await withNewestVersion(this.call, setup, this.isOver);
    if (known) this.show(known);
  }

  async follow(begun: ProgramSetup): Promise<void> {
    if (await followProgramSetup(this.call, begun, (setup) => this.show(setup), this.isOver)) await this.read();
  }
}

/** Fills in the versions; the first answer of the hour can take a few seconds. */
export function showProgramSetups(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow'>, screen: DriversScreen): void {
  // A host of an older version has nothing to say here.
  void new Visit(tui, actions, screen).read().catch(() => {});
}

export function changeProgram(
  tui: TuiSessionState,
  actions: Pick<TuiSessionActions, 'renderNow'>,
  screen: DriversScreen,
  action: 'install' | 'update' | 'cancel' | 'removeCopy',
  driverId: DriverId,
): void {
  const visit = new Visit(tui, actions, screen);
  const work = async (): Promise<void> => {
    if (action === 'cancel') {
      await visit.call('drivers.cancelInstall', { driverId });
    } else if (action === 'removeCopy') {
      await visit.call('drivers.removeCopy', { driverId });
      await visit.read();
    } else {
      await visit.follow(await beginProgramSetup(visit.call, action, driverId));
    }
  };
  void work().catch((err) => visit.say(err));
}
