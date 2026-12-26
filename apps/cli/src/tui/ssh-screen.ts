/** The registered SSH hosts as pages of the terminal app: a line to run a command on one, and each command with what it writes, as it comes. */
import {
  followSshRuns,
  showSshRun,
  sshOutputMissing,
  sshRunState,
  startSshCommand,
  stopSshCommand,
  whyNotLoaded,
  wholeSshOutput,
} from '@goodvibes/client-runtime';
import { unrefTimer } from '@goodvibes/contracts';
import type { SshRun } from '@goodvibes/contracts/ssh-runs';
import { callAutoEnableRpc } from './modal-keys/loaders.ts';
import { longestPageScroll } from './modals/pages.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { saveToDownloads } from './received-files.ts';
import { collapseHome } from './splash.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type SshPage = { readonly at: 'hosts' } | { readonly at: 'run'; readonly id: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

interface SshHost {
  readonly id: string;
  readonly label: string;
  readonly username: string;
  readonly host: string;
  readonly port: number;
}

/** What the page of a command shows of its output. */
interface ShownOutput {
  readonly id: string;
  /** Missing until it was read. */
  written?: { readonly text: string } | undefined;
  isWhole: boolean;
  problem?: string | undefined;
}

const headed = (heading: string, rows: readonly Row[]): Row[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));

