/** The models for agents, as pages of the terminal app: which ones, what each is good for, and another one. */
import { nameOfProgram, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { AGENT_MODEL_WORDS as WORDS, agentModelName } from '@goodvibes/client-runtime/agents-at-work';
import { answeringPrograms, readAcpAgents, type AnsweringProgram } from '@goodvibes/client-runtime/voice-parts';
import { acpModel, acpSelection, MAX_AGENT_MODEL_NOTE_CHARS, type AgentModel, type ListedAgentModel } from '@goodvibes/contracts';
import { ModelPages } from './model-page.ts';
import { PagesScreen, type ChangeKind, type Row, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'models' | 'programs' } | { readonly at: 'model' | 'choose'; readonly key: string };
type View = PagesView<unknown>;
interface Listed { readonly models: readonly ListedAgentModel[] }

const keyOf = ({ driverId, model }: AgentModel): string => `${driverId}/${model ?? ''}`;

class AgentModelsScreen extends PagesScreen<Page> {
  readonly name = WORDS.title;
  private models: readonly ListedAgentModel[] | undefined;
  private problem: unknown;
  private agents: ReadonlyMap<string, string> = new Map();
  private readonly toChoose = new ModelPages(this.call, (change) => this.keepingRows(change));
  private turn = 0;

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly goBack: () => void) {
    super(tui, renderNow, { at: 'models' });
  }

  begin(): void {
    this.show();
    void this.load();
    // Without them only the agents over ACP can't be chosen
    readAcpAgents(this.call).then((agents) => this.keepingRows(() => { this.agents = agents; }), () => {});
  }

  protected leave(): void {
    if (!this.isOver()) this.goBack();
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'agentModels') void this.load();
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    let models: readonly ListedAgentModel[] | undefined;
    let problem: unknown;
    try {
      ({ models } = await this.call('agents.models', {}) as Listed);
    } catch (err) {
      problem = whyNotLoaded(err);
    }
    if (turn !== this.turn) return;
    this.keepingRows(() => {
      this.models = models ?? this.models;
      this.problem = problem;
    });
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'models': return this.modelsView();
      case 'programs': return this.programsView();
      case 'model': return this.modelView(page.key);
      case 'choose': return this.chooseView(page.key);
    }
  }

  private programs(): readonly AnsweringProgram[] {
    return answeringPrograms(this.client.getState().drivers, this.agents, {});
  }

  private programOf({ driverId, model }: ListedAgentModel): string {
    const { acpAgentId } = driverId === 'acp' ? acpSelection(model) : { acpAgentId: undefined };
    return (acpAgentId && this.agents.get(acpAgentId)) ?? nameOfProgram(driverId);
  }

  private modelsView(): View {
    const { models, problem } = this;
    return {
      title: '',
      lines: [
        { text: `${WORDS.about}${models?.length === 0 ? ` ${WORDS.none}` : ''}` },
        ...(problem === undefined ? models ? [] : [{ text: 'Loading…' }] : [{ text: whyNotDone(`${WORDS.title} could not be loaded`, problem), isWarning: true }]),
      ],
      rows: [
        ...(models ?? []).map((entry): Row<unknown> => ({
          id: `model:${keyOf(entry)}`,
          label: agentModelName(entry),
          detail: [this.programOf(entry), entry.note].filter(Boolean).join(' · '),
          right: entry.canBeUsed ? undefined : WORDS.notHere,
          run: () => this.open({ at: 'model', key: keyOf(entry) }),
        })),
        ...(models ? [{ id: 'add', label: 'Add a model…', run: () => this.open({ at: 'programs' }) }] : []),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Load them again', run: () => void this.load() }]),
      ],
    };
  }

  private modelView(key: string): View {
    const entry = this.models?.find((one) => keyOf(one) === key);
    if (!entry) return { title: 'Model', lines: [{ text: 'This model is no longer among them.' }], rows: [] };
    const { driverId, model, note = '', canBeUsed } = entry;
    const name = agentModelName(entry);
    return {
      title: name,
      lines: [{ text: `${this.programOf(entry)}${canBeUsed ? '' : `, ${WORDS.notHere}`}` }],
      rows: [
        this.field({
          id: 'note',
          label: 'What it\'s good for',
          value: note,
          whenEmpty: 'nothing written',
          help: 'Such as design. A chat that starts an agent reads this.',
          problemOf: (text) => (text.trim().length > MAX_AGENT_MODEL_NOTE_CHARS ? `It can have ${MAX_AGENT_MODEL_NOTE_CHARS} characters.` : undefined),
        }, (text) => this.change({ add: { driverId, model, note: text } }, `Saved what ${name} is good for`)),
        {
          id: 'remove',
          label: 'Remove it from the models for agents',
          decides: true,
          run: () => {
            this.back();
            this.change({ remove: { driverId, model } }, `Agents no longer get ${name}`);
          },
        },
      ],
    };
  }

  private programsView(): View {
    return {
      title: 'Program of the model',
      lines: [],
      rows: this.programs().map(({ key, program, name }): Row<unknown> => ({
        id: `program:${key}`,
        label: name,
        run: () => {
          this.open({ at: 'choose', key });
          void this.toChoose.load(program);
        },
      })),
    };
  }

  private chooseView(key: string): View {
    const { program, name } = this.programs().find((one) => one.key === key) ?? { program: { driverId: 'native' as const }, name: '' };
    const { driverId, acpAgentId } = program;
    return this.toChoose.view({
      program,
      title: `Model of ${name}`,
      search: this.screen.search,
      unset: WORDS.usual,
      chosen: null,
      choose: (chosen) => {
        const model = acpAgentId ? acpModel(acpAgentId, chosen) : chosen;
        this.back();
        this.back();
        this.change({ add: { driverId, model } }, `Agents can have ${chosen ? this.toChoose.nameOf(program, chosen) : `the default model of ${name}`} now`);
      },
    });
  }

  private change(change: { readonly add?: AgentModel; readonly remove?: AgentModel }, done: string): void {
    this.work('Saving', async () => {
      const { models } = await this.call('agents.changeModels', change) as Listed;
      this.turn += 1;
      this.keepingRows(() => {
        this.models = models;
        this.problem = undefined;
      });
      return done;
    });
  }
}

export function openAgentModels(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow'>, goBack: () => void): void {
  new AgentModelsScreen(tui, actions.renderNow, goBack).begin();
}
