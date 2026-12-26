/**
 * A connection to a proxy or model server as pages of the terminal app, opened from the providers.
 * What is typed counts once Enter has saved it.
 */
import { loadConnections, removeConnection, saveConnection, testConnection } from '@goodvibes/client-runtime';
import {
  CONNECTION_FORMAT_NAMES,
  CONNECTION_FORMATS,
  connectionKeyLine,
  connectionNameOf,
  connectionNameProblem,
  connectionStateLine,
  keyLeftLine,
  typedModels,
  type Connection,
  type ConnectionInput,
} from '@goodvibes/contracts';
import { reconcileProviderSelection, type ModalKeyEvent, type ModalNav } from './modal-keys/loaders.ts';
import { filterProviderModalEntries } from './modals.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import {
  escapeOnPage,
  pagesOnScreen,
  PagesVisit,
  pressOnPage,
  rowOfHit,
  stillDoing,
  typeOnPage,
  type Pages,
  type PagesOnScreen,
  type Row as PagesRow,
  type View as PagesView,
} from './pages.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

type ConnectionPage = { readonly at: 'new' | 'connection' | 'format' | 'remove' };

type ProvidersScreen = Extract<ActiveWorkspaceModal, { kind: 'providers' }>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'openWorkspaceModal' | 'loadProvidersForModal'>;

export interface ConnectionScreen extends Pages<ConnectionPage, ConnectionVisit> {
  readonly kind: 'connection';
  /** Where Esc leads back to. */
  readonly from: ProvidersScreen;
  /** Missing for a new one. */
  connection?: Connection | undefined;
  /** The address of a new one, once it is typed. */
  address?: string | undefined;
  isSaving?: boolean | undefined;
  /** Stops the test that runs. */
  testing?: AbortController | undefined;
}

type Row = PagesRow<ConnectionVisit>;
type View = PagesView<ConnectionVisit>;

const REMOVED = 'This connection was removed.';

class ConnectionVisit extends PagesVisit<ConnectionPage, ConnectionVisit, ConnectionScreen> {
  readonly name = 'Connections';

  constructor(tui: TuiSessionState, private readonly actions: Actions, screen: ConnectionScreen) {
    super(tui, actions.renderNow, screen);
  }

  leave(notice?: string): void {
    if (this.isOver()) return;
    this.endTest();
    const { from } = this.screen;
    from.statusNotice = notice;
    this.tui.activeWorkspaceModal = from;
    this.renderNow();
  }

  /** Shows the connection as the service has it now. */
  showNow(providers: ProvidersScreen['providers']): void {
    const { screen } = this;
    const { connection } = screen;
    // Without the row that adds one the connections could not be read.
    if (this.isOver() || !connection || !providers.some((entry) => entry.connection === 'new')) return;
    const now = providers.find(({ id }) => id === connection.id)?.connection;
    if (typeof now !== 'object') {
      this.leave(failedNotice(REMOVED));
      return;
    }
    // It was changed, here or elsewhere: what a test says of it as it was no longer counts.
    if (now.check === 'running') this.endTest();
    screen.connection = now;
  }

  /** False when none runs. */
  private endTest(): boolean {
    const { testing } = this.screen;
    this.screen.testing = undefined;
    testing?.abort();
    return testing !== undefined;
  }

  askAddress(typed = ''): void {
    this.edit({
      label: 'Address',
      help: 'Where the proxy or model server is. Example: http://localhost:4000',
      before: '',
      save: (visit, text) => {
        if (!text.trim()) return;
        visit.screen.address = text.trim();
        visit.askKey(text.trim());
      },
    }, typed);
  }

  askKey(address: string): void {
    this.edit({
      label: `Key for ${connectionNameOf(address)}`,
      help: 'Leave it empty if none is needed.',
      isHidden: true,
      before: '',
      save: (visit, text) => visit.save({ name: connectionNameOf(address), address, ...(text.trim() ? { key: text.trim() } : {}) }),
    });
  }

  /** The line that is typed in stays open until the service has taken it. */
  save(input: ConnectionInput): void {
    const { screen } = this;
    if (screen.isSaving) {
      this.say(stillDoing());
      return;
    }
    screen.isSaving = true;
    const before = screen.connection;
    this.attempt(async () => {
      try {
        const connection = await saveConnection(this.call, input);
        this.endTest();
        screen.connection = connection;
        screen.editor = undefined;
        if (screen.path.at(-1)?.page.at === 'new') {
          screen.path.splice(0, screen.path.length, { page: { at: 'connection' }, selectedIndex: 0 });
          screen.selectedIndex = 0;
        }
        const left = input.key === undefined ? keyLeftLine(before, connection) : undefined;
        this.say(left ? failedNotice(`Saved. ${left}`) : doneNotice('Saved.'));
      } finally {
        screen.isSaving = false;
      }
    });
  }

