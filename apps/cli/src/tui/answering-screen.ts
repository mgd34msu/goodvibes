/** Which model answers in calls, as pages of the terminal app: for each program its model and how much it thinks. */
import { modelOptionsView } from '@goodvibes/client-runtime';
import { answeringLine, effortAsOption, otherAnswer, PART_WORDS as WORDS, type AnsweringProgram } from '@goodvibes/client-runtime/voice-pipeline';
import { REASONING_CHOICES, THINKING_OPTION, type AnsweringModels, type ProgramRef } from '@goodvibes/contracts';
import { ModelPages } from './model-page.ts';
import { headed } from './page-components.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'programs' } | { readonly at: 'program' | 'models' | 'effort'; readonly key: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

export interface AnsweringChoice {
  readonly programs: readonly AnsweringProgram[];
  readonly value: AnsweringModels;
  /** What answers without a choice here, in words. */
  readonly unset: string;
  /** Saves it. What it throws is said on the screen. */
  readonly choose: (value: AnsweringModels) => Promise<unknown>;
  readonly goBack: () => void;
}

class AnsweringScreen extends PagesScreen<Page> {
  readonly name = WORDS.answering;
  private value: AnsweringModels;
  private readonly models = new ModelPages(this.call, (change) => this.keepingRows(change));

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly choice: AnsweringChoice) {
    super(tui, renderNow, choice.programs.length === 1 ? { at: 'program', key: choice.programs[0]!.key } : { at: 'programs' });
    this.value = choice.value;
  }

  begin(): void {
    this.show();
    for (const { key, program } of this.choice.programs) {
      if (this.value[key]?.model !== undefined) void this.models.loadLast(program);
    }
  }

  protected leave(): void {
    if (!this.isOver()) this.choice.goBack();
  }

  private of(key: string): AnsweringProgram | undefined {
    return this.choice.programs.find((one) => one.key === key);
  }

  private programOf(key: string): ProgramRef {
    return this.of(key)?.program ?? { driverId: 'native' };
  }

  private readonly nameOf = (key: string) => (model: string): string => this.models.nameOf(this.programOf(key), model);

  protected view(page: Page): View {
    switch (page.at) {
      case 'programs': return this.programsView();
      case 'program': return this.programView(page.key);
      case 'models': return this.modelsView(page.key);
      case 'effort': return this.effortView(page.key);
    }
  }

  private programsView(): View {
    return {
      title: '',
      lines: [{ text: WORDS.aboutAnswering }],
      rows: this.choice.programs.map(({ key, name }): Row => ({
        id: `program:${key}`,
        label: name,
        right: answeringLine(this.value[key], this.choice.unset, this.nameOf(key)),
        run: () => this.open({ at: 'program', key }),
      })),
    };
  }

  private programView(key: string): View {
    const chosen = this.value[key];
    const { unset } = this.choice;
    return {
      title: this.of(key)?.name ?? key,
      lines: this.choice.programs.length === 1 ? [{ text: WORDS.aboutAnswering }] : [],
      rows: [
        {
          id: 'model',
          label: `${WORDS.model}…`,
          right: chosen?.model === undefined ? unset : this.nameOf(key)(chosen.model),
          run: () => {
            this.open({ at: 'models', key });
            void this.models.load(this.programOf(key));
          },
        },
        {
          id: 'effort',
          label: 'Thinking…',
          right: chosen?.effort ?? unset,
          run: () => {
            this.open({ at: 'effort', key });
            void this.models.loadLast(this.programOf(key), true);
          },
        },
        ...(chosen ? [{ id: 'unset', label: unset, run: () => this.choose(key, { model: undefined, effort: undefined }) }] : []),
      ],
    };
  }

  private modelsView(key: string): View {
    return this.models.view({
      program: this.programOf(key),
      title: WORDS.model,
      search: this.screen.search,
      unset: this.choice.unset,
      chosen: this.value[key]?.model,
      choose: (model) => {
        this.back();
        this.choose(key, { model });
      },
    });
  }

  private effortView(key: string): View {
    const of = this.of(key);
    const { model, effort } = this.value[key] ?? {};
    const list = this.models.listOf(this.programOf(key));
    const levels = of?.program.driverId === 'native'
      ? REASONING_CHOICES.map((level) => ({ value: level === 'auto' ? null : level, label: level === 'auto' ? this.choice.unset : level }))
      : modelOptionsView({
        list,
        conversation: { driverId: of?.program.driverId ?? 'codex', model, options: effortAsOption(effort) },
        programName: of?.name ?? key,
      })?.groups.find(({ id }) => id === THINKING_OPTION)?.rows;
    const rows = levels ?? [];
    return {
      title: 'Thinking',
      lines: rows.length > 0 ? [] : [{ text: this.models.problemOf(this.programOf(key)) ?? (list ? 'This model has no thinking levels to choose from.' : 'Loading…') }],
      rows: headed('', [
        ...(rows.length > 0 && !rows.some(({ value }) => value === null) ? [{ value: null, label: this.choice.unset }] : []),
        ...rows,
      ].map(({ value, label }): Row => ({
        id: `effort:${value ?? ''}`,
        label: value === null ? this.choice.unset : label,
        right: (value ?? undefined) === effort ? '✓' : undefined,
        run: () => {
          this.back();
          this.choose(key, { effort: value ?? undefined });
        },
      }))),
    };
  }

  private choose(key: string, change: Parameters<typeof otherAnswer>[2]): void {
    this.work('Saving', async () => {
      const value = otherAnswer(this.value, key, change);
      await this.choice.choose(value);
      this.keepingRows(() => { this.value = value; });
      return 'Saved the model for calls';
    });
  }
}

/** Shows what answers in calls, and gives the screen back with `goBack`. */
export function openAnsweringScreen(tui: TuiSessionState, renderNow: () => void, choice: AnsweringChoice): void {
  new AnsweringScreen(tui, renderNow, choice).begin();
}
