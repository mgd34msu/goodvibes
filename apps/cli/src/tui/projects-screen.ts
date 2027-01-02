/** The projects on the list, as pages of the terminal app: begin a chat in one, add a folder, and take one off the list. */
import { ABOUT_UNLISTING, addProject, isRefused, listedChats, unlistProject } from '@goodvibes/client-runtime';
import { listedProjects, type ProjectRecord, type SessionRecord } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { foundRows } from './page-components.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'projects' }
  | { readonly at: 'project'; readonly project: ProjectRecord }
  /** The folder that was typed isn't there. */
  | { readonly at: 'missing'; readonly path: string; readonly why: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal' | 'setSessionId'>;

const chatsText = (count: number): string => (count === 0 ? 'no chats yet' : count === 1 ? '1 chat' : `${count.toLocaleString()} chats`);

class ProjectsScreen extends PagesScreen<Page> {
  readonly name = 'Projects';

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'projects' });
  }

  begin(): void {
    this.show();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  private get listed(): readonly ProjectRecord[] {
    return listedProjects(this.client.getState().projects);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'projects': return this.listView();
      case 'project': return this.projectView(page.project);
      case 'missing': return {
        title: 'Create the Folder?',
        lines: [{ text: page.why }],
        rows: [
          { id: 'keep', label: 'Leave it', run: () => this.back() },
          { id: 'make', label: 'Create it and add the project', decides: true, run: () => this.add(page.path, true) },
        ],
      };
    }
  }

  private listView(): View {
    const { search } = this.screen;
    const counts = new Map<string, number>();
    for (const { projectId } of listedChats(this.client.getState())) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
    const here = getActiveSession(this.tui).projectId;
    const rows = this.listed.map((project): Row => ({
      id: project.id,
      label: sanitizeDisplayText(project.name),
      detail: sanitizeDisplayText(project.path),
      right: `${project.id === here ? 'open now · ' : ''}${chatsText(counts.get(project.id) ?? 0)}`,
      run: () => this.open({ at: 'project', project }),
    }));
    return {
      title: '',
      lines: rows.length === 0 ? [{ text: 'There is no project on the list. A project is a folder you work in.' }] : [],
      search,
      rows: [
        ...(search ? [] : [{ id: 'add', label: 'Add a project…', run: () => this.askFolder() }]),
        ...foundRows(rows, search),
      ],
    };
  }

  private askFolder(): void {
    this.edit({
      label: 'Folder of the project',
      before: '',
      enter: 'add it',
      save: (_, text) => {
        const path = text.trim();
        if (!path) return;
        this.screen.editor = undefined;
        this.add(path);
      },
    });
  }

  private add(path: string, isMade = false): void {
    const back = this.backFromHere(isMade ? 1 : 0);
    this.work('Adding it', async () => {
      try {
        const { name } = await addProject(this.call, path, isMade);
        back();
        return `"${sanitizeDisplayText(name)}" is on the list.`;
      } catch (err) {
        if (isMade || this.isOver() || !isRefused(err, 'NO_FOLDER')) throw err;
        this.open({ at: 'missing', path, why: err instanceof Error ? err.message : String(err) });
        return { said: 'It is not added yet.', isPartly: true };
      }
    });
  }

  private projectView(project: ProjectRecord): View {
    const title = sanitizeDisplayText(project.name);
    if (!this.listed.some(({ id }) => id === project.id)) return { title, lines: [{ text: 'This project is off the list.' }], rows: [] };
    return {
      title,
      lines: [{ text: sanitizeDisplayText(project.path) }, { text: ABOUT_UNLISTING }],
      rows: [
        { id: 'chat', label: 'Begin a chat in it', decides: true, run: () => this.beginChat(project) },
        { id: 'unlist', label: 'Take it off the list', decides: true, run: () => this.unlist(project) },
      ],
    };
  }

  private beginChat(project: ProjectRecord): void {
    this.work('Beginning a chat', async () => {
      const { id } = await this.call('session.create', { projectId: project.id }) as SessionRecord;
      if (this.isOver()) return `A new chat in "${sanitizeDisplayText(project.name)}" is in the list.`;
      this.leave();
      this.actions.setSessionId(id);
      return `You are in a new chat in "${sanitizeDisplayText(project.name)}". Your first message gives it its name.`;
    });
  }

  private unlist(project: ProjectRecord): void {
    const back = this.backFromHere();
    this.work('Taking it off', async () => {
      const said = await unlistProject(this.call, project);
      back();
      return sanitizeDisplayText(said);
    });
  }
}

export function openProjectsScreen(tui: TuiSessionState, actions: Actions): void {
  new ProjectsScreen(tui, actions).begin();
}
