/** The forms of the messaging channels as pages of the terminal app: a new channel, and the sign-in its service needs. */
import {
  CHANNEL_KINDS,
  CHANNEL_SIGN_INS,
  saveChannelSignIn,
  type ChannelSignIn,
  type MessagingChannel,
} from '@goodvibes/client-runtime';
import { typedSecret } from '@goodvibes/contracts';
import { withModule } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'new' | 'service' | 'project' } | { readonly at: 'signIn'; readonly signIn: ChannelSignIn };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow'>;

const LAST_USED = 'The one you used last';
const EMPTY = { kind: 'slack', label: '', target: '', projectId: '' };

/** The sign-in that a channel uses. A channel that only sends to the address of a webhook needs none. */
export function signInOfChannel({ kind, target }: Pick<MessagingChannel, 'kind' | 'target'>): ChannelSignIn | undefined {
  const onlySends = ['slack', 'discord', 'mattermost'].includes(kind) && /^https?:\/\/[^|]*$/i.test(target.trim());
  return onlySends ? undefined : CHANNEL_SIGN_INS.find((signIn) => signIn.kind === kind);
}

class ChannelForm extends PagesScreen<Page> {
  readonly name = 'Channels';
  private draft = EMPTY;
  private typed: Readonly<Record<string, string>> = {};
  /** Why what is saved is still not used, as it was said at the last saving. */
  private problems: readonly string[] = [];

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    first: Page,
    /** Shows what stood there before. `added` is the channel that was made. */
    private readonly goBack: (notice?: string, added?: string) => void,
  ) {
    super(tui, renderNow, first);
  }

  protected leave(notice?: string, added?: string): void {
    if (!this.isOver()) this.goBack(notice, added);
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'signIn' ? Object.values(this.typed).some(Boolean) : page.at === 'new' && `${this.draft.label}${this.draft.target}`.trim() !== '';
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'new': return this.newView();
      case 'service': return this.serviceView();
      case 'project': return this.projectView();
      case 'signIn': return this.signInView(page.signIn);
    }
  }

  private newView(): View {
    const { draft } = this;
    const about = CHANNEL_KINDS[draft.kind];
    const project = this.tui.client.getState().projects.find(({ id }) => id === draft.projectId);
    const type = (part: Partial<typeof EMPTY>): void => { this.draft = { ...this.draft, ...part }; };
    return {
      title: 'New channel',
      lines: about ? [{ text: about.help }] : [],
      rows: [
        { id: 'service', label: 'Service', right: about?.name, run: () => this.open({ at: 'service' }, Object.keys(CHANNEL_KINDS).indexOf(draft.kind)) },
        this.field({ id: 'label', label: 'Name', value: draft.label, help: 'What you want to call it.' }, (label) => type({ label })),
        this.field({
          id: 'target',
          label: about?.target ?? 'Where it leads',
          value: draft.target,
          help: about && `For example ${about.example}`,
        }, (target) => type({ target })),
        { id: 'project', label: 'Project its messages are for', right: project?.name ?? LAST_USED, run: () => this.open({ at: 'project' }) },
        { id: 'add', label: 'Add it', decides: true, run: () => this.add() },
      ],
    };
  }

  private add(): void {
    const { kind, label, target, projectId } = this.draft;
    if (!label.trim() || !target.trim()) {
      this.say(failedNotice(`Fill in the name and "${CHANNEL_KINDS[kind]?.target ?? 'Where it leads'}" first.`));
      return;
    }
    this.work('Adding it', async () => {
      const { id } = await withModule(this.tui, 'mod-channels', () => this.client.call<{ readonly id: string }>('channels.upsertProfile', {
        kind, label: label.trim(), target: target.trim(), enabled: true, ...(projectId ? { projectId } : {}),
      }));
      const said = `Added the channel ${label.trim()}`;
      this.leave(doneNotice(said), id);
      return said;
    });
  }

  private serviceView(): View {
    return {
      title: 'Service of the new channel',
      lines: [],
      rows: Object.entries(CHANNEL_KINDS).map(([kind, { name }]): Row => ({
        id: kind,
        label: name,
        right: kind === this.draft.kind ? '✓' : undefined,
        run: () => {
          this.draft = { ...this.draft, kind };
          this.back();
        },
      })),
    };
  }

  private projectView(): View {
    const { projects } = this.tui.client.getState();
    const query = this.screen.search.trim().toLowerCase();
    const choose = (projectId: string) => (): void => {
      this.draft = { ...this.draft, projectId };
      this.back();
    };
    return {
      title: 'Project of the new channel',
      lines: [],
      search: this.screen.search,
      rows: [{ id: '', name: LAST_USED, path: undefined }, ...projects]
        .filter(({ name, path }) => !query || name.toLowerCase().includes(query) || path?.toLowerCase().includes(query))
        .map(({ id, name, path }): Row => ({ id: `project:${id}`, label: name, detail: path, right: id === this.draft.projectId ? '✓' : undefined, run: choose(id) })),
    };
  }

  private signInView(signIn: ChannelSignIn): View {
    const { name, fields } = signIn;
    return {
      title: `Sign-in for ${name}`,
      lines: [
        ...this.problems.map((text) => ({ text, isWarning: true })),
        { text: `All your channels at ${name} use it. What is left empty stays as it is stored.` },
      ],
      rows: [
        ...fields.map(({ key, label, isSecret = false, help }) => this.field(
          { id: key, label, value: this.typed[key] ?? '', help, whenEmpty: 'not changed', isSecret },
          (text) => { this.typed = { ...this.typed, [key]: isSecret ? typedSecret(text) : text }; },
        )),
        { id: 'save', label: 'Save', decides: true, run: () => this.saveSignIn(signIn) },
      ],
    };
  }

  private saveSignIn(signIn: ChannelSignIn): void {
    const { typed } = this;
    if (!Object.values(typed).some((text) => text.trim())) {
      this.say(failedNotice('Fill in what you want to change first.'));
      return;
    }
    this.work('Saving', async () => {
      const problems = await withModule(this.tui, 'mod-channels', () => saveChannelSignIn(this.call, signIn, typed));
      if (this.typed === typed) this.typed = {};
      this.keepingRows(() => { this.problems = problems; });
      const said = `Saved the sign-in for ${signIn.name}`;
      // With something left to do the page stays open and says what.
      if (problems.length === 0 && Object.keys(this.typed).length === 0 && !this.screen.editor) this.leave(doneNotice(said));
      return said;
    });
  }
}

export function openNewChannel(tui: TuiSessionState, { renderNow }: Actions, goBack: (notice?: string, added?: string) => void): void {
  new ChannelForm(tui, renderNow, { at: 'new' }, goBack).show();
}

export function openChannelSignIn(tui: TuiSessionState, { renderNow }: Actions, signIn: ChannelSignIn, goBack: (notice?: string) => void): void {
  new ChannelForm(tui, renderNow, { at: 'signIn', signIn }, goBack).show();
}
