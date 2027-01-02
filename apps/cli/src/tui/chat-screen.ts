/** What can be done with one chat of the list, as pages of the terminal app: open, rename, move, pin, archive and delete it, compare it with its branches, and let it go on. */
import {
  collectBranchLineage,
  deleteChatText,
  goOnNow,
  moveChat,
  nameOfProgram,
  placeChat,
  removeLeftWorktrees,
  stateWords,
  staysText,
  waitText,
  whyNotDone,
  type ChatPlace,
  type LeftWorktree,
} from '@goodvibes/client-runtime';
import { listedProjects, shortTitle, type ProjectRecord, type SessionRecord } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { ChatComparison } from './chat-comparison.ts';
import { showListAgain, type SessionsModal } from './session-list.ts';
import type { SessionModalEntry } from './modals.ts';
import { askFirst } from './page-components.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type ListedChat = Pick<SessionModalEntry, 'id' | 'title' | 'driverId'>;
type Page =
  | { readonly at: 'chat' | 'delete' | 'branches' | 'projects' }
  /** The chat beside one it was forked from or that was forked from it. */
  | { readonly at: 'compared'; readonly other: SessionRecord; readonly comparison: ChatComparison }
  /** The chat is deleted, and these are still there. */
  | { readonly at: 'worktrees'; readonly left: LeftWorktree[] };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'setTransientStatus' | 'executeSlashLine'>;

interface Deleted {
  readonly warning?: string | undefined;
  readonly preservedWorktrees?: readonly LeftWorktree[] | undefined;
}

const NAME_CHARS = 60;
const nameOf = ({ title }: Pick<SessionRecord, 'title'>): string => shortTitle(sanitizeDisplayText(title), NAME_CHARS);

class ChatScreen extends PagesScreen<Page> {
  readonly name = 'Chat';

  constructor(
    tui: TuiSessionState,
    private readonly actions: Actions,
    private readonly list: SessionsModal,
    /** As it is in the list. */
    private readonly listed: ListedChat,
    private readonly goTo: (chat: ListedChat) => void,
  ) {
    super(tui, actions.renderNow, { at: 'chat' });
  }

  begin(): void {
    this.show();
    // The list only says that it waits.
    if (this.chat?.status === 'suspended' && !this.wait) this.attemptHere(() => this.client.loadSessionDetail(this.listed.id).then(this.renderNow));
  }

  protected leave(): void {
    if (!this.isOver()) showListAgain(this.tui, this.actions, this.list);
  }

  private get chat(): SessionRecord | undefined {
    return this.client.getState().sessions.find(({ id }) => id === this.listed.id);
  }

  private get wait() {
    return this.client.getState().suspendedBySession?.[this.listed.id];
  }

  private get title(): string {
    return sanitizeDisplayText(this.chat?.title ?? this.listed.title);
  }

  protected view(page: Page): View {
    if (page.at === 'worktrees') return this.worktreesView(page.left);
    const { chat } = this;
    if (!chat) return { title: this.title, lines: [{ text: 'This chat is deleted.' }], rows: [] };
    switch (page.at) {
      case 'chat': return this.chatView(chat);
      case 'delete': return this.deleteView();
      case 'branches': return {
        title: 'Compare It With',
        lines: [],
        rows: this.branchesOf(chat).map((other) => ({ id: other.id, label: nameOf(other), run: () => this.compare(other) })),
      };
      case 'projects': return {
        title: 'Move It To',
        lines: [{ text: 'It works in the folder of that project from then on.' }],
        rows: listedProjects(this.client.getState().projects, chat.projectId).map((project) => ({
          id: project.id,
          label: sanitizeDisplayText(project.name),
          detail: sanitizeDisplayText(project.path),
          right: project.id === chat.projectId ? 'it is here' : undefined,
          run: () => this.move(chat, project),
        })),
      };
      case 'compared': return this.comparedView(chat, this.branchesOf(chat).find(({ id }) => id === page.other.id), page.comparison);
    }
  }

  private branches: { readonly of: readonly SessionRecord[]; readonly others: readonly SessionRecord[] } | undefined;

