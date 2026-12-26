/** The skills that were written down from conversations, as pages of the terminal app: read one, take it or turn it down. */
import { loadSkillProposals, rejectSkillProposal, takeSkillProposal, whyNotDone, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { proposalSourceLine, type SkillProposal } from '@goodvibes/contracts/board';
import { withModule } from './modal-keys/loaders.ts';
import { PagedRows } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'list' } | { readonly at: 'proposal'; readonly proposal: SkillProposal };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const SKILLS_MODULE = 'mod-skills';
const ROW_CHARS = 200;

class ProposalScreen extends PagesScreen<Page> {
  readonly name = 'Proposed Skills';
  private readonly list: PagedRows<SkillProposal>;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
    this.list = new PagedRows(
      ({ limit, offset }) => loadSkillProposals(this.callSkills, { limit, offset }),
      () => this.follow(({ at }) => at === 'list', this.list.selectedIndex),
    );
  }

  begin(): void {
    this.show();
    void this.list.reload();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'proposals') void this.list.reload();
  }

  private readonly callSkills: ProgramRpcCall = (method, params, options) => withModule(this.tui, SKILLS_MODULE, () => this.call(method, params, options));

  protected override selected(page: Page, index: number): void {
    if (page.at === 'list') this.list.select(index);
  }

  protected view(page: Page): View {
    return page.at === 'list' ? this.listView() : this.proposalView(page.proposal);
  }

  private listView(): View {
    const { rows, total, problem } = this.list;
    return {
      title: '',
      lines: [
        { text: 'GoodVibes writes them down from your conversations. An agent uses one only after you take it.' },
        ...(problem === undefined ? [] : [{ text: whyNotDone('The proposals could not be loaded', problem), isWarning: true }]),
        ...(rows ? (total === 0 ? [{ text: 'No proposals at the moment.' }] : []) : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...(rows ?? []).map((proposal) => ({
          id: proposal.id,
          label: proposal.name,
          detail: firstChars(proposal.description, ROW_CHARS),
          run: () => this.open({ at: 'proposal', proposal }),
        })),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.list.reload() }]),
      ],
    };
  }

  private proposalView(proposal: SkillProposal): View {
    const { id, name, description, body } = proposal;
    const source = proposalSourceLine(proposal);
    return {
      title: name,
      lines: [{ text: description }, ...(source ? [{ text: source, isWarning: true }] : [])],
      written: { text: body },
      rows: [
        {
          id: 'take',
          label: 'Take it',
          decides: true,
          run: () => this.settle(proposal, 'Taking it', async () => {
            await takeSkillProposal(this.callSkills, id);
            return `Agents can use the skill "${name}" now`;
          }),
        },
        {
          id: 'reject',
          label: 'Turn it down…',
          isDanger: true,
          run: () => this.edit({
            label: 'Why you turn it down',
            help: 'If you like. Enter turns it down.',
            before: '',
            enter: 'turn it down',
            save: (_, reason) => {
              this.screen.editor = undefined;
              this.settle(proposal, 'Turning it down', async () => {
                await rejectSkillProposal(this.callSkills, id, reason.trim() || undefined);
                return `Turned down "${name}"`;
              });
            },
          }),
        },
      ],
    };
  }

  private settle({ id }: SkillProposal, doing: string, act: () => Promise<string>): void {
    this.work(doing, async () => {
      const said = await act();
      const { page } = this;
      if (!this.isOver() && page.at === 'proposal' && page.proposal.id === id) this.back();
      void this.list.reload();
      return said;
    });
  }
}

export function openProposalScreen(tui: TuiSessionState, actions: Actions): void {
  new ProposalScreen(tui, actions).begin();
}
