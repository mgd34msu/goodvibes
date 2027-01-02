/** The projects, as pages of the terminal app: see where each one is, and take one off the list. */
import { listedChats, listedProjects, takeProjectOffList } from '@goodvibes/client-runtime';
import type { ProjectRecord } from '@goodvibes/contracts';
import { oneLine } from './modals/mail.ts';
import { foundRows } from './page-components.ts';
import { PagesScreen, type Row, type View } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'list' } | { readonly at: 'project'; readonly project: ProjectRecord };
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const chatsText = (count: number): string => (count === 1 ? '1 chat' : `${count.toLocaleString()} chats`);

class ProjectScreen extends PagesScreen<Page> {
  readonly name = 'Projects';

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  protected view(page: Page): View<unknown> {
    return page.at === 'list' ? this.listView() : this.projectView(page.project);
  }

  private get chatCounts(): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();
    for (const { projectId } of listedChats(this.client.getState())) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
    return counts;
  }

  private listView(): View<unknown> {
    const projects = listedProjects(this.client.getState().projects);
    const { chatCounts } = this;
    return {
      title: '',
      lines: projects.length === 0 ? [{ text: 'There is no project in the list. A folder becomes one when you start GoodVibes in it.' }] : [],
      search: projects.length > 0 ? this.screen.search : undefined,
      rows: foundRows(projects.map((project): Row<unknown> => ({
        id: project.id,
        label: oneLine(project.name),
        detail: oneLine(project.path),
        right: chatsText(chatCounts.get(project.id) ?? 0),
        run: () => this.open({ at: 'project', project }),
      })), this.screen.search),
    };
  }

  private projectView(project: ProjectRecord): View<unknown> {
    const { name, path } = this.client.getState().projects.find(({ id }) => id === project.id) ?? project;
    return {
      title: oneLine(name),
      lines: [{ text: oneLine(path) }, { text: chatsText(this.chatCounts.get(project.id) ?? 0) }],
      rows: [{ id: 'off', label: 'Take it off the list', detail: 'its folder and its chats stay', decides: true, run: () => this.takeOffList(project) }],
    };
  }

  private takeOffList(project: ProjectRecord): void {
    this.work('Taking it off the list', async () => {
      const said = await takeProjectOffList(this.call, project);
      const { page } = this;
      if (!this.isOver() && page.at === 'project' && page.project.id === project.id) {
        this.back();
        // It was looked for by what it is called, which finds nothing any more.
        this.screen.search = '';
      }
      return `${said} To bring it back, start GoodVibes in ${oneLine(project.path)}`;
    });
  }
}

export function openProjectScreen(tui: TuiSessionState, actions: Actions): void {
  new ProjectScreen(tui, actions).show();
}
