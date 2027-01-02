/** The board as pages of the terminal app: the cards of a project by their columns, changing, moving and taking one, and what comes onto it. */
import {
  addBoardCard, deleteBoardCard, editBoardCard, giveBackBoardCard, loadBoard, moveBoardCard, putOnBoard, takeBoardCard, whyNotDone,
  whyNotLoaded, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { firstChars, listedProjects, unrefTimer } from '@goodvibes/contracts';
import {
  BOARD_COLUMN_NAMES, BOARD_COLUMNS, BOARD_SOURCES, BOARD_WITHOUT_PROJECT, cardTakenLine, heldBackLine, INCOMING_IS_CHECKED, REWORDED_MEANWHILE,
  TEXT_NOT_CHECKED, type BoardCard, type BoardColumn, type BoardSource, type IncomingItem,
} from '@goodvibes/contracts/board';
import { withModule } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { headed } from './page-components.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'board' | 'project' | 'new' | 'newColumn' | 'incoming' | 'source' }
  | { readonly at: 'card' | 'move' | 'delete'; readonly id: string }
  /** The card as it was when the user began to reword it. */
  | { readonly at: 'edit'; readonly from: BoardCard };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

/** The board comes with the work contracts. */
const BOARD_MODULE = 'mod-contracts';
const ROW_CHARS = 200;

const NO_CARD = { title: '', description: '', status: 'ready' as BoardColumn };
const NO_ITEM = { forge: 'github' as BoardSource, kind: 'pr' as IncomingItem['kind'], repo: '', number: '', title: '', author: '', body: '' };

const onOneLine = (text: string): string => firstChars(text.trim().replace(/\s+/g, ' '), ROW_CHARS);

class BoardScreen extends PagesScreen<Page> {
  readonly name = 'Board';
  private cards: readonly BoardCard[] | undefined;
  private problem: string | undefined;
  /** Empty for all projects. */
  private projectId: string;
  private newCard = NO_CARD;
  private newText = { title: '', description: '' };
  private item = NO_ITEM;
  /** An item is checked and put on the board. That takes as long as the decision model does, and the cards don't wait for it. */
  private isPutting = false;
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'board' });
    this.projectId = this.openProject;
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    clearTimeout(this.timer);
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'board') void this.load();
  }

  private get openProject(): string {
    const { sessions } = this.client.getState();
    return sessions.find(({ id }) => id === this.tui.activeSessionId)?.projectId ?? '';
  }

  private readonly callBoard: ProgramRpcCall = (method, params, options) => withModule(this.tui, BOARD_MODULE, () => this.call(method, params, options));

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const cards = await loadBoard(this.callBoard);
      put(() => {
        this.cards = cards;
        this.problem = undefined;
        this.readWhenFree(cards);
      });
    } catch (err) {
      put(() => { this.problem = whyNotLoaded(err); });
    }
  }

  /** A card that was taken is free again when its time is over; the service sends nothing then. */
  private readWhenFree(cards: readonly BoardCard[]): void {
    clearTimeout(this.timer);
    const nextFree = Math.min(...cards.flatMap(({ hasActiveLease, leaseExpiresAt }) => (hasActiveLease && leaseExpiresAt !== null ? [leaseExpiresAt] : [])));
    if (!Number.isFinite(nextFree)) return;
    this.timer = setTimeout(() => { if (!this.isOver()) void this.load(); }, Math.max(0, nextFree - Date.now()) + 1_000);
    unrefTimer(this.timer);
  }

  private change(doing: string, act: () => Promise<string>): void {
    this.work(doing, async () => {
      try {
        return await act();
      } finally {
        void this.load();
      }
    });
  }

  private get projectNames(): ReadonlyMap<string, string> {
    const { projects } = this.client.getState();
    const names = new Map(listedProjects(projects).map(({ id, name }) => [id, name]));
    for (const id of [this.projectId, this.openProject, ...(this.cards ?? []).map(({ projectId }) => projectId)]) {
      const name = projects.find((project) => project.id === id)?.name;
      if (id && !names.has(id) && (name || id !== this.openProject)) names.set(id, name ?? id);
    }
    return names;
  }

  private get projectForNew(): string {
    return this.projectId || this.openProject || BOARD_WITHOUT_PROJECT;
  }

  protected override isFilledIn(page: Page): boolean {
    const { at } = page;
    if (page.at === 'edit') return this.newText.title !== page.from.title || this.newText.description !== page.from.description;
    if (at === 'new') return `${this.newCard.title}${this.newCard.description}`.trim() !== '';
    return at === 'incoming' && `${this.item.repo}${this.item.number}${this.item.title}${this.item.author}${this.item.body}`.trim() !== '';
  }

  protected override drop({ at }: Page): void {
    if (at === 'new') this.newCard = NO_CARD;
    else if (at === 'incoming') this.item = NO_ITEM;
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'board': return this.boardView();
      case 'project': return this.projectView();
      case 'new': return this.newView();
      case 'newColumn': return this.columnView('Column of the new card', this.newCard.status, (status) => {
        this.newCard = { ...this.newCard, status };
        this.back();
      });
      case 'incoming': return this.incomingView();
      case 'source': return this.sourceView();
      case 'card':
      case 'move':
      case 'edit':
      case 'delete': {
        const cardId = page.at === 'edit' ? page.from.id : page.id;
        const card = this.cards?.find(({ id }) => id === cardId);
        if (!card) return { title: 'Card', lines: [{ text: 'This card is not on the board any more.', isWarning: true }], rows: [] };
        if (page.at === 'edit') return this.editView(card, page.from);
        if (page.at === 'delete') return this.deleteView(card);
        return page.at === 'card' ? this.cardView(card) : this.columnView(`Where "${onOneLine(card.title)}" goes`, card.status, (status) => {
          this.back();
          if (status !== card.status) this.move(card, status);
        });
      }
    }
  }

  private boardView(): View {
    const { cards, problem, projectId, projectNames } = this;
    const { search } = this.screen;
    const wanted = search.trim().toLowerCase();
    const ofProject = (cards ?? []).filter((card) => !projectId || card.projectId === projectId);
    const shown = ofProject.filter(({ title, description }) => !wanted || `${title}\n${description}`.toLowerCase().includes(wanted));
    return {
      title: '',
      search,
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The board could not be loaded', problem), isWarning: true }]),
        ...(cards || problem !== undefined ? [] : [{ text: 'Loading…' }]),
        ...(cards && ofProject.length === 0 ? [{ text: 'No cards yet.' }] : cards && shown.length === 0 ? [{ text: 'No card has these words.' }] : []),
      ],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
        ...BOARD_COLUMNS.flatMap((column) => {
          const inColumn = shown.filter(({ status }) => status === column);
          return headed(`${BOARD_COLUMN_NAMES[column]} (${inColumn.length})`, inColumn.map((card) => ({
            id: `card:${card.id}`,
            label: onOneLine(card.title),
            detail: projectId ? undefined : projectNames.get(card.projectId) ?? card.projectId,
            right: card.quarantined ? 'held back'
              : [...(card.hasActiveLease ? ['taken'] : []), ...(card.unchecked ? ['not checked'] : [])].join(', ') || undefined,
            run: () => this.open({ at: 'card', id: card.id }),
          })));
        }),
        ...(wanted ? [] : headed('Do', [
          { id: 'new', label: 'New card…', run: () => this.open({ at: 'new' }) },
          ...(this.mayDoEverything ? [{ id: 'incoming', label: 'Put a pull request or an issue on the board…', run: () => this.open({ at: 'incoming' }) }] : []),
          { id: 'project', label: 'Project', right: projectId ? projectNames.get(projectId) ?? projectId : 'all projects', run: () => this.open({ at: 'project' }) },
        ])),
      ],
    };
  }

  private projectView(): View {
    const { projectId } = this;
    return {
      title: 'Project of the board',
      lines: [],
      rows: [['', 'All projects'] as const, ...this.projectNames].map(([id, label]): Row => ({
        id: `project:${id}`,
        label,
        right: id === projectId ? 'shown now' : undefined,
        run: () => {
          this.projectId = id;
          this.back();
        },
      })),
    };
  }

  private columnView(title: string, now: BoardColumn, choose: (column: BoardColumn) => void): View {
    return {
      title,
      lines: [],
      rows: BOARD_COLUMNS.map((column): Row => ({
        id: column, label: BOARD_COLUMN_NAMES[column], right: column === now ? 'there now' : undefined, run: () => choose(column),
      })),
    };
  }

  private cardView(card: BoardCard): View {
    const { id, title, description, status, projectId, quarantined, quarantineReason, unchecked } = card;
    const taken = cardTakenLine(card);
    const isTakeable = !taken && !quarantined && status !== 'done' && status !== 'blocked';
    return {
      title: onOneLine(title),
      lines: [
        { text: `${BOARD_COLUMN_NAMES[status]}, ${this.projectNames.get(projectId) ?? projectId}` },
        ...(quarantined ? [{ text: heldBackLine(quarantineReason), isWarning: true }] : []),
        ...(unchecked ? [{ text: TEXT_NOT_CHECKED, isWarning: true }] : []),
        ...(taken ? [{ text: taken }] : []),
      ],
      ...(description ? { written: { text: description } } : {}),
      rows: [
        { id: 'move', label: 'Move it…', right: BOARD_COLUMN_NAMES[status], run: () => this.open({ at: 'move', id }) },
        ...(isTakeable ? [{
          id: 'take',
          label: 'Take it',
          decides: true,
          run: () => this.change('Taking it', async () => `${cardTakenLine(await takeBoardCard(this.callBoard, card)) ?? 'Taken'}: "${title}"`),
        }] : []),
        ...(taken ? [{
          id: 'giveBack',
          label: 'Give it back',
          decides: true,
          run: () => this.change('Giving it back', async () => {
            await giveBackBoardCard(this.callBoard, card);
            return `"${title}" is free again`;
          }),
        }] : []),
        {
          id: 'edit',
          label: 'Change its text…',
          run: () => {
            this.newText = { title, description };
            this.open({ at: 'edit', from: card });
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', id }) },
      ],
    };
  }

  private editView(card: BoardCard, from: BoardCard): View {
    const { title, description } = this.newText;
    const isReworded = card.title !== from.title || card.description !== from.description;
    return {
      title: `Text of "${onOneLine(from.title)}"`,
      lines: isReworded ? [{ text: REWORDED_MEANWHILE, isWarning: true }] : [],
      ...(isReworded ? { written: { text: `${card.title}\n\n${card.description}`.trimEnd() } } : {}),
      rows: [
        this.field({ id: 'title', label: 'Title', value: title }, (text) => { this.newText = { ...this.newText, title: text }; }),
        this.field({ id: 'description', label: 'Description', value: description, whenEmpty: 'if you like', isLong: true }, (text) => { this.newText = { ...this.newText, description: text }; }),
        {
          id: 'save',
          label: 'Save it',
          decides: true,
          run: () => {
            if (!title.trim()) {
              this.say(failedNotice('Fill in the title first.'));
              return;
            }
            const back = this.backFromHere();
            this.change('Saving it', async () => {
              const saved = await editBoardCard(this.callBoard, card, { title: title.trim(), description: description.trim() });
              back();
              return `Saved "${saved.title}"`;
            });
          },
        },
      ],
    };
  }

  private deleteView(card: BoardCard): View {
    return {
      title: `Delete "${onOneLine(card.title)}" from the board?`,
      lines: [],
      rows: [
        { id: 'keep', label: 'Keep it', run: () => this.back() },
        {
          id: 'delete',
          label: 'Delete',
          isDanger: true,
          decides: true,
          run: () => {
            const back = this.backFromHere(2);
            this.change('Deleting it', async () => {
              await deleteBoardCard(this.callBoard, card);
              back();
              return `Deleted "${card.title}"`;
            });
          },
        },
      ],
    };
  }

  private move(card: BoardCard, status: BoardColumn): void {
    this.change('Moving it', async () => {
      await moveBoardCard(this.callBoard, card, status);
      return `"${card.title}" is under "${BOARD_COLUMN_NAMES[status]}"`;
    });
  }

  private newView(): View {
    const { title, description, status } = this.newCard;
    return {
      title: 'New card',
      lines: [{ text: `It goes to ${this.projectNames.get(this.projectForNew) ?? this.projectForNew}.` }],
      rows: [
        this.field({ id: 'title', label: 'Title', value: title }, (text) => { this.newCard = { ...this.newCard, title: text }; }),
        this.field({ id: 'description', label: 'Description', value: description, whenEmpty: 'if you like', isLong: true }, (text) => { this.newCard = { ...this.newCard, description: text }; }),
        { id: 'column', label: 'Column', right: BOARD_COLUMN_NAMES[status], run: () => this.open({ at: 'newColumn' }) },
        {
          id: 'add',
          label: 'Add it',
          decides: true,
          run: () => {
            const card = this.newCard;
            if (!card.title.trim()) {
              this.say(failedNotice('Fill in the title first.'));
              return;
            }
            const back = this.backFromHere();
            this.change('Adding it', async () => {
              const added = await addBoardCard(this.callBoard, { ...card, title: card.title.trim(), description: card.description.trim(), projectId: this.projectForNew });
              if (this.newCard === card) this.newCard = NO_CARD;
              back();
              return `The card is under "${BOARD_COLUMN_NAMES[added.status]}"`;
            });
          },
        },
      ],
    };
  }

  private incomingView(): View {
    const { item } = this;
    const type = (part: Partial<typeof NO_ITEM>): void => { this.item = { ...this.item, ...part }; };
    const line = (key: 'repo' | 'number' | 'title' | 'author', label: string, help?: string): Row =>
      this.field({ id: key, label, value: item[key], help }, (text) => type({ [key]: text }));
    return {
      title: 'Put a pull request or an issue on the board',
      lines: [{ text: INCOMING_IS_CHECKED }],
      rows: [
        { id: 'forge', label: 'Where it comes from', right: BOARD_SOURCES[item.forge], run: () => this.open({ at: 'source' }) },
        {
          id: 'kind',
          label: 'What it is',
          right: item.kind === 'pr' ? 'pull request' : 'issue',
          run: () => {
            type({ kind: item.kind === 'pr' ? 'issue' : 'pr' });
            this.renderNow();
          },
        },
        line('repo', 'Repository', 'Written as owner/name.'),
        line('number', 'Number'),
        line('title', 'Title'),
        line('author', 'Who wrote it'),
        this.field({ id: 'body', label: 'Text', value: item.body, whenEmpty: 'if you like', isLong: true }, (body) => type({ body })),
        { id: 'put', label: this.isPutting ? 'Checking it…' : 'Put it on the board', isMuted: this.isPutting, decides: true, run: () => this.put() },
      ],
    };
  }

  private put(): void {
    if (this.isPutting) return;
    const { item } = this;
    const { forge, kind, body } = item;
    const [repo, number, title, author] = [item.repo.trim(), item.number.trim(), item.title.trim(), item.author.trim()];
    if (!repo || !number || !title || !author) {
      this.say(failedNotice('Fill in the repository, the number, the title and who wrote it first.'));
      return;
    }
    this.isPutting = true;
    const spendAgain = this.tui.onePress.spend();
    this.say(undefined);
    void putOnBoard(this.callBoard, {
      projectId: this.projectForNew, forge, kind, repo, number, title, author, ...(body.trim() ? { body: body.trim() } : {}),
    }, this.tui.activeSessionId || undefined).finally(() => {
      this.isPutting = false;
      // On another page Enter still means what the user is looking at.
      if (!this.isOver() && this.page.at === 'incoming') spendAgain();
      void this.load();
    }).then(({ said, inOneLine, modelFailed }) => {
      // Another item can be typed there by now.
      if (this.item === item) {
        this.item = NO_ITEM;
        if (!this.isOver() && this.page.at === 'incoming') this.back();
      }
      this.sayEnd((modelFailed ? failedNotice : doneNotice)(said), inOneLine);
    }, (err: unknown) => this.sayFailure(err, 'Putting it on the board'));
  }

  private sourceView(): View {
    return {
      title: 'Where it comes from',
      lines: [],
      rows: (Object.entries(BOARD_SOURCES) as ReadonlyArray<[BoardSource, string]>).map(([forge, label]): Row => ({
        id: forge,
        label,
        right: forge === this.item.forge ? 'chosen' : undefined,
        run: () => {
          this.item = { ...this.item, forge };
          this.back();
        },
      })),
    };
  }
}

export function openBoardScreen(tui: TuiSessionState, actions: Actions): void {
  new BoardScreen(tui, actions).begin();
}