  /** What was changed elsewhere since the page was opened stays. */
  change(change: Partial<ConnectionInput>): void {
    this.attempt(async () => {
      const now = await this.readNow();
      if (!now || this.isOver()) return;
      const { id, name, address, format, models } = now;
      this.save({ id, name, address, models, ...(change.address === undefined ? { format } : {}), ...change });
    });
  }

  private async readNow(): Promise<Connection | undefined> {
    const { connections } = await loadConnections(this.call);
    const now = connections.find(({ id }) => id === this.screen.connection?.id);
    if (!now) throw new Error(REMOVED);
    return now;
  }

  test({ id }: Connection): void {
    const { screen } = this;
    const turn = new AbortController();
    screen.testing = turn;
    this.say('Testing…');
    this.attempt(async () => {
      try {
        const { works, message } = await testConnection(this.call, id, turn.signal);
        if (screen.testing !== turn) return;
        screen.testing = undefined;
        this.say(works ? doneNotice(message) : failedNotice(message));
      } catch (error) {
        if (screen.testing !== turn) return;
        screen.testing = undefined;
        throw error;
      }
    });
  }

  stopTest(): void {
    if (this.endTest()) this.say('Stopped.');
  }

  remove({ id, name }: Connection): void {
    this.attempt(async () => {
      this.endTest();
      await removeConnection(this.call, id);
      this.leave(doneNotice(`${name} is removed.`));
    });
  }

  chooseModel({ id }: Connection): void {
    this.attempt(() => this.actions.openWorkspaceModal('model', { initialQuery: id }));
  }
}

function connectionView(connection: Connection, isTesting: boolean): View {
  const { name, address, format, key, models, modelCount = 0, problem, check } = connection;
  const isUsable = problem === undefined;
  const state = connectionStateLine(connection);
  return {
    title: name,
    lines: [
      ...(isUsable ? [] : [{ text: `Not used: ${problem}`, isWarning: true }]),
      ...(state ? [{ text: state.text, isWarning: state.isProblem }] : []),
    ],
    rows: [
      ...(isUsable
        ? [
            isTesting
              ? { id: 'stop', label: 'Stop the test', decides: true, run: (visit: ConnectionVisit) => visit.stopTest() }
              : {
                  id: 'test',
                  label: 'Test it',
                  isMuted: check === 'running',
                  decides: true,
                  run: (visit: ConnectionVisit) => {
                    if (check !== 'running') visit.test(connection);
                  },
                },
            {
              id: 'model',
              label: 'Choose one of its models…',
              right: String(modelCount),
              isMuted: modelCount === 0,
              run: (visit: ConnectionVisit) => {
                if (modelCount > 0) visit.chooseModel(connection);
                else visit.say('No models of it are known.');
              },
            },
          ]
        : []),
      {
        id: 'name',
        label: 'Name',
        right: name,
        run: (visit) => visit.edit({
          label: 'Name',
          before: name,
          problemOf: connectionNameProblem,
          save: (_, text) => visit.change({ name: text.trim() }),
        }),
      },
      {
        id: 'address',
        label: 'Address',
        right: address,
        run: (visit) => visit.edit({
          label: 'Address',
          before: address,
          problemOf: (text) => (text.trim() ? undefined : 'Type an address.'),
          save: (_, text) => visit.change({ address: text.trim() }),
        }),
      },
      {
        id: 'key',
        label: 'Key',
        right: connectionKeyLine(connection),
        run: (visit) => visit.edit({
          label: 'Key',
          help: key === 'none' ? 'Stored encrypted.' : 'Stored encrypted. It is used instead of the one there is.',
          isHidden: true,
          before: '',
          save: (_, text) => {
            if (text.trim()) visit.change({ key: text.trim() });
            else visit.screen.editor = undefined;
          },
        }),
      },
      ...(key === 'none' ? [] : [{ id: 'no-key', label: 'Use it without a key', decides: true, run: (visit: ConnectionVisit) => visit.change({ key: null }) }]),
      { id: 'format', label: 'Format', right: CONNECTION_FORMAT_NAMES[format], run: (visit) => visit.open({ at: 'format' }, CONNECTION_FORMATS.indexOf(format)) },
      {
        id: 'models',
        label: 'Models that are not in its list',
        right: models.length > 0 ? String(models.length) : 'none',
        run: (visit) => visit.edit({
          label: 'Models',
          help: 'Their names as the address takes them, with commas between them.',
          before: models.join(', '),
          save: (_, text) => visit.change({ models: typedModels(text) }),
        }),
      },
      { id: 'remove', label: 'Remove it…', isDanger: true, run: (visit) => visit.open({ at: 'remove' }) },
    ],
  };
}

