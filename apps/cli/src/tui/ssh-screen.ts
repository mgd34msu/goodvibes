/**
 * The SSH hosts as pages of the terminal app: adding, changing and removing them, the keys by which they are known, a line
 * to run a command on one, and each command with what it writes, as it comes.
 */
import {
  checkSshHost,
  followSshRuns,
  forgetSshKey,
  showSshRun,
  sshOutputMissing,
  sshRunState,
  startSshCommand,
  stopSshCommand,
  trustKeyAndRun,
  trustSshKey,
  whyNotDone,
  whyNotLoaded,
  wholeSshOutput,
} from '@goodvibes/client-runtime';
import { unrefTimer } from '@goodvibes/contracts';
import {
  canForgetSshKey,
  EMPTY_SSH_HOST,
  SSH_FORGET_KEY_HELP,
  SSH_HOST_FIELDS,
  sshHostDraftAfter,
  sshHostDraftOf,
  sshHostKeyHelp,
  sshHostKeyText,
  sshHostOf,
  sshHostRemovedText,
  sshSignInText,
  sshStillRunning,
  withShownSshKey,
  withSshHost,
  withSshKey,
  type SshHost,
  type SshHostDraft,
  type SshHostInList,
  type SshHostKey,
  type SshRun,
} from '@goodvibes/contracts/ssh-runs';
import { callAutoEnableRpc } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { longestPageScroll } from './modals/pages.ts';
import { PagesScreen, stillDoing, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { saveToDownloads } from './received-files.ts';
import { collapseHome } from './splash.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type SshPage =
  | { readonly at: 'hosts' }
  | { readonly at: 'new' }
  | { readonly at: 'host' | 'change' | 'remove' | 'forget' | 'run'; readonly id: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

/** What the page of a command shows of its output. */
interface ShownOutput {
  readonly id: string;
  /** Missing until it was read. */
  written?: { readonly text: string } | undefined;
  isWhole: boolean;
  problem?: string | undefined;
}

const headed = (heading: string, rows: readonly Row[]): Row[] => rows.map((row, at) => (at === 0 ? { ...row, heading } : row));

const GONE: View = { title: 'SSH host', lines: [{ text: 'This host is not in the list any more.', isWarning: true }], rows: [] };

class SshScreen extends PagesScreen<SshPage> {
  readonly name = 'SSH Hosts';
  private hosts: readonly SshHostInList[] | undefined;
  /** Counts how often they were read: only the newest answer is shown. */
  private readings = 0;
  private runs: readonly SshRun[] = [];
  private problem: string | undefined;
  private output: ShownOutput | undefined;
  private unfollow: (() => void) | undefined;
  /** What is filled in about a host, and what it was before. */
  private draft = EMPTY_SSH_HOST;
  private draftBefore = EMPTY_SSH_HOST;
  /** The host that is changed there, as it is now or was when it was removed. */
  private changing: SshHost | undefined;
  private isSaving = false;
  /** Counts how often a host was connected to for its key: only what came of the last time is said. */
  private looks = 0;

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

  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined && kind !== 'sshHosts') return;
    void this.load();
    if (kind === undefined && this.output?.problem !== undefined) this.showOutput(this.output.id);
  }

  private async load(): Promise<void> {
    const reading = this.readings += 1;
    const fail = (err: unknown): void => this.keepingRows(() => { this.problem = whyNotLoaded(err); });
    try {
      const { hosts } = await callAutoEnableRpc<{ hosts: readonly SshHostInList[] }>(this.tui, 'mod-ssh', 'ssh.hosts.list', {});
      if (reading === this.readings) this.keepingRows(() => this.put(hosts));
      if (!this.isOver()) this.unfollow ??= followSshRuns(this.client, (runs) => this.keepingRows(() => { this.runs = runs; }), fail);
    } catch (err) {
      if (reading === this.readings) fail(err);
    }
  }

  /** Shows what was read. What was changed elsewhere stands in an open form too, but for the fields with something typed. */
  private put(hosts: readonly SshHostInList[]): void {
    this.hosts = hosts;
    this.problem = undefined;
    const now = hosts.find(({ id }) => id === this.changing?.id);
    if (!now) return;
    const { draftBefore } = this;
    this.changing = now;
    this.draftBefore = sshHostDraftOf(now);
    this.draft = sshHostDraftAfter(this.draft, draftBefore, this.draftBefore);
  }

  private isOn(at: SshPage['at'], id: string): boolean {
    const { page } = this;
    return !this.isOver() && page.at === at && 'id' in page && page.id === id;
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
            if (!this.isOn('host', host.id)) return;
            // The next command is being typed already
            if (this.screen.editor) this.say(doneNotice('It was started. It stands under Commands, below the hosts.'));
            else this.openRun(run);
          } catch (err) {
            if (this.isOn('host', host.id) && !this.screen.editor) this.runOn(host, text);
            throw err;
          }
        });
      },
    }, typed);
  }

  private openRun(run: SshRun): void {
    if (!this.runs.some(({ id }) => id === run.id)) this.keepingRows(() => { this.runs = [run, ...this.runs]; });
    this.open({ at: 'run', id: run.id });
    this.showOutput(run.id);
  }

  /** Shows the end of the output, and goes on with it until all of it was shown or the page is left. */
  private showOutput(id: string): void {
    const output: ShownOutput = { id, isWhole: true };
    this.output = output;
    this.screen.scroll = Infinity;
    const leave = new AbortController();
    const isShown = (): boolean => this.output === output && this.isOn('run', id);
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

  private openForm(draft: SshHostDraft, page: SshPage, host?: SshHost): void {
    this.draft = this.draftBefore = draft;
    this.changing = host;
    this.open(page);
  }

  protected override isFilledIn(page: SshPage): boolean {
    return (page.at === 'new' || page.at === 'change') && SSH_HOST_FIELDS.some(({ id }) => this.draft[id] !== this.draftBefore[id]);
  }

  private saveHost(id?: string): void {
    const { problem, input } = sshHostOf(this.draft);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    if (this.isSaving) {
      this.say(stillDoing());
      return;
    }
    this.isSaving = true;
    this.say('Saving…');
    this.attempt(async () => {
      try {
        const host = await this.client.call<SshHostInList>('ssh.hosts.upsert', { ...input, id });
        const isOnForm = id === undefined ? !this.isOver() && this.page.at === 'new' : this.isOn('change', id);
        this.keepingRows(() => { this.hosts = withSshHost(this.hosts ?? [], host); });
        if (!isOnForm) return;
        this.back();
        if (id === undefined) this.open({ at: 'host', id: host.id });
        this.look(host, `${id === undefined ? 'Added' : 'Saved'} "${host.label}".`);
      } finally {
        this.isSaving = false;
      }
    });
  }

  /** Connects to a host to see whether its key is known, so that the first command there works. */
  private look(host: SshHost, saved: string): void {
    const { id, label } = host;
    const look = this.looks += 1;
    this.say(`${saved} Connecting to ${label}…`);
    // It goes on when this screen is closed meanwhile, and every window shows what comes of it
    checkSshHost(this.client, id).then((key) => {
      this.keepingRows(() => { this.hosts = withShownSshKey(this.hosts ?? [], host, key); });
      return key ? saved : `${saved} It can be reached, and its key is known.`;
    }, (err: unknown) => `${saved} ${err instanceof Error ? err.message : String(err)}`).then((said) => {
      if (look === this.looks && this.isOn('host', id)) this.say(doneNotice(said));
    });
  }

  /** The key that keeps commands from running on a host. */
  private keyOf(hostId: string): SshHostKey | undefined {
    return this.hosts?.find(({ id }) => id === hostId)?.hostKey ?? this.runs.find((run) => run.hostId === hostId && run.hostKey)?.hostKey;
  }

  /** The key that is shown under this name was trusted, or the old one there was forgotten. */
  private putKey(name: string, key: SshHostKey | undefined): void {
    this.keepingRows(() => { this.hosts = withSshKey(this.hosts ?? [], name, key); });
  }

  private keyRows(hostId: string, key: SshHostKey, trust: Pick<Row, 'label' | 'run'>): Row[] {
    if (key.known.length === 0) return [{ id: 'trust', ...trust, decides: true }];
    return canForgetSshKey(key) ? [{ id: 'forget', label: 'Forget the old key…', isDanger: true, run: () => this.open({ at: 'forget', id: hostId }) }] : [];
  }

  protected view(page: SshPage): View {
    if (page.at === 'hosts') return this.hostsView();
    if (page.at === 'new') return this.formView();
    if (page.at === 'run') return this.runView(this.runs.find(({ id }) => id === page.id));
    const host = this.hosts?.find(({ id }) => id === page.id);
    // What was typed about it is not lost with it
    if (page.at === 'change') return this.formView(this.changing, !host);
    if (!host) return GONE;
    switch (page.at) {
      case 'host': return this.hostView(host);
      case 'remove': return this.removeView(host);
      case 'forget': return this.forgetView(host);
    }
  }

  private hostsView(): View {
    const { hosts, problem } = this;
    const now = this.client.serviceNow();
    return {
      title: '',
      lines: problem !== undefined ? [{ text: whyNotDone('This could not be loaded', problem), isWarning: true }]
        : !hosts ? [{ text: 'Loading…' }]
        : hosts.length === 0 ? [{ text: 'There are no SSH hosts yet.' }] : [],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
        ...headed('Hosts', (hosts ?? []).map((host) => ({
          id: `host:${host.id}`,
          label: host.label || host.id,
          detail: sshSignInText(host),
          run: () => this.open({ at: 'host', id: host.id }),
        }))),
        ...(hosts ? [{ id: 'new', label: 'Add a host…', run: () => this.openForm(EMPTY_SSH_HOST, { at: 'new' }) }] : []),
        ...headed('Commands', this.runs.map((run) => ({
          id: run.id,
          label: run.command,
          // The end of it is cut off where there is no room.
          detail: `${sshRunState(run, now)} · ${run.host}`,
          run: () => this.openRun(run),
        }))),
      ],
    };
  }

  private hostView(host: SshHost): View {
    const { id, label, identityFile } = host;
    const key = this.keyOf(id);
    return {
      title: label,
      lines: [
        { text: `${sshSignInText(host)}${identityFile === undefined ? '' : ` · ${collapseHome(identityFile)}`}` },
        ...(key ? [{ text: sshHostKeyText(label, key), isWarning: true }, { text: sshHostKeyHelp(label, key) }] : []),
      ],
      rows: [
        ...(key ? this.keyRows(id, key, { label: 'Trust this key', run: () => this.trust(host, key) }) : []),
        { id: 'command', label: 'Run a command…', run: () => this.runOn(host) },
        { id: 'change', label: 'Change…', run: () => this.openForm(sshHostDraftOf(host), { at: 'change', id }, host) },
        { id: 'remove', label: 'Remove…', isDanger: true, run: () => this.open({ at: 'remove', id }) },
      ],
    };
  }

  private formView(host?: SshHost, isRemoved = false): View {
    return {
      title: host ? `Change ${host.label}` : 'New SSH host',
      lines: host && isRemoved ? [{ text: sshHostRemovedText(host.label), isWarning: true }] : [],
      rows: [
        ...SSH_HOST_FIELDS.map((field) => this.field({ ...field, value: this.draft[field.id] }, (text) => { this.draft = { ...this.draft, [field.id]: text }; })),
        { id: 'save', label: host ? 'Save' : 'Add it', decides: true, run: () => this.saveHost(host?.id) },
      ],
    };
  }

  private removeView({ id, label }: SshHost): View {
    const running = sshStillRunning(this.runs, id);
    return {
      title: `Remove ${label}?`,
      lines: running === undefined ? [] : [{ text: running, isWarning: true }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        {
          id: 'remove',
          label: 'Remove',
          isDanger: true,
          decides: true,
          run: () => this.attempt(async () => {
            await this.client.call('ssh.hosts.delete', { id });
            if (this.isOn('remove', id)) this.back(2);
            this.keepingRows(() => { this.hosts = this.hosts?.filter((one) => one.id !== id); });
            this.say(doneNotice(`Removed "${label}"`));
          }),
        },
      ],
    };
  }

  private forgetView({ id, label }: SshHost): View {
    const key = this.keyOf(id);
    const title = `Forget the old key of ${label}?`;
    // The one that is known now can be the new one, which was trusted elsewhere meanwhile
    if (!key || !canForgetSshKey(key)) return { title, lines: [{ text: 'The old key is forgotten already.' }], rows: [] };
    return {
      title,
      lines: [{ text: sshHostKeyText(label, key), isWarning: true }, { text: SSH_FORGET_KEY_HELP }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        {
          id: 'forget',
          label: 'Forget the old key',
          isDanger: true,
          decides: true,
          run: () => this.attempt(async () => {
            await forgetSshKey(this.client, id);
            if (this.isOn('forget', id)) this.back();
            this.putKey(key.name, { ...key, known: [] });
          }),
        },
      ],
    };
  }

  private trust({ id, label }: SshHost, key: SshHostKey): void {
    this.attempt(async () => {
      await trustSshKey(this.client, id, key);
      this.putKey(key.name, undefined);
    }, `${label} is known by this key now`);
  }

  private runView(run: SshRun | undefined): View {
    if (!run) return { title: 'Command', lines: [{ text: 'This command is not in the list any more.', isWarning: true }], rows: [] };
    const { state, hostKey } = run;
    const output = this.output?.id === run.id ? this.output : undefined;
    const text = output?.written?.text;
    const missing = sshOutputMissing(run);
    return {
      title: run.command,
      lines: [
        { text: `${run.host}${run.sessionId === undefined ? '' : ' · started by the agent'} · ${sshRunState(run, this.client.serviceNow())}`, isWarning: run.mayStillRun || hostKey !== undefined },
        ...(hostKey ? [{ text: sshHostKeyHelp(run.host, hostKey) }] : []),
        ...(output?.problem === undefined ? [] : [{ text: whyNotDone('The output could not be loaded', output.problem), isWarning: true }]),
        ...(missing === undefined ? [] : [{ text: missing, isWarning: true }]),
        ...(text === '' && !hostKey ? [{ text: state === 'ended' ? 'It has written nothing.' : 'It has written nothing yet.' }] : []),
        ...(output?.isWhole === false ? [{ text: 'This is the end of what it has written. All of it can be saved.' }] : []),
      ],
      rows: [
        ...(hostKey ? this.keyRows(run.hostId, hostKey, { label: run.sessionId === undefined ? 'Trust this key and run it' : 'Trust this key', run: () => this.trustAndRun(run) }) : []),
        ...(state === 'running' ? [{ id: 'stop', label: 'Stop', decides: true, run: () => this.attempt(() => stopSshCommand(this.client, run.id)) }] : []),
        ...(text ? [{ id: 'save', label: 'Save the whole output', run: () => this.save(run) }] : []),
        ...(state === 'ended' ? [{ id: 'remove', label: 'Remove from the list', isDanger: true, decides: true, run: () => this.remove(run) }] : []),
      ],
      written: text ? output?.written : undefined,
    };
  }

  private trustAndRun(run: SshRun): void {
    this.attempt(async () => {
      const next = await trustKeyAndRun(this.client, run);
      if (run.hostKey) this.putKey(run.hostKey.name, undefined);
      if (!this.isOn('run', run.id)) return;
      if (next) {
        this.back();
        this.openRun(next);
      } else {
        this.say(doneNotice(`${run.host} is known by this key now, and the agent can run its command again`));
      }
    });
  }

  private save({ id }: SshRun): void {
    this.work('Saving', async () => `Saved as ${collapseHome(await saveToDownloads(`${id}.txt`, Buffer.concat(await wholeSshOutput(this.client, id))))}`);
  }

  private remove({ id }: SshRun): void {
    this.attempt(async () => {
      await this.client.call('ssh.forget', { runId: id });
      if (this.isOn('run', id)) this.back();
    });
  }
}

export function openSshScreen(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow' | 'closeModal'>): void {
  new SshScreen(tui, actions).begin();
}
