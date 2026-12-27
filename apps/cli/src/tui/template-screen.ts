/** A message to use again as pages of the terminal app, opened from their list: putting it into the message once it is filled in, changing it, and the form for a new one. */
import { saveTemplate, type SavedTemplate, type TemplateToSave } from '@goodvibes/client-runtime';
import { reloadList, type InspectorModal } from './modal-keys/inspector-items.ts';
import { callAutoEnableRpc, withModule } from './modal-keys/loaders.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type TemplatePage =
  | { readonly at: 'use' | 'text' }
  /** Another text would be replaced. */
  | { readonly at: 'replace'; readonly why: string; readonly question: string; readonly agreed: TemplateToSave };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal' | 'setTransientStatus'>;

/** What is typed for a template, which is kept as it was when that began. A new one has none. */
interface Draft {
  readonly template: SavedTemplate | undefined;
  readonly name: string;
  readonly body: string;
}

const draftOf = (template: SavedTemplate | undefined): Draft => ({ template, name: template?.name ?? '', body: template?.body ?? '' });

export class TemplateScreen extends PagesScreen<TemplatePage> {
  readonly name = 'Templates';
  /** What was filled in, by the name that stands in double braces. An empty one is left out. */
  private filled: Readonly<Record<string, string>> = {};
  private draft: Draft | undefined;
  private isSaving = false;

  constructor(
    tui: TuiSessionState,
    private readonly actions: Actions,
    /** Where Esc leads back to. It holds the templates as they were last read. */
    readonly list: InspectorModal,
    /** Missing for a new one. */
    private readonly id: string | undefined,
  ) {
    super(tui, actions.renderNow, { at: id === undefined ? 'text' : 'use' });
  }

  private get template(): SavedTemplate | undefined {
    return this.list.items.find(({ id }) => id === this.id)?.template;
  }

  /** The list or a page of one of its templates is still open. */
  private readonly isShown = (): boolean => !this.isOver() || (!this.tui.closed && this.tui.hostGen === this.hostGen && this.tui.activeWorkspaceModal === this.list);

  protected leave(notice?: string): void {
    if (this.isOver()) return;
    this.list.statusNotice = notice;
    this.tui.activeWorkspaceModal = this.list;
    this.renderNow();
  }

  protected override isFilledIn({ at }: TemplatePage): boolean {
    if (at === 'use') return Object.keys(this.filled).length > 0;
    const { draft } = this;
    if (at !== 'text' || !draft) return false;
    const before = draftOf(draft.template);
    return draft.name !== before.name || draft.body !== before.body;
  }

  private putIntoMessage({ id, name, variables, projectId }: SavedTemplate): void {
    const openProjectId = this.client.getState().sessions.find((session) => session.id === this.tui.activeSessionId)?.projectId;
    // What was left empty is empty in the message too, and not the name in its braces.
    const values = Object.fromEntries(variables.map((variable) => [variable, this.filled[variable] ?? '']));
    this.attemptHere(async () => {
      const { rendered } = await callAutoEnableRpc<{ rendered: string }>(this.tui, 'mod-templates', 'templates.render', { nameOrId: id, values, projectId: projectId ?? openProjectId });
      if (this.isOver()) return;
      this.tui.composer.insert(rendered);
      this.actions.closeModal(null);
      this.actions.setTransientStatus(`"${name}" is in your message. Enter sends it.`);
    });
  }

  private save(template: TemplateToSave): void {
    if (this.isSaving) return;
    this.isSaving = true;
    this.say('Saving…');
    this.attempt(async () => {
      try {
        const answer = await withModule(this.tui, 'mod-templates', () => saveTemplate(this.call, template));
        if ('saved' in answer) await this.showSaved(answer.saved);
        else if (this.isOver()) throw new Error(`"${template.name}" was not saved. ${answer.why}`);
        else {
          if (this.page.at === 'replace') this.back();
          this.open({ at: 'replace', ...answer });
        }
      } finally {
        this.isSaving = false;
      }
    });
  }

  private async showSaved({ id, name }: SavedTemplate): Promise<void> {
    const said = `Saved "${name}"`;
    if (this.isOver()) {
      this.sayEnd(said, said);
      return;
    }
    this.leave(doneNotice(said));
    this.list.query = '';
    this.list.justMade = id;
    if (await reloadList(this.tui, this.list, this.isShown)) this.renderNow();
  }

  protected view(page: TemplatePage): View {
    const { template } = this;
    if (page.at === 'replace') return {
      title: `Save "${page.agreed.name}"`,
      lines: [{ text: `${page.why} ${page.question}` }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        { id: 'replace', label: 'Replace it', isDanger: true, decides: true, run: () => this.save(page.agreed) },
      ],
    };
    if (page.at === 'text' && (this.id === undefined || template || this.draft)) return this.textView(this.draft ?? draftOf(template));
    return template ? this.useView(template) : { title: 'Template', lines: [{ text: 'This template was deleted.', isWarning: true }], rows: [] };
  }

  private useView(template: SavedTemplate): View {
    const { name, variables } = template;
    return {
      title: name,
      lines: [{ text: variables.length > 0 ? 'What is filled in here goes into your message with the rest of it.' : 'There is nothing to fill in.' }],
      rows: [
        ...variables.map((variable): Row => this.field(
          { id: `fill ${variable}`, label: variable, value: this.filled[variable] ?? '', whenEmpty: 'empty', isLong: true },
          (text) => {
            const { [variable]: _, ...others } = this.filled;
            this.filled = text.trim() ? { ...others, [variable]: text.trim() } : others;
          },
        )),
        { id: 'use', label: 'Put it into the message', run: () => this.putIntoMessage(template) },
        {
          id: 'change',
          label: 'Change it…',
          run: () => {
            this.draft = undefined;
            this.open({ at: 'text' });
          },
        },
      ],
    };
  }

  private textView(draft: Draft): View {
    const { template, name, body } = draft;
    const isNew = this.id === undefined;
    return {
      title: isNew ? 'New template' : `Change "${template?.name ?? name}"`,
      lines: [
        ...(isNew || this.template ? [] : [{ text: `"${template?.name ?? name}" was deleted while you were changing it. If you save your changes, it is in the list again.`, isWarning: true }]),
        { text: `${isNew ? 'A message to use again. ' : ''}You are asked for whatever stands in double braces, such as {{name}}.` },
      ],
      rows: [
        this.field({ id: 'name', label: 'Name', value: name }, (text) => { this.draft = { ...draft, name: text }; }),
        this.field({ id: 'body', label: 'Message', value: body, isLong: true }, (text) => { this.draft = { ...draft, body: text }; }),
        {
          id: 'save',
          label: 'Save it',
          decides: true,
          run: () => {
            const missing = !name.trim() ? 'Name' : !body.trim() ? 'Message' : undefined;
            if (missing) this.say(failedNotice(`"${missing}" is still empty.`));
            else this.save({ id: this.id, projectId: template?.projectId, updatedAt: template?.updatedAt, name, body });
          },
        },
      ],
    };
  }
}

export function openTemplate(tui: TuiSessionState, actions: Actions, list: InspectorModal, id: string): void {
  new TemplateScreen(tui, actions, list, id).show();
}

export function addTemplate(tui: TuiSessionState, actions: Actions, list: InspectorModal): void {
  if (tui.deps.sshActive) {
    list.statusNotice = failedNotice('This can’t be made while GoodVibes works over --ssh.');
    actions.renderNow();
    return;
  }
  new TemplateScreen(tui, actions, list, undefined).show();
}
