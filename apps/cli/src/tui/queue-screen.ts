/** The messages of a chat that wait for the reply to end, as pages of the terminal app: read one, change it or take it back. */
import { firstChars, NO_LONGER_WAITS, shownMessage, withOtherText, type QueuedMessageRecord } from '@goodvibes/contracts';
import { sendMessage } from '../send-message.ts';
import { oneLine } from './modals/mail.ts';
import { PagesScreen, type View as PagesView } from './pages.ts';
import { clipText } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' }
  | { readonly at: 'message'; readonly id: string };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const TEXT_CHARS = 200;

class QueueScreen extends PagesScreen<Page> {
  readonly name = 'Waiting to Be Sent';

  constructor(tui: TuiSessionState, private readonly actions: Actions, private readonly sessionId: string) {
    super(tui, actions.renderNow, { at: 'list' });
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  private waiting(): readonly QueuedMessageRecord[] {
    return this.client.getState().queuedBySession[this.sessionId] ?? [];
  }

  protected view(page: Page): View {
    return page.at === 'list' ? this.listView() : this.messageView(page.id);
  }

  private listView(): View {
    const waiting = this.waiting();
    return {
      title: '',
      lines: [{ text: waiting.length === 0 ? 'No message waits to be sent in this chat.' : 'They go out in this order, each when the reply before it has ended.' }],
      rows: [
        ...waiting.map((message, at) => ({
          id: message.id,
          label: `#${at + 1}`,
          detail: clipText(oneLine(firstChars(shownMessage(message), 4 * TEXT_CHARS)), TEXT_CHARS),
          run: () => this.open({ at: 'message', id: message.id }),
        })),
        { id: 'add', label: 'Write a Message', detail: 'For when the reply has ended', run: () => this.add() },
      ],
    };
  }

  private add(): void {
    this.write({
      label: 'Message',
      before: '',
      problemOf: (text) => (text.trim() === '' ? 'Write what to send.' : undefined),
      save: (_, text) => {
        const close = this.closeOnceTaken();
        this.attempt(async () => {
          await sendMessage(this.client, 'turn.send', { sessionId: this.sessionId, content: text.trim() });
          close();
        }, 'The message is sent, or goes out when the reply has ended.');
      },
    });
  }

  private messageView(id: string): View {
    const waiting = this.waiting();
    const at = waiting.findIndex((message) => message.id === id);
    const message = waiting[at];
    if (!message) return { title: 'Message', lines: [{ text: NO_LONGER_WAITS }], rows: [] };
    const files = message.attachments ?? [];
    return {
      title: `#${at + 1} of ${waiting.length}`,
      lines: files.length > 0 ? [{ text: `With ${files.map(({ name }) => name).join(', ')}` }] : [],
      rows: [
        // What an outside program goes on with by itself, and what has happened, is no text of the person's.
        ...(message.ownTurn || message.happened ? [] : [{ id: 'edit', label: 'Edit', run: () => this.change(message) }]),
        { id: 'remove', label: 'Remove', isDanger: true, decides: true, run: () => this.remove(id) },
      ],
      written: { text: shownMessage(message) },
    };
  }

  private change({ id, content }: QueuedMessageRecord): void {
    this.write({
      label: 'Message',
      before: shownMessage({ content }),
      problemOf: (text) => (text.trim() === '' ? 'Without a text it can only be removed.' : undefined),
      save: (_, text) => {
        const close = this.closeOnceTaken();
        this.attempt(async () => {
          await this.call('queue.edit', { sessionId: this.sessionId, itemId: id, content: withOtherText(content, text.trim()) });
          close();
        }, 'The message is changed.');
      },
    });
  }

  private remove(id: string): void {
    const back = this.backFromHere();
    this.attempt(async () => {
      const { deleted } = await this.call('queue.delete', { sessionId: this.sessionId, itemId: id }) as { readonly deleted: boolean };
      if (!deleted) throw new Error(NO_LONGER_WAITS);
      back();
    }, 'The message is not sent.');
  }
}

export function openQueueScreen(tui: TuiSessionState, actions: Actions): void {
  new QueueScreen(tui, actions, tui.activeSessionId).show();
}
