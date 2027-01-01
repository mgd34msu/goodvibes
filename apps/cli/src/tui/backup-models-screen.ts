/** The models GoodVibes' own agent takes besides the one of a chat, as pages of the terminal app: the backups, and one for each difficulty of a message. */
import { whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  BACKUP_WORDS,
  DIFFICULTIES,
  DIFFICULTY_WORDS,
  movedBackup,
  readBackupModels,
  saveBackups,
  saveByDifficulty,
  withBackup,
  withDifficulty,
  type BesideTheChats,
  type Difficulty,
} from '@goodvibes/client-runtime/backup-models';
import { BACKUP_MODELS_ENTRY, DIFFICULTY_MODELS_ENTRY } from '../program-models.ts';
import type { SettingsModalEntry } from './modals.ts';
import { ModelPages } from './model-page.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'backups' | 'difficulties' | 'add' } | { readonly at: 'backup'; readonly model: string } | { readonly at: 'choose'; readonly difficulty: Difficulty };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const OWN = { driverId: 'native' } as const;

class BackupModelsScreen extends PagesScreen<Page> {
  readonly name: string;
  private stored: BesideTheChats | undefined;
  private problem: string | undefined;
  private readonly models = new ModelPages(this.call, (change) => this.keepingRows(change));
  private turn = 0;

  constructor(tui: TuiSessionState, renderNow: () => void, first: 'backups' | 'difficulties', private readonly goBack: () => void) {
    super(tui, renderNow, { at: first });
    this.name = first === 'backups' ? BACKUP_WORDS.title : DIFFICULTY_WORDS.title;
  }

  begin(): void {
    this.show();
    void this.load();
    const stop = this.client.subscribeEvents(({ event }) => {
      if (this.isOver()) stop();
      else if (event.type === 'settings.updated' || (event.type === 'list.updated' && event.list === 'decisionModel')) void this.load();
    });
  }

  protected leave(): void {
    if (!this.isOver()) this.goBack();
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    let stored: BesideTheChats | undefined;
    let problem: string | undefined;
    try {
      stored = await readBackupModels(this.call);
    } catch (err) {
      problem = whyNotLoaded(err);
    }
    if (turn !== this.turn) return;
    this.keepingRows(() => {
      this.stored = stored ?? this.stored;
      this.problem = problem;
    });
  }

  protected view(page: Page): View {
    const { stored, problem } = this;
    if (!stored) {
      return {
        title: '',
        lines: [problem === undefined ? { text: 'Loading…' } : { text: whyNotDone('These models could not be loaded', problem), isWarning: true }],
        rows: problem === undefined ? [] : [{ id: 'again', label: 'Load them again', run: () => void this.load() }],
      };
    }
    switch (page.at) {
      case 'backups': return this.backupsView(stored);
      case 'backup': return this.backupView(stored, page.model);
      case 'add': return this.addView();
      case 'difficulties': return this.difficultiesView(stored);
      case 'choose': return this.chooseView(stored, page.difficulty);
    }
  }

  private backupsView({ backups }: BesideTheChats): View {
    return {
      title: '',
      lines: [{ text: `${BACKUP_WORDS.about}${backups.length === 0 ? ` ${BACKUP_WORDS.none}` : ''}` }],
      rows: [
        ...backups.map((model, at): Row => ({ id: `backup:${model}`, label: `${at + 1}. ${model}`, run: () => this.open({ at: 'backup', model }) })),
        {
          id: 'add',
          label: 'Add a model…',
          run: () => {
            this.open({ at: 'add' });
            void this.models.load(OWN);
          },
        },
      ],
    };
  }