function formatView(connection: Connection): View {
  return {
    title: `${connection.name}: format`,
    lines: [{ text: 'GoodVibes finds it out when you save an address. Choose another one if that went wrong.' }],
    rows: CONNECTION_FORMATS.map((format): Row => ({
      id: format,
      label: CONNECTION_FORMAT_NAMES[format],
      ...(format === connection.format ? { right: '✓' } : {}),
      run: (visit) => {
        visit.back();
        visit.change({ format });
      },
    })),
  };
}

function removeView(connection: Connection): View {
  return {
    title: `Remove ${connection.name}?`,
    lines: [{ text: 'Its key is deleted. Conversations with its models stay. To go on in one, choose another model there.' }],
    rows: [
      { id: 'keep', label: 'Leave it as it is', run: (visit) => visit.back() },
      { id: 'remove', label: 'Remove', isDanger: true, decides: true, run: (visit) => visit.remove(connection) },
    ],
  };
}

const NEW_VIEW: View = {
  title: 'Add a connection',
  lines: [{ text: 'A proxy or model server of your own: on this computer, in your network or on the internet.' }],
  rows: [],
};

function shownView({ path, connection, testing }: ConnectionScreen): View {
  if (!connection) return NEW_VIEW;
  switch (path.at(-1)?.page.at) {
    case 'format':
      return formatView(connection);
    case 'remove':
      return removeView(connection);
    default:
      return connectionView(connection, testing !== undefined);
  }
}

export function connectionOnScreen(screen: ConnectionScreen): PagesOnScreen {
  return pagesOnScreen(screen, shownView(screen));
}

export function openConnection(tui: TuiSessionState, actions: Actions, from: ProvidersScreen, wanted: Connection | 'new'): void {
  const isNew = wanted === 'new';
  const screen: ConnectionScreen = {
    kind: 'connection',
    from,
    connection: isNew ? undefined : wanted,
    path: [{ page: { at: isNew ? 'new' : 'connection' }, selectedIndex: 0 }],
    selectedIndex: 0,
    search: '',
  };
  tui.activeWorkspaceModal = screen;
  const visit = new ConnectionVisit(tui, actions, screen);
  if (!isNew) {
    actions.renderNow();
    return;
  }
  visit.askAddress();
  visit.attempt(async () => {
    const { problem } = await loadConnections(visit.call);
    if (problem) visit.leave(failedNotice(problem));
  });
}

/** Something about the connections changed, here or on another device: the screen that shows them reads them again. */
export async function refreshConnections(tui: TuiSessionState, actions: Actions & Pick<TuiSessionActions, 'refreshOpenModelList'>): Promise<void> {
  const open = tui.activeWorkspaceModal;
  // What is being loaded there with a press goes on.
  if (open?.kind === 'model' || (open?.kind === 'providers' && open.refreshing)) await actions.refreshOpenModelList?.();
  const from = open?.kind === 'connection' ? open.from : open;
  if (from?.kind !== 'providers' || from.refreshing) return;
  const { hostGen } = tui;
  const ticket = ++tui.modelCatalogLoadSeq;
  from.loadTicket = ticket;
  const providers = await actions.loadProvidersForModal();
  if (tui.closed || tui.hostGen !== hostGen || from.loadTicket !== ticket) return;
  const selected = filterProviderModalEntries(from.providers, from.query, from.filter)[from.selectedIndex]?.id;
  from.providers = providers;
  const shown = tui.activeWorkspaceModal;
  reconcileProviderSelection(from, (shown?.kind === 'connection' && shown.connection?.id) || selected);
  if (shown?.kind === 'connection') new ConnectionVisit(tui, actions, shown).showNow(providers);
  actions.renderNow();
}

/** Esc: out of the line that is typed in, then a page back. */
export function leaveConnection(tui: TuiSessionState, actions: Actions, screen: ConnectionScreen): void {
  const visit = new ConnectionVisit(tui, actions, screen);
  if (!escapeOnPage(screen)) {
    visit.back();
  } else if (screen.connection || screen.editor) {
    actions.renderNow();
  } else if (screen.address !== undefined) {
    const { address } = screen;
    screen.address = undefined;
    visit.askAddress(address);
  } else {
    visit.leave();
  }
}

export function handleConnectionKey(tui: TuiSessionState, actions: Actions, screen: ConnectionScreen, ev: ModalKeyEvent, nav: ModalNav): void {
  const visit = new ConnectionVisit(tui, actions, screen);
  if (pressOnPage(screen, () => shownView(screen), visit, ev, nav)) actions.renderNow();
}

export function pasteIntoConnection(actions: Actions, screen: ConnectionScreen, text: string): void {
  if (typeOnPage(screen, text, false)) actions.renderNow();
}

export function clickConnection(tui: TuiSessionState, actions: Actions, screen: ConnectionScreen, hitId: string): void {
  const at = rowOfHit(hitId);
  if (screen.editor || at === undefined) return;
  screen.selectedIndex = at;
  handleConnectionKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
