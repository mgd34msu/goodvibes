/** What can be done with one chat of the list, as pages of the terminal app: open, rename, pin, archive and delete it, and let it go on. */
import {
  deleteChatText,
  goOnNow,
  nameOfProgram,
  placeChat,
  stateWords,
  waitText,
  type ChatPlace,
  type LeftWorktree,
} from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { showListAgain, type SessionsModal } from './found-chats.ts';
import { askFirst } from './page-parts.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'chat' | 'delete' }
  /** The chat is deleted, and these are still there. */
  | { readonly at: 'worktrees'; readonly left: readonly LeftWorktree[] };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'setTransientStatus' | 'executeSlashLine'>;

interface Deleted {
  readonly warning?: string | undefined;
  readonly preservedWorktrees?: readonly LeftWorktree[] | undefined;
}

class ChatScreen extends PagesScreen<Page> {
  readonly name = 'Chat';

  constructor(
    tui: TuiSessionState,
    private readonly actions: Actions,
    private readonly list: SessionsModal,
    /** As it is in the list. */
    private readonly listed: Pick<SessionRecord, 'id' | 'title'>,
    private readonly openIt: () => void,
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
    return page.at === 'delete' ? this.deleteView() : this.chatView(chat);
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
        { id: 'open', label: 'Open it', right: chat.id === this.tui.activeSessionId ? 'open now' : undefined, run: this.openIt },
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
          this.open({ at: 'worktrees', left });
        } else if (!warning) this.leave();
      }
      if (isAskable && !this.isOver()) return 'The chat is deleted.';
      return warning ? { said: warning, isPartly: true } : 'The chat is deleted.';
    });
  }

  private worktreesView(left: readonly LeftWorktree[]): View {
    const one = left.length === 1;
    const about = ({ worktreePath, branchName, reason, lost }: LeftWorktree): string => {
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

  private removeWorktrees(left: readonly LeftWorktree[]): void {
    this.work('Removing', async () => {
      for (const { worktreePath, branchName } of left) {
        const { worktreeRemoved } = await this.call('session.delete', {
          sessionId: this.listed.id, forceDeleteWorktree: true, worktreePath, ...(branchName ? { branchName } : {}),
        }) as { readonly worktreeRemoved?: boolean | undefined };
        if (!worktreeRemoved) throw new Error(`The worktree at ${worktreePath} was not removed.`);
      }
      if (!this.isOver()) this.leave();
      return left.length === 1 ? 'The worktree is removed.' : 'The worktrees are removed.';
    });
  }
}

export function openChatScreen(
  tui: TuiSessionState, actions: Actions, list: SessionsModal, chat: Pick<SessionRecord, 'id' | 'title'>, openIt: () => void,
): void {
  new ChatScreen(tui, actions, list, chat, openIt).begin();
}
