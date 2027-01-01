/**
 * Moving a chat to GoodVibes on another computer, saving it as a file and taking in one from a file, as pages of the
 * terminal app. What was begun goes on when they are closed, and they show it again.
 */
import { existsSync } from 'node:fs';
import {
  isUnknownMethod,
  linkedNow,
  noLongerLinked,
  readLinkedComputers,
  whyNotDone,
  whyNotLoaded,
  type GoodVibesClient,
  type LinkedComputer,
} from '@goodvibes/client-runtime';
import {
  ChatFiles,
  HANDOVER_WORDS as WORDS,
  howFarMoved,
  howFarOfFile,
  keepChatHere,
  moveChat,
  MOVES_SETTING,
  saveChat,
  takeInChat,
  type MovesNow,
  type WantedMove,
} from '@goodvibes/client-runtime/chat-handover';
import { firstChars, typedSecret, unrefTimer, whyNotIdle, type SessionRecord } from '@goodvibes/contracts';
import { SAID_ELSEWHERE_MS } from './status-notice.ts';
import { FilePicker } from './file-picker.ts';
import { sessionEntries } from './session-list.ts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { filterSessionModalEntries } from './modals.ts';
import { doneNotice, failedNotice, markFor } from './modals/notice.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { beginDownload, downloadsFolder, type ComingFile } from './file-downloads.ts';
import { collapseHome } from './splash.ts';
import { getActiveSession, sessionFolderHere, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';
import { closeFiles, openFiles } from './file-path-input.ts';

type Page = { readonly at: 'start' | 'chat' | 'move' | 'to' | 'save' | 'take-in' };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal' | 'setTransientStatus' | 'openWorkspaceModal'>;

const READ_EVERY_MS = 2_000;

/** A move that was begun here and has not ended. */
interface Moving {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  /** The person has asked for the chat to stay. */
  isKept: boolean;
}

/** What was begun in this terminal. */
interface UnderWay {
  readonly files: ChatFiles<GoodVibesClient>;
  readonly moves: Set<Moving>;
  /** The pages that were opened last. */
  screen?: HandoverScreen | undefined;
}

const underWay = new WeakMap<TuiSessionState, UnderWay>();

function underWayIn(tui: TuiSessionState): UnderWay {
  const known = underWay.get(tui);
  if (known) return known;
  const now: UnderWay = { files: new ChatFiles(() => now.screen?.redraw()), moves: new Set() };
  underWay.set(tui, now);
  return now;
}

const inPlain = (text: string): string => text;
const yesOrNo = (isOn: boolean): string => (isOn ? 'yes' : 'no');

class HandoverScreen extends PagesScreen<Page> {
  readonly name = 'Move or Save a Chat';
  private readonly underWay: UnderWay;
  private sessionId: string;
  private links: readonly LinkedComputer[] | undefined;
  private problem: string | undefined;
  /** Counts how often they were read; the newest answer is shown. */
  private linkTurn = 0;
  /**
   * The linked computer the chat goes to; `null` for one that isn't linked. It begins with the first one, and is changed
   * by the person alone: when its link is ended meanwhile, neither another one nor the address takes its place.
   */
  private to: LinkedComputer | null | undefined;
  private address = '';
  private token = '';
  /** What was filled in when a move began that has not failed: that is not lost when the pages are closed. */
  private used = { address: '', token: '' };
  private withChanges = true;
  private withHistory = true;
  /** All chats that wait to be moved or are on their way. */
  private moves: MovesNow = {};
  private timer: ReturnType<typeof setTimeout> | undefined;
  private leftOut: { readonly of: readonly string[]; readonly written: { readonly text: string } } | undefined;
  /** Where a file is looked for at first: chats are saved there. */
  private folder = '';
  private readonly picker = new FilePicker({
    screen: this.screen,
    from: () => this.folder,
    show: () => this.redraw(),
    take: (paths) => this.takeIn(paths),
  });

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
    this.underWay = underWayIn(tui);
    this.sessionId = tui.activeSessionId;
  }

  begin(): void {
    this.underWay.screen = this;
    this.show();
    this.load();
  }

  protected leave(): void {
    clearTimeout(this.timer);
    this.actions.closeModal(null);
  }

  protected override isFilledIn({ at }: Page): boolean {
    const isNew = (text: string, used: string): boolean => text.trim() !== '' && text !== used;
    return at === 'start' && (isNew(this.address, this.used.address) || isNew(this.token, this.used.token));
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) this.load();
    else if (kind === 'linkedComputers') void this.loadLinks();
  }

  redraw(): void {
    if (!this.isOver()) this.renderNow();
  }

  private load(): void {
    void this.loadLinks();
    void this.loadMoves();
  }

  private async loadLinks(): Promise<void> {
    const turn = ++this.linkTurn;
    let links = this.links;
    let problem: string | undefined;
    try {
      links = await readLinkedComputers(this.call);
    } catch (err) {
      // Nothing is linked as long as that part of GoodVibes is off.
      if (isUnknownMethod(err)) links = [];
      else problem = whyNotLoaded(err);
    }
    if (this.isOver() || turn !== this.linkTurn) return;
    this.keepingRows(() => {
      this.links = links;
      this.problem = problem;
      // What is being typed was begun for a computer that isn't linked
      if (this.to === undefined && !this.screen.editor) this.to = links?.[0];
    });
  }

  private get ownMove(): Moving | undefined {
    return [...this.underWay.moves].find(({ client, sessionId }) => client === this.client && sessionId === this.sessionId);
  }

  /** Again and again while the chat waits to be moved or is on its way. */
  private async loadMoves(): Promise<void> {
    clearTimeout(this.timer);
    const moves = await this.call('settings.get', { key: MOVES_SETTING }).then(
      (answer) => (answer as { readonly value: MovesNow | null }).value ?? {},
      () => this.moves,
    );
    if (this.isOver()) return;
    clearTimeout(this.timer);
    this.keepingRows(() => { this.moves = moves; });
    if (!moves[this.sessionId] && !this.ownMove) return;
    this.timer = setTimeout(() => void this.loadMoves(), READ_EVERY_MS);
    unrefTimer(this.timer);
  }

  private get session(): SessionRecord {
    return this.client.getState().sessions.find(({ id }) => id === this.sessionId) ?? getActiveSession(this.tui);
  }

  /** Says what came of something, on the pages that are open now or where everything else is said. */
  private tell(said: string, mark: (text: string) => string): void {
    const { screen } = this.underWay;
    if (screen && !screen.isOver()) screen.say(mark(said));
    else if (!this.tui.closed) this.actions.setTransientStatus(said, SAID_ELSEWHERE_MS);
  }

  private tellFailure(err: unknown): void {
    this.tell(err instanceof Error ? err.message : String(err), markFor(err));
  }

  override press(ev: ModalKeyEvent, nav: ModalNav): void {
    super.press(ev, nav);
    this.look();
  }

  override type(text: string): void {
    if (this.page.at === 'take-in' && this.picker.drop(text)) return;
    super.type(text);
    this.look();
  }

  override escape(): void {
    super.escape();
    this.look();
  }

  private look(): void {
    if (this.page.at === 'take-in') this.picker.look();
  }

  protected view({ at }: Page): View {
    switch (at) {
      case 'start': return this.startView();
      case 'chat': return this.chatView();
      case 'move': return this.moveView();
      case 'to': return this.toView();
      case 'save': return this.saveView();
      case 'take-in': return this.picker.view(WORDS.takeIn, WORDS.aboutTakingIn);
    }
  }

  private startView(): View {
    const { client, session, ownMove, underWay: { files } } = this;
    const move = this.moves[session.id];
    const saved = files.of(client, session.id);
    const takenIn = files.of(client);
    return {
      title: '',
      lines: [
        ...(move ? [{ text: howFarMoved(move) }] : ownMove ? [{ text: 'Moving…' }] : []),
        ...(saved?.stop ? [{ text: howFarOfFile(saved, 'Saving') }] : []),
        ...(takenIn ? [{ text: howFarOfFile(takenIn, 'Taking in') }] : []),
      ],
      rows: [
        { id: 'chat', label: 'Chat', detail: session.title, run: () => this.open({ at: 'chat' }) },
        move || ownMove
          ? { id: 'keep', label: WORDS.keep, decides: true, run: () => void this.keep() }
          : { id: 'move', label: `${WORDS.move}…`, run: () => this.open({ at: 'move' }) },
        saved?.stop
          ? { id: 'stop-saving', label: 'Stop saving it', decides: true, run: saved.stop }
          : { id: 'save', label: `${WORDS.save}…`, run: () => this.open({ at: 'save' }) },
        takenIn
          ? { id: 'stop-taking', label: `Stop taking in ${takenIn.name ?? 'the chat'}`, decides: true, run: takenIn.stop }
          : { id: 'take-in', label: `${WORDS.takeIn}…`, run: () => this.chooseFile() },
      ],
      written: saved && !saved.stop ? this.writtenOf(saved.leftOut) : undefined,
    };
  }

  /** The same object as long as it is the same list. */
  private writtenOf(of: readonly string[]): { readonly text: string } {
    if (this.leftOut?.of !== of) this.leftOut = { of, written: { text: [WORDS.leftOut, ...of.map((what) => `• ${what}`)].join('\n') } };
    return this.leftOut!.written;
  }

  private chatView(): View {
    const { search } = this.screen;
    return {
      title: 'Which chat',
      lines: [],
      search,
      rows: filterSessionModalEntries(sessionEntries(this.client.getState()), search).map(({ id, title }): Row => ({
        id,
        label: title,
        right: id === this.sessionId ? '✓' : undefined,
        run: () => {
          this.sessionId = id;
          this.back();
          void this.loadMoves();
        },
      })),
    };
  }

  private get chosen(): LinkedComputer | undefined {
    return linkedNow(this.links ?? [], this.to);
  }

  /** The chosen one, when its link was ended since. */
  private get ended(): LinkedComputer | undefined {
    return this.to && !this.chosen ? this.to : undefined;
  }

  private moveView(): View {
    const { links, problem, to, chosen, ended, session } = this;
    if (session.status === 'closed' || session.status === 'suspended') {
      return { title: WORDS.move, lines: [{ text: `${whyNotIdle(session)} You can save it as a file.` }], rows: [] };
    }
    return {
      title: WORDS.move,
      lines: [
        { text: WORDS.aboutMoving },
        ...(problem ? [{ text: whyNotDone('Your linked computers could not be loaded', problem), isWarning: true }] : links ? [] : [{ text: 'Loading…' }]),
        ...(ended ? [{ text: noLongerLinked(ended.label), isWarning: true }] : []),
        ...(links?.length === 0 && !ended ? [{ text: 'No computer is linked. You can link one, or give its address here.' }] : []),
      ],
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.loadLinks() }] : []),
        ...(links && (links.length > 0 || ended) ? [{
          id: 'to', label: WORDS.to, detail: (chosen ?? to)?.label ?? WORDS.notLinked, run: () => this.open({ at: 'to' }, chosen ? links.indexOf(chosen) : ended ? 0 : links.length),
        }] : []),
        ...(to ? [] : [this.field({ id: 'address', label: WORDS.address, value: this.address, help: `For example ${WORDS.example}` }, (text) => {
          this.address = text;
          this.to = null;
        })]),
        this.field({
          id: 'token', label: WORDS.token, value: this.token, isSecret: true, ...(to ? { help: WORDS.aboutToken, whenEmpty: 'only when none is stored here yet' } : {}),
        }, (text) => {
          this.token = typedSecret(text);
          this.to ??= null;
        }),
        { id: 'changes', label: WORDS.withChanges, right: yesOrNo(this.withChanges), run: () => {
          this.withChanges = !this.withChanges;
          this.renderNow();
        } },
        { id: 'begin', label: WORDS.moveIt, decides: true, run: () => this.move() },
        ...(links?.length === 0 ? [{ id: 'link', label: 'Link a computer…', run: () => void this.actions.openWorkspaceModal('linked') }] : []),
      ],
    };
  }

  private toView(): View {
    const { links = [], to: now, chosen } = this;
    const choose = (to: LinkedComputer | null) => () => {
      this.to = to;
      this.back();
    };
    return {
      title: WORDS.to,
      lines: [],
      rows: [
        ...links.map((link): Row => ({ id: link.id, label: link.label, detail: link.url, right: link === chosen ? '✓' : undefined, run: choose(link) })),
        { id: 'not-linked', label: WORDS.notLinked, right: now ? undefined : '✓', run: choose(null) },
      ],
    };
  }

  private move(): void {
    const { sessionId, chosen, address, token, withChanges } = this;
    if (this.ended) {
      this.say(failedNotice('First choose where the chat goes.'));
      return;
    }
    if (!chosen &&(!address.trim() || !token.trim())) {
      this.say(failedNotice('Fill in the address and the token of that computer first.'));
      return;
    }
    this.used = { address, token };
    this.back();
    void this.followMove({ sessionId, to: chosen ? { linkId: chosen.id } : { address }, token, withChanges });
  }

  private async followMove(wanted: WantedMove): Promise<void> {
    const { moves } = this.underWay;
    const moving: Moving = { client: this.client, sessionId: wanted.sessionId, isKept: false };
    moves.add(moving);
    void this.loadMoves();
    try {
      const { said, isWaiting } = await moveChat(this.call, wanted);
      moves.delete(moving);
      if (this.token === wanted.token) this.token = '';
      // The pages of a chat that waits say so as long as it does.
      if (!isWaiting || this.isOver()) this.tell(said, doneNotice);
    } catch (err) {
      moves.delete(moving);
      if (moving.isKept) {
        this.tell(WORDS.stays, doneNotice);
      } else {
        this.used = { address: '', token: '' };
        this.tellFailure(err);
      }
    }
    void this.underWay.screen?.loadMoves();
  }

  private async keep(): Promise<void> {
    const { ownMove, sessionId } = this;
    if (ownMove) ownMove.isKept = true;
    try {
      const isKept = await keepChatHere(this.call, sessionId);
      if (ownMove) ownMove.isKept = isKept;
      if (!isKept) this.tell(WORDS.isThere, inPlain);
      else if (!ownMove) this.tell(WORDS.stays, doneNotice);
    } catch (err) {
      if (ownMove) ownMove.isKept = false;
      this.tellFailure(err);
    }
    void this.loadMoves();
  }

  private saveView(): View {
    return {
      title: WORDS.save,
      lines: [{ text: WORDS.aboutSaving }, { text: 'It goes into your Downloads folder.' }],
      rows: [
        { id: 'history', label: WORDS.withHistory, right: yesOrNo(this.withHistory), run: () => {
          this.withHistory = !this.withHistory;
          this.renderNow();
        } },
        { id: 'begin', label: WORDS.saveIt, decides: true, run: () => this.save() },
      ],
    };
  }

  private save(): void {
    const { client, sessionId, withHistory: includeGit } = this;
    this.back();
    void this.underWay.files.follow({ client, sessionId }, {
      onStopped: () => this.tell(WORDS.notSaved, inPlain),
      onFailed: (err) => this.tellFailure(err),
      work: async (show, signal) => {
        const coming: { file?: ComingFile } = {};
        try {
          const { warnings } = await saveChat(client, { sessionId, includeGit }, async (dataBase64) => coming.file?.write(Buffer.from(dataBase64, 'base64')), {
            signal,
            onPacked: async ({ name, sizeBytes }) => {
              show({ name, totalBytes: sizeBytes });
              coming.file = await beginDownload(name, sizeBytes);
            },
            onBytes: (doneBytes) => show({ doneBytes }),
          });
          signal.throwIfAborted();
          const saved = `Saved as ${collapseHome(await coming.file!.finish())}`;
          show({ leftOut: warnings });
          this.tell(warnings.length === 0 ? saved : `${saved}. Not all of the chat is in it. The rest is named where you saved it.`, doneNotice);
        } catch (err) {
          await coming.file?.drop();
          throw err;
        }
      },
    });
  }

  private chooseFile(): void {
    const downloads = downloadsFolder();
    this.folder = existsSync(downloads) ? downloads : sessionFolderHere(this.tui);
    this.open({ at: 'take-in' });
    this.picker.begin();
  }

  private takeIn(paths: readonly string[]): void {
    if (paths.length > 1) {
      this.say(failedNotice('Take in one chat after the other.'));
      return;
    }
    const { client, call, underWay: { files } } = this;
    this.attempt(async () => {
      const opened = await openFiles(paths);
      const file = opened[0]!;
      if (!this.isOver() && this.page.at === 'take-in') this.back();
      const { name, sizeBytes, changedAt } = file;
      void files.follow({ client, name, totalBytes: sizeBytes }, {
        onStopped: () => this.tell(`"${name}" was not taken in.`, inPlain),
        onFailed: (err) => this.tellFailure(err),
        work: async (show, signal) => {
          await takeInChat(client, call, { ...file, id: firstChars(`${changedAt}:${sizeBytes}:${name}`, 256) }, { onBytes: (doneBytes) => show({ doneBytes }), signal });
          this.tell(WORDS.isHere, doneNotice);
        },
      }).finally(() => closeFiles(opened)).catch(() => {});
    });
  }
}

export function openHandoverScreen(tui: TuiSessionState, actions: Actions): void {
  new HandoverScreen(tui, actions).begin();
}