  private backupView({ backups }: BesideTheChats, model: string): View {
    const at = backups.indexOf(model);
    if (at < 0) return { title: 'Backup', lines: [{ text: 'This model is no longer among them.' }], rows: [] };
    const isFirst = at === 0;
    const isLast = at === backups.length - 1;
    const move = (by: 1 | -1) => () => this.changeBackups(movedBackup(backups, at, by), `${model} is asked ${by < 0 ? 'earlier' : 'later'} now`);
    return {
      title: model,
      lines: [{ text: `Number ${at + 1} of ${backups.length}.` }],
      rows: [
        { id: 'up', label: 'Ask it earlier', isMuted: isFirst, ...(isFirst ? {} : { run: move(-1) }) },
        { id: 'down', label: 'Ask it later', isMuted: isLast, ...(isLast ? {} : { run: move(1) }) },
        {
          id: 'remove',
          label: 'Remove it from the backup models',
          decides: true,
          run: () => {
            this.back();
            this.changeBackups(backups.filter((one) => one !== model), `${model} is no longer a backup`);
          },
        },
      ],
    };
  }

  private addView(): View {
    return this.models.view({
      program: OWN,
      title: 'Another backup',
      search: this.screen.search,
      chosen: null,
      choose: (model) => {
        this.back();
        if (model !== undefined) this.changeBackups(withBackup(this.stored?.backups ?? [], model), `${model} is a backup now`);
      },
    });
  }

  private difficultiesView({ byDifficulty, whyNotJudged }: BesideTheChats): View {
    return {
      title: '',
      lines: [{ text: DIFFICULTY_WORDS.about }, ...(whyNotJudged ? [{ text: whyNotJudged, isWarning: Object.keys(byDifficulty).length > 0 }] : [])],
      rows: DIFFICULTIES.map((difficulty): Row => {
        const { name, such } = DIFFICULTY_WORDS.of[difficulty];
        return {
          id: difficulty,
          label: `${name}…`,
          detail: such,
          right: byDifficulty[difficulty] ?? DIFFICULTY_WORDS.unset,
          run: () => {
            this.open({ at: 'choose', difficulty });
            void this.models.load(OWN);
          },
        };
      }),
    };
  }

  private chooseView({ byDifficulty }: BesideTheChats, difficulty: Difficulty): View {
    const { name } = DIFFICULTY_WORDS.of[difficulty];
    return this.models.view({
      program: OWN,
      title: name,
      search: this.screen.search,
      unset: DIFFICULTY_WORDS.unset,
      chosen: byDifficulty[difficulty],
      choose: (model) => {
        this.back();
        const next = withDifficulty(this.stored?.byDifficulty ?? {}, difficulty, model);
        this.change({ byDifficulty: next }, () => saveByDifficulty(this.call, next), `${name} go to ${model ?? 'the model of the chat'} now`);
      },
    });
  }

  private changeBackups(backups: readonly string[], done: string): void {
    this.change({ backups }, () => saveBackups(this.call, backups), done);
  }

  private change(next: Partial<BesideTheChats>, save: () => Promise<unknown>, done: string): void {
    this.work('Saving', async () => {
      await save();
      this.turn += 1;
      this.keepingRows(() => { if (this.stored) this.stored = { ...this.stored, ...next }; });
      return done;
    });
  }
}

/** What stands in the settings for them. */
export function backupModelEntries(stored: BesideTheChats | undefined): readonly SettingsModalEntry[] {
  const chosen = DIFFICULTIES.flatMap((difficulty) => {
    const model = stored?.byDifficulty[difficulty];
    return model === undefined ? [] : [`${DIFFICULTY_WORDS.of[difficulty].name.split(' ')[0]!.toLowerCase()}: ${model}`];
  });
  return [
    {
      id: BACKUP_MODELS_ENTRY,
      category: 'Models',
      label: 'Backup Models',
      description: BACKUP_WORDS.about,
      kind: 'action',
      value: stored === undefined ? '' : stored.backups.length > 0 ? stored.backups.join(', ') : 'none',
    },
    {
      id: DIFFICULTY_MODELS_ENTRY,
      category: 'Models',
      label: 'Models by Difficulty',
      description: DIFFICULTY_WORDS.about,
      kind: 'action',
      value: stored === undefined ? '' : chosen.length > 0 ? chosen.join(', ') : DIFFICULTY_WORDS.unset.toLowerCase(),
    },
  ];
}

export function openBackupModels(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow'>, first: 'backups' | 'difficulties', goBack: () => void): void {
  new BackupModelsScreen(tui, actions.renderNow, first, goBack).begin();
}