class SshScreen extends PagesScreen<SshPage> {
  readonly name = 'SSH Hosts';
  private hosts: readonly SshHost[] | undefined;
  private runs: readonly SshRun[] = [];
  private problem: string | undefined;
  private output: ShownOutput | undefined;
  private unfollow: (() => void) | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Pick<TuiSessionActions, 'renderNow' | 'closeModal'>) {
    super(tui, actions.renderNow, { at: 'hosts' });
  }

  begin(): void {
    this.show();
    void this.load();
    const timer = setInterval(() => {
      if (this.isOver()) {
        clearInterval(timer);
        this.unfollow?.();
      } else if (this.runs.some(({ state }) => state !== 'ended')) {
        this.renderNow();
      }
    }, 1_000);
    unrefTimer(timer);
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: string): void {
    if (kind !== undefined) return;
    void this.load();
    if (this.output?.problem !== undefined) this.showOutput(this.output.id);
  }

  private async load(): Promise<void> {
    const fail = (err: unknown): void => this.keepingRows(() => { this.problem = whyNotLoaded(err); });
    try {
      const { hosts } = await callAutoEnableRpc<{ hosts: readonly SshHost[] }>(this.tui, 'mod-ssh', 'ssh.hosts.list', {});
      this.keepingRows(() => {
        this.hosts = hosts;
        this.problem = undefined;
      });
      if (!this.isOver()) this.unfollow ??= followSshRuns(this.client, (runs) => this.keepingRows(() => { this.runs = runs; }), fail);
    } catch (err) {
      fail(err);
    }
  }

  private runOn(host: SshHost, typed = ''): void {
    this.edit({
      label: `Command for ${host.label}`,
      help: 'It runs until it is done or stopped, also while this page is closed.',
      enter: 'run',
      before: '',
      save: (_, text) => {
        if (!text.trim()) return;
        this.screen.editor = undefined;
        this.say('Starting…');
        this.attempt(async () => {
          try {
            const run = await startSshCommand(this.client, host.id, text);
            if (this.isOver() || this.page.at !== 'hosts') return;
            if (!this.runs.some(({ id }) => id === run.id)) this.keepingRows(() => { this.runs = [run, ...this.runs]; });
            this.openRun(run.id);
          } catch (err) {
            if (!this.isOver() && this.page.at === 'hosts' && !this.screen.editor) this.runOn(host, text);
            throw err;
          }
        });
      },
    }, typed);
  }

  private openRun(id: string): void {
    this.open({ at: 'run', id });
    this.showOutput(id);
  }

  /** Shows the end of the output, and goes on with it until all of it was shown or the page is left. */
  private showOutput(id: string): void {
    const output: ShownOutput = { id, isWhole: true };
    this.output = output;
    this.screen.scroll = Infinity;
    const leave = new AbortController();
    const isShown = (): boolean => !this.isOver() && this.output === output && this.page.at === 'run' && this.page.id === id;
    showSshRun(this.client, id, ({ text, isWhole }) => {
      if (!isShown()) {
        leave.abort();
        return;
      }
      // Until somebody scrolls up, the newest line stays in sight.
      const isAtEnd = this.isAtEnd();
      if (text !== output.written?.text) output.written = { text };
      output.isWhole = isWhole;
      if (isAtEnd) this.screen.scroll = Infinity;
      this.renderNow();
    }, () => !isShown() || this.isAtEnd(), leave.signal).catch((err: unknown) => {
      if (!isShown()) return;
      output.problem = whyNotLoaded(err);
      this.renderNow();
    });
  }

  private isAtEnd(): boolean {
    const { scroll = 0 } = this.screen;
    return scroll === Infinity || scroll >= longestPageScroll({ ...this.onScreen(), ...this.tui.getSize() });
  }

  protected view(page: SshPage): View {
    return page.at === 'hosts' ? this.hostsView() : this.runView(this.runs.find(({ id }) => id === page.id));
  }

  private hostsView(): View {
    const { hosts, problem } = this;
    const now = Date.now();
    return {
      title: '',
      lines: problem !== undefined ? [{ text: `This could not be loaded: ${problem}`, isWarning: true }]
        : !hosts ? [{ text: 'Loading…' }]
        : hosts.length === 0 ? [{ text: 'There are none yet. Add one in the web app under Places, Machines, SSH Hosts.' }] : [],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
        ...headed('Run a command on', (hosts ?? []).map((host) => ({
          id: `host:${host.id}`,
          label: host.label || host.id,
          detail: `${host.username}@${host.host}:${host.port}`,
          run: () => this.runOn(host),
        }))),
        ...headed('Commands', this.runs.map((run) => ({
          id: run.id,
          label: run.command,
          // The end of it is cut off where there is no room.
          detail: `${sshRunState(run, now)} · ${run.host}`,
          run: () => this.openRun(run.id),
        }))),
      ],
    };
  }

  private runView(run: SshRun | undefined): View {
    if (!run) return { title: 'Command', lines: [{ text: 'This command is not in the list any more.', isWarning: true }], rows: [] };
    const { state } = run;
    const output = this.output?.id === run.id ? this.output : undefined;
    const text = output?.written?.text;
    const missing = sshOutputMissing(run);
    return {
      title: run.command,
      lines: [
        { text: `${run.host}${run.sessionId === undefined ? '' : ' · started by the agent'} · ${sshRunState(run, Date.now())}`, isWarning: run.mayStillRun },
        ...(output?.problem === undefined ? [] : [{ text: `The output could not be loaded: ${output.problem}`, isWarning: true }]),
        ...(missing === undefined ? [] : [{ text: missing, isWarning: true }]),
        ...(text === '' ? [{ text: state === 'ended' ? 'It has written nothing.' : 'It has written nothing yet.' }] : []),
        ...(output?.isWhole === false ? [{ text: 'This is the end of what it has written. All of it can be saved.' }] : []),
      ],
      rows: [
        ...(state === 'running' ? [{ id: 'stop', label: 'Stop', decides: true, run: () => this.attempt(() => stopSshCommand(this.client, run.id)) }] : []),
        ...(text ? [{ id: 'save', label: 'Save the whole output', run: () => this.save(run) }] : []),
        ...(state === 'ended' ? [{ id: 'remove', label: 'Remove from the list', isDanger: true, decides: true, run: () => this.remove(run) }] : []),
      ],
      written: text ? output?.written : undefined,
    };
  }

  private save({ id }: SshRun): void {
    this.work('Saving', async () => `Saved as ${collapseHome(await saveToDownloads(`${id}.txt`, Buffer.concat(await wholeSshOutput(this.client, id))))}`);
  }

  private remove({ id }: SshRun): void {
    this.attempt(async () => {
      await this.client.call('ssh.forget', { runId: id });
      if (!this.isOver() && this.page.at === 'run' && this.page.id === id) this.back();
    });
  }
}

export function openSshScreen(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow' | 'closeModal'>): void {
  new SshScreen(tui, actions).begin();
}
