/** The version of GoodVibes and its update, in the settings and as `/update`. */
import { beginUpdate, followUpdate, lookForUpdate, readUpdate, whyNotDone, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { UpdateOverview } from '@goodvibes/contracts';
import type { SettingsModalEntry } from './modals.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

type SettingsScreen = Extract<ActiveWorkspaceModal, { kind: 'settings' }>;

const LOOK_ID = 'version:newest';
const UPDATE_ID = 'version:update';
const LOOKING = 'looking…';
const RUNNING = 'running…';

function entry(id: string, label: string, kind: 'info' | 'action', value: string, description: string): SettingsModalEntry {
  return { id, category: 'System', label, kind, value, description };
}

/** The three rows of the settings. `failure` says why the newest version is not known. */
export function versionEntries(overview?: UpdateOverview, failure?: string): SettingsModalEntry[] {
  const { installed = LOOKING, newest, job, problem } = overview ?? {};
  const known = newest ?? (failure === undefined ? LOOKING : 'not known');
  const running = job?.status === 'running';
  const isRefused = !running && problem?.isFinal === true;
  return [
    entry('version:installed', 'Installed Version', 'info', installed, 'The version of GoodVibes that runs now.'),
    entry(LOOK_ID, 'Newest Version', 'action', known, failure ?? 'Press Enter to look again.'),
    entry(
      UPDATE_ID,
      'Update to the Newest Version',
      isRefused ? 'info' : 'action',
      running ? RUNNING : isRefused ? 'not installed' : job?.status === 'failed' || problem ? 'Try Again' : 'Update',
      job
        ? `${job.message}${running ? '…' : ''}`
        : problem?.message ?? 'Installs the newest version once the running replies are finished, and restarts the service.',
    ),
  ];
}

export function isVersionEntry({ id }: SettingsModalEntry): boolean {
  return id.startsWith('version:');
}

/** `begun` is what was there before. A window that is open keeps running the version it was started with. */
function endText(begun: UpdateOverview, { installed, job }: UpdateOverview): string {
  const text = job?.message ?? '';
  return job?.status === 'done' && installed !== begun.installed ? `${text} Open this window again to use it here too.` : text;
}

/** One visit to the settings; it has ended when another screen or another host is shown. */
class Visit {
  private readonly client: TuiSessionState['client'];
  private readonly hostGen: number;

  constructor(
    private readonly tui: TuiSessionState,
    private readonly actions: Pick<TuiSessionActions, 'renderNow'>,
    private readonly screen: SettingsScreen,
  ) {
    this.client = tui.client;
    this.hostGen = tui.hostGen;
  }

  private readonly call: ProgramRpcCall = (method, params, options) => this.client.call(method, params, options);

  private readonly isOver = (): boolean =>
    this.tui.closed || this.tui.hostGen !== this.hostGen || this.tui.activeWorkspaceModal !== this.screen;

  private show(overview?: UpdateOverview, failure?: string): void {
    if (this.isOver()) return;
    for (const next of versionEntries(overview, failure)) {
      const index = this.screen.entries.findIndex(({ id }) => id === next.id);
      if (index >= 0) this.screen.entries[index] = next;
    }
    this.actions.renderNow();
  }

  private async follow(begun: UpdateOverview): Promise<void> {
    const ended = await followUpdate(this.call, begun, (overview) => this.show(overview), this.isOver);
    if (!ended?.job) return;
    const job = { ...ended.job, message: endText(begun, ended) };
    this.show({ ...ended, job });
    // The service that runs now has not looked yet.
    if (ended.newest === undefined) this.show({ ...await lookForUpdate(this.call, false), job });
  }

  async look(isFresh: boolean): Promise<void> {
    let now: UpdateOverview | undefined;
    try {
      now = await readUpdate(this.call, true);
      this.show(isFresh ? { ...now, newest: undefined } : now);
      if (now.job?.status === 'running') await this.follow(now);
      else this.show(await lookForUpdate(this.call, isFresh));
    } catch (err) {
      this.show({ installed: 'not known', isNewer: false, ...now, newest: undefined }, whyNotDone('The newest version could not be found out', err));
    }
  }

  async update(): Promise<void> {
    let now: UpdateOverview | undefined;
    try {
      now = await readUpdate(this.call);
      await this.follow({ ...now, job: (await beginUpdate(this.call)).job });
    } catch (err) {
      this.show({ installed: 'not known', isNewer: false, ...now, job: { status: 'failed', message: reasonOf(err) } });
    }
  }
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Fills in the versions; the first answer of the hour can take a few seconds. */
export function showVersions(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow'>, screen: SettingsScreen): void {
  void new Visit(tui, actions, screen).look(false);
}

/** Enter on one of the rows. */
export function chooseVersionEntry(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow'>, screen: SettingsScreen, id: string): void {
  if (screen.entries.some((row) => row.id === UPDATE_ID && row.value === RUNNING)) return;
  const visit = new Visit(tui, actions, screen);
  void (id === UPDATE_ID ? visit.update() : visit.look(true)).finally(tui.onePress.spend());
}

/** Writes how the last update ended, unless it was shown already. */
export async function writeUntoldEnd(call: ProgramRpcCall, writeLine: (text: string) => void): Promise<UpdateOverview> {
  const overview = await readUpdate(call, true);
  if (overview.job?.isUntold) writeLine(overview.job.message);
  return overview;
}

/** `/update`: writes each new state of the update until it has ended. */
export async function writeUpdate(call: ProgramRpcCall, writeLine: (text: string) => void): Promise<void> {
  const before = await writeUntoldEnd(call, writeLine);
  const { job } = await beginUpdate(call);
  let last: string | undefined;
  const ended = await followUpdate(call, { ...before, job }, (overview) => {
    if (overview.job?.status !== 'running' || overview.job.message === last) return;
    last = overview.job.message;
    writeLine(`${last}…`);
  });
  if (ended?.job) writeLine(endText(before, ended));
}