  /** The other chats that were forked from it or from the same one. */
  private branchesOf(chat: SessionRecord): readonly SessionRecord[] {
    const { sessions } = this.client.getState();
    if (this.branches?.of !== sessions) this.branches = { of: sessions, others: collectBranchLineage(chat, sessions).filter(({ id }) => id !== chat.id) };
    return this.branches.others;
  }

  private compare(other: SessionRecord): void {
    const page: Page = {
      at: 'compared',
      other,
      comparison: new ChatComparison(this.client, [this.listed.id, other.id], () => !this.isOver() && this.page === page, this.renderNow),
    };
    this.open(page);
    page.comparison.begin();
  }

  private comparedView(chat: SessionRecord, other: SessionRecord | undefined, { compared, problem, loadAgain }: ChatComparison): View {
    const title = 'Compared Chats';
    if (!other) return { title, lines: [{ text: 'The other chat is deleted.' }], rows: [] };
    const { additions = 0, deletions = 0 } = compared ?? {};
    const only = (sign: string, lines: number, of: SessionRecord): { readonly text: string }[] => (
      lines === 0 ? [] : [{ text: `${sign} ${lines.toLocaleString()} ${lines === 1 ? 'line' : 'lines'} only in "${nameOf(of)}"` }]
    );
    return {
      title,
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The chats could not be loaded whole', problem), isWarning: true }]),
        ...(!compared
          ? problem === undefined ? [{ text: 'Loading both chats…' }] : []
          : additions + deletions === 0 ? [{ text: `This chat and "${nameOf(other)}" say the same.` }] : [...only('-', deletions, chat), ...only('+', additions, other)]),
      ],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: loadAgain }]),
        { id: 'other', label: `Open "${nameOf(other)}"`, right: other.id === this.tui.activeSessionId ? 'open now' : undefined, run: () => this.goTo(other) },
      ],
      diff: compared && compared.lines.length > 0 ? compared.lines : undefined,
      startAt: compared?.firstChange,
    };
  }

  private chatView(chat: SessionRecord): View {
    const { title } = this;
    const isWaiting = chat.status === 'suspended';
    const place = (label: string, change: ChatPlace, said: string): Row => ({
      id: Object.keys(change)[0]!,
      label,
      run: () => this.attempt(() => placeChat(this.call, chat.id, change), said),
    });
    return {
      title,
      lines: [
        { text: [nameOfProgram(chat.driverId), chat.model, stateWords(chat.status)].filter(Boolean).join(' · ') },
        ...(isWaiting ? [{ text: waitText(this.wait ?? {}) }] : []),
      ],
      rows: [
        { id: 'open', label: 'Open it', right: chat.id === this.tui.activeSessionId ? 'open now' : undefined, run: () => this.goTo(this.listed) },
        ...(isWaiting ? [{
          id: 'go-on', label: 'Go on now', decides: true, run: () => this.work('Letting it go on', () => goOnNow(this.call, chat.id, this.wait)),
        }] : []),
        {
          id: 'rename',
          label: 'Rename it',
          run: () => this.edit({
            label: `New title for "${title}"`,
            before: title,
            problemOf: (text) => (text.trim() ? undefined : 'A chat needs a title.'),
            save: (_, text) => this.rename(chat.id, text.trim()),
          }),
        },
        ...this.compareRows(this.branchesOf(chat)),
        ...this.moveRows(chat),
        chat.pinned
          ? place('Unpin it', { pinned: false }, 'It stands among the others again.')
          : place('Pin it above the others', { pinned: true }, 'It stands above the others now.'),
        chat.archived
          ? place('Take it out of the archive', { archived: false }, 'It is back in the list.')
          : place('Archive it', { archived: true }, 'It is archived. Tab in the list shows the archived chats.'),
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete' }) },
      ],
    };
  }

  private compareRows(branches: readonly SessionRecord[]): readonly Row[] {
    const [first] = branches;
    if (!first) return [];
    return [branches.length === 1
      ? { id: 'compare', label: `Compare it with "${nameOf(first)}"`, run: () => this.compare(first) }
      : { id: 'compare', label: 'Compare it with…', right: `${branches.length} branches`, run: () => this.open({ at: 'branches' }) }];
  }

  private moveRows({ projectId }: SessionRecord): readonly Row[] {
    const { projects, rights } = this.client.getState();
    // Only on a connection that may do everything.
    if (listedProjects(projects, projectId).length < 2 || rights !== undefined) return [];
    const here = projects.find(({ id }) => id === projectId);
    return [{ id: 'move', label: 'Move it to another project…', right: here && `now in ${sanitizeDisplayText(here.name)}`, run: () => this.open({ at: 'projects' }) }];
  }

  private move(chat: SessionRecord, project: ProjectRecord): void {
    this.back();
    if (project.id !== chat.projectId) this.work('Moving it', () => moveChat(this.call, chat.id, project));
  }

  private rename(sessionId: string, title: string): void {
    this.screen.editor = undefined;
    this.work('Renaming it', async () => {
      await this.call('session.update', { sessionId, title });
      return `The chat is called "${title}" now.`;
    });
  }

  private deleteView(): View {
    const isOpen = this.listed.id === this.tui.activeSessionId;
    return askFirst({
      title: 'Delete This Chat?',
      about: `${deleteChatText(this.title)}${isOpen ? ' You are in it now: a new chat begins.' : ''}`,
      label: 'Delete it',
      back: () => this.back(),
      act: () => this.delete(),
    });
  }

  private delete(): void {
    const { id } = this.listed;
    this.work('Deleting it', async () => {
      if (id === this.tui.activeSessionId) {
        await this.actions.executeSlashLine('/new');
        if (id === this.tui.activeSessionId) throw new Error('No new chat could be begun, so this one is still there.');
      }
      const { warning, preservedWorktrees: left = [] } = await this.call('session.delete', { sessionId: id }) as Deleted;
      // Only on a connection that may do everything.
      const isAskable = left.length > 0 && this.client.getState().rights === undefined;
      if (!this.isOver()) {
        if (isAskable) {
          // Of a deleted chat there is no page to go back to.
          this.screen.path.length = 0;
          this.open({ at: 'worktrees', left: [...left] });
        } else if (!warning) this.leave();
      }
      if (isAskable && !this.isOver()) return 'The chat is deleted.';
      return warning ? { said: warning, isPartly: true } : 'The chat is deleted.';
    });
  }

  private worktreesView(left: LeftWorktree[]): View {
    const one = left.length === 1;
    const about = ({ worktreePath, branchName, reason, lost, why }: LeftWorktree): string => {
      if (why) return staysText(worktreePath, why);
      const which = `${branchName ? ` on the branch "${branchName}"` : ''} at ${worktreePath}`;
      if (lost?.length === 0) return `The worktree${which} has ${reason ?? 'unmerged commits'}, which are on another branch or a remote as well.`;
      const what = lost ?? (reason ? [reason] : []);
      return `This is only in the worktree${which}, and is lost for good: ${what.join('; ') || 'work that is not merged'}.`;
    };
    return {
      ...askFirst({
        title: one ? "Remove the Chat's Worktree Too?" : "Remove the Chat's Worktrees Too?",
        about: '',
        label: one ? 'Remove it and its branch' : 'Remove them and their branches',
        back: () => this.leave(),
        act: () => this.removeWorktrees(left),
      }),
      lines: left.map((worktree) => ({ text: sanitizeDisplayText(about(worktree)) })),
    };
  }

  private removeWorktrees(left: LeftWorktree[]): void {
    const said = left.length === 1 ? 'The worktree is removed.' : 'The worktrees are removed.';
    this.work('Removing', async () => {
      // What is still there afterwards is asked about again.
      await removeLeftWorktrees(left, async (which) =>
        await this.call('session.delete', { sessionId: this.listed.id, ...which }) as { readonly worktreeRemoved?: boolean | undefined });
      if (!this.isOver()) this.leave();
      return said;
    });
  }
}

export function openChatScreen(
  tui: TuiSessionState, actions: Actions, list: SessionsModal, chat: ListedChat, goTo: (chat: ListedChat) => void,
): void {
  new ChatScreen(tui, actions, list, chat, goTo).begin();
}
