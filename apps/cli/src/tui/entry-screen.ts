/** The form for a new entry of a list in the terminal app, and the one a template is filled in with before it goes into the message. */
import { firstChars } from '@goodvibes/contracts';
import { showContracts } from './contract-change.ts';
import { reloadList, shownItems, type InspectorModal } from './modal-keys/inspector-items.ts';
import { callAutoEnableRpc, isModalInFlight, setModalInFlight } from './modal-keys/loaders.ts';
import { NEW_ENTRIES, type EntryPart, type FilledIn, type NewEntry } from './modal-keys/new-entries.ts';
import type { FillableTemplate } from './modals.ts';
import { doneNotice, failedNotice, failure } from './modals/notice.ts';
import { PagesScreen, type Row, type View } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

interface EntryForm {
  readonly title: string;
  readonly about?: string | undefined;
  readonly parts: readonly EntryPart[];
  readonly make: string;
  readonly making: string;
  /** Does it, and leaves the form. */
  run(screen: EntryScreen, filled: FilledIn): Promise<void>;
}

/** As much of a text as a row can show. */
const ROW_CHARS = 200;

export class EntryScreen extends PagesScreen<{ readonly at: 'form' }> {
  readonly name: string;
  private filled: FilledIn = {};
  private isMaking = false;

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    /** Where Esc leads back to. */
    readonly list: InspectorModal,
    private readonly form: EntryForm,
  ) {
    super(tui, renderNow, { at: 'form' });
    this.name = list.title;
  }

  /** The form or the list it was opened from is still open. */
  readonly isShown = (): boolean => !this.isOver() || (!this.tui.closed && this.tui.hostGen === this.hostGen && this.tui.activeWorkspaceModal === this.list);

  leave(notice?: string): void {
    if (this.isOver()) return;
    this.list.statusNotice = notice;
    this.tui.activeWorkspaceModal = this.list;
    this.renderNow();
  }

  protected override isFilledIn(): boolean {
    return Object.keys(this.filled).length > 0;
  }

  private fill(id: string, text: string): void {
    const { [id]: _, ...others } = this.filled;
    this.filled = text.trim() ? { ...others, [id]: text.trim() } : others;
    this.screen.editor = undefined;
    this.renderNow();
  }

  private make(): void {
    const { form, filled } = this;
    const missing = form.parts.find(({ id, whenEmpty }) => whenEmpty === undefined && !filled[id]);
    if (missing) {
      this.say(failedNotice(`"${missing.label}" is still empty.`));
      return;
    }
    if (this.isMaking) return;
    this.isMaking = true;
    this.say(form.making);
    this.attempt(async () => {
      try {
        await form.run(this, filled);
      } finally {
        this.isMaking = false;
      }
    });
  }

  protected view(): View<unknown> {
    const { title, about, parts, make } = this.form;
    return {
      title,
      lines: about === undefined ? [] : [{ text: about }],
      rows: [
        ...parts.map(({ id, label, help, isLong, whenEmpty = 'missing', problemOf }): Row<unknown> => {
          const before = this.filled[id] ?? '';
          const editor = { label, help, before, problemOf, save: (_: unknown, text: string) => this.fill(id, text) };
          return {
            id,
            label,
            detail: firstChars(before, ROW_CHARS).replace(/\s+/g, ' ') || whenEmpty,
            run: () => (isLong ? this.write(editor) : this.edit(editor)),
          };
        }),
        { id: 'make', label: make, run: () => this.make() },
      ],
    };
  }
}

/** Reads the list again after `id` was added, and selects it there. */
async function showNewEntry(tui: TuiSessionState, renderNow: () => void, list: InspectorModal, isShown: () => boolean, id: string): Promise<void> {
  list.query = '';
  if (list.resourceKind === 'work') await showContracts(tui, { renderNow }, list);
  else if (!await reloadList(tui, list, isShown)) return;
  if (!isShown()) return;
  const at = shownItems(list).findIndex((item) => item.id === id);
  if (at >= 0) list.selectedIndex = at;
  renderNow();
}

/** Makes what needs no form, from the row in the list. */
function makeAtOnce(tui: TuiSessionState, renderNow: () => void, list: InspectorModal, entry: NewEntry): void {
  if (isModalInFlight(list, 'new')) return;
  const { hostGen } = tui;
  const isShown = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === list;
  const say = (notice: string): void => {
    if (!isShown()) return;
    list.statusNotice = notice;
    renderNow();
  };
  const spendAgain = tui.onePress.spend();
  setModalInFlight(list, 'new', true);
  say(entry.making);
  void entry.run(tui, {})
    .then(async ({ id, said }) => {
      say(doneNotice(said));
      await showNewEntry(tui, renderNow, list, isShown, id);
    })
    .catch((err: unknown) => say(failure(err)))
    .finally(() => {
      spendAgain();
      setModalInFlight(list, 'new', false);
    });
}

/** What Enter does on the last row of a list. */
export function openNewEntry(tui: TuiSessionState, { renderNow }: Pick<TuiSessionActions, 'renderNow'>, list: InspectorModal): void {
  const entry = NEW_ENTRIES[list.resourceKind];
  if (!entry) return;
  if (tui.deps.sshActive) {
    list.statusNotice = failedNotice(entry.overSsh ?? 'This can’t be made while GoodVibes works over --ssh.');
    renderNow();
    return;
  }
  if (entry.parts.length === 0) {
    makeAtOnce(tui, renderNow, list, entry);
    return;
  }
  new EntryScreen(tui, renderNow, list, {
    ...entry,
    async run(screen, filled) {
      const { id, said } = await entry.run(tui, filled);
      screen.leave(doneNotice(said));
      await showNewEntry(tui, renderNow, list, screen.isShown, id);
    },
  }).show();
}

/** Puts a template into the message, after what is to be filled in was asked. */
export function fillInTemplate(
  tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow' | 'closeModal' | 'setTransientStatus'>, list: InspectorModal, template: FillableTemplate,
): void {
  const { id, name, variables, projectId } = template;
  const { client, hostGen } = tui;
  const openProjectId = client.getState().sessions.find((session) => session.id === tui.activeSessionId)?.projectId;
  const putInMessage = async (filled: FilledIn, isShown: () => boolean): Promise<void> => {
    // What was left empty is empty in the message too, and not the name in its braces.
    const values = Object.fromEntries(variables.map((variable) => [variable, filled[variable] ?? '']));
    const { rendered } = await callAutoEnableRpc<{ rendered: string }>(tui, 'mod-templates', 'templates.render', { nameOrId: id, values, projectId: projectId ?? openProjectId });
    if (!isShown()) return;
    tui.composer.insert(rendered);
    actions.closeModal(null);
    actions.setTransientStatus(`"${name}" is in your message. Enter sends it.`);
  };
  if (variables.length > 0) {
    new EntryScreen(tui, actions.renderNow, list, {
      title: name,
      about: 'What is filled in here goes into your message with the rest of it.',
      parts: variables.map((variable) => ({ id: variable, label: variable, isLong: true, whenEmpty: 'empty' })),
      make: 'Put it into the message',
      making: 'Filling it in…',
      run: (screen, filled) => putInMessage(filled, () => !screen.isOver()),
    }).show();
    return;
  }
  if (isModalInFlight(list, 'use')) return;
  const isShown = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === list;
  setModalInFlight(list, 'use', true);
  void putInMessage({}, isShown)
    .catch((err: unknown) => {
      if (!isShown()) return;
      list.statusNotice = failure(err);
      actions.renderNow();
    })
    .finally(() => setModalInFlight(list, 'use', false));
}
