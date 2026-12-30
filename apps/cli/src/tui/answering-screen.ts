/** Which model answers in calls, as pages of the terminal app: for each program its model and how much it thinks. */
import { groupProgramModels, lastProgramModels, loadProgramModels, modelOptionsView, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { answeringLine, effortAsOption, otherAnswer, PART_WORDS as WORDS, type AnsweringProgram } from '@goodvibes/client-runtime/voice-parts';
import { acpModel, acpSelection, findProgramModel, REASONING_CHOICES, THINKING_OPTION, type AnsweringModels, type ProgramModels } from '@goodvibes/contracts';
import { headed, KeptRows } from './page-parts.ts';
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

interface ModelToChoose {
  /** As the chat of this program would name it; missing for what answers without a choice. */
  readonly model: string | undefined;
  readonly name: string;
  readonly detail?: string | undefined;
}

class AnsweringScreen extends PagesScreen<Page> {
  readonly name = WORDS.answering;
  private value: AnsweringModels;
  /** Of GoodVibes' own agent. */
  private models: readonly ModelToChoose[] | undefined;
  private readonly lists = new Map<string, ProgramModels>();
  private readonly entries = new Map<string, readonly ModelToChoose[]>();
  private readonly problems = new Map<string, string>();
  private readonly rows = new KeptRows<ModelToChoose>();

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly choice: AnsweringChoice) {
    super(tui, renderNow, choice.programs.length === 1 ? { at: 'program', key: choice.programs[0]!.key } : { at: 'programs' });
    this.value = choice.value;
  }

  begin(): void {
    this.show();
    for (const { key, program } of this.choice.programs) {
      if (this.value[key]?.model === undefined || program.driverId === 'native') continue;
      // Its last list is enough for a name, and does not start the program
      void this.call('drivers.models', { ...program, saved: true }).then((list) => this.keepingRows(() => this.take(key, list as ProgramModels)), () => {});
    }
  }

  protected leave(): void {
    if (!this.isOver()) this.choice.goBack();
  }

  private take(key: string, list: ProgramModels): void {
    this.lists.set(key, list);
    this.entries.delete(key);
    if (list.problem) this.problems.set(key, list.problem.message);
    else this.problems.delete(key);
  }

  private of(key: string): AnsweringProgram | undefined {
    return this.choice.programs.find((one) => one.key === key);
  }

  private async load(key: string): Promise<void> {
    const of = this.of(key);
    if (!of) return;
    try {
      if (of.program.driverId !== 'native') {
        await loadProgramModels(this.call, of.program, (list) => this.keepingRows(() => this.take(key, list)));
        return;
      }
      const { models } = await this.call('models.catalog', { waitForPlugins: false }) as { readonly models: ReadonlyArray<{ readonly id: string; readonly available: boolean }> };
      this.keepingRows(() => {
        this.models = models.filter(({ available }) => available).map(({ id }) => ({ model: id, name: id }));
        this.entries.delete(key);
        this.problems.delete(key);
      });
    } catch (err) {
      this.keepingRows(() => this.problems.set(key, whyNotLoaded(err)));
    }
  }

  private readonly nameOf = (key: string) => (model: string): string =>
    findProgramModel(this.lists.get(key)?.models ?? [], model)?.displayName ?? acpSelection(model).model ?? model;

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
            void this.load(key);
          },
        },
        {
          id: 'effort',
          label: 'Thinking…',
          right: chosen?.effort ?? unset,
          run: () => {
            this.open({ at: 'effort', key });
            void this.loadOptions(key);
          },
        },
        ...(chosen ? [{ id: 'unset', label: unset, run: () => this.choose(key, { model: undefined, effort: undefined }) }] : []),
      ],
    };
  }

  /** The program is asked only when it never gave a list. */
  private async loadOptions(key: string): Promise<void> {
    const of = this.of(key);
    if (!of || of.program.driverId === 'native') return;
    try {
      const list = await lastProgramModels(this.call, of.program);
      this.keepingRows(() => this.take(key, list));
    } catch (err) {
      this.keepingRows(() => this.problems.set(key, whyNotLoaded(err)));
    }
  }

  private toChoose(key: string): readonly ModelToChoose[] {
    const known = this.entries.get(key);
    if (known) return known;
    const { driverId, acpAgentId } = this.of(key)?.program ?? {};
    const models = driverId === 'native' ? this.models ?? [] : groupProgramModels(this.lists.get(key)?.models ?? []).flatMap((group) => group.models.map((listed) => ({
      model: acpAgentId ? acpModel(acpAgentId, listed.id) : listed.id,
      name: listed.displayName,
      detail: group.name ?? (listed.id === listed.displayName ? undefined : listed.id),
    })));
    const all = [{ model: undefined, name: this.choice.unset }, ...models];
    this.entries.set(key, all);
    return all;
  }

  private modelsView(key: string): View {
    const problem = this.problems.get(key);
    const typed = this.screen.search;
    const wanted = typed.trim().toLowerCase();
    const chosen = this.value[key]?.model;
    const isLoaded = this.lists.has(key) || (this.models !== undefined && this.of(key)?.program.driverId === 'native');
    const acpAgentId = this.of(key)?.program.acpAgentId;
    const found = this.toChoose(key).filter(({ name, model = '', detail = '' }) => [name, model, detail].some((text) => text.toLowerCase().includes(wanted)));
    const isTyped = wanted !== '' && !found.some(({ name, model }) => name === typed.trim() || model === typed.trim());
    return {
      title: WORDS.model,
      lines: [
        ...(problem ? [{ text: whyNotDone('The models could not be loaded', problem), isWarning: true }] : isLoaded ? [] : [{ text: 'Loading…' }]),
      ],
      search: typed,
      rows: [
        ...this.rows.of(found, `${key} ${chosen}`, ({ model, name, detail }) => ({
          id: `model:${model ?? ''}`,
          label: name,
          detail,
          right: model === chosen ? '✓' : undefined,
          run: () => {
            this.back();
            this.choose(key, { model });
          },
        })),
        ...(isTyped ? [{
          id: 'typed',
          label: `Use "${typed.trim()}"`,
          run: () => {
            this.back();
            this.choose(key, { model: acpAgentId ? acpModel(acpAgentId, typed.trim()) : typed.trim() });
          },
        }] : []),
      ],
    };
  }

  private effortView(key: string): View {
    const of = this.of(key);
    const { model, effort } = this.value[key] ?? {};
    const problem = this.problems.get(key);
    const levels = of?.program.driverId === 'native'
      ? REASONING_CHOICES.map((level) => ({ value: level === 'auto' ? null : level, label: level === 'auto' ? this.choice.unset : level }))
      : modelOptionsView({
        list: this.lists.get(key),
        conversation: { driverId: of?.program.driverId ?? 'codex', model, options: effortAsOption(effort) },
        programName: of?.name ?? key,
      })?.groups.find(({ id }) => id === THINKING_OPTION)?.rows;
    const rows = levels ?? [];
    return {
      title: 'Thinking',
      lines: rows.length > 0 ? [] : [{ text: problem ?? (this.lists.has(key) ? 'This model has no thinking levels to choose from.' : 'Loading…') }],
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
