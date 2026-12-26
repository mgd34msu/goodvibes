/** A messaging channel as pages of the terminal app, opened from the list of channels: its project, the accounts that can write there, and a message to send. */
import { changeChannel, channelListener, missingSecretsText, sendToChannel, typedAccountIds, type MessagingChannel } from '@goodvibes/client-runtime';
import { showItems, type InspectorModal } from './modal-keys/inspector-items.ts';
import {
  channelAccountLines,
  channelProjectText,
  inspectorRefreshTicketMap,
  loadResourceInspector,
  needsAccount,
  waitingCode,
  type ModalKeyEvent,
  type ModalNav,
} from './modal-keys/loaders.ts';
import { doneNotice } from './modals/notice.ts';
import {
  escapeOnPage,
  pagesOnScreen,
  PagesVisit,
  pressOnPage,
  rowOfHit,
  typeOnPage,
  type Pages,
  type PagesOnScreen,
  type Row as PagesRow,
  type View as PagesView,
} from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type ChannelPage = { readonly at: 'channel' | 'project' };

type Actions = Pick<TuiSessionActions, 'renderNow'>;

export interface ChannelScreen extends Pages<ChannelPage, ChannelVisit> {
  readonly kind: 'channel';
  /** Where Esc leads back to. It holds the channel as it was last read. */
  readonly list: InspectorModal;
  readonly channelId: string;
}

type Row = PagesRow<ChannelVisit>;
type View = PagesView<ChannelVisit>;

const channelOf = (list: InspectorModal, channelId: string): MessagingChannel | undefined => list.items.find(({ id }) => id === channelId)?.channel;

/** Whether the list of channels or one of them is open. */
function whileShown(tui: TuiSessionState, list: InspectorModal): () => boolean {
  const { hostGen } = tui;
  return () => {
    const shown = tui.activeWorkspaceModal;
    return !tui.closed && tui.hostGen === hostGen && (shown === list || (shown?.kind === 'channel' && shown.list === list));
  };
}

/** Reads the channels again. When they are being read once more by then, that counts and this answers `false`. */
async function reload(tui: TuiSessionState, list: InspectorModal): Promise<boolean> {
  const isShown = whileShown(tui, list);
  const ticket = (inspectorRefreshTicketMap.get(list) ?? 0) + 1;
  inspectorRefreshTicketMap.set(list, ticket);
  const fresh = await loadResourceInspector(tui, 'channels');
  if (!isShown() || inspectorRefreshTicketMap.get(list) !== ticket) return false;
  showItems(list, fresh);
  return true;
}

/** Something about the channels changed, or may have while there was no connection: what is shown of them is read again. */
export function refreshChannels(tui: TuiSessionState, actions: Actions): void {
  const open = tui.activeWorkspaceModal;
  const list = open?.kind === 'channel' ? open.list : open;
  if (list?.kind !== 'inspector' || list.resourceKind !== 'channels') return;
  const waiting = list.items.flatMap(({ channel }) => (channel && waitingCode(channel) ? [channel] : []));
  void reload(tui, list).then((isNew) => {
    if (!isNew) return;
    const added = waiting.find(({ id, allowedSenderIds }) => {
      const now = channelOf(list, id);
      return now && !waitingCode(now) && (now.allowedSenderIds?.length ?? 0) > (allowedSenderIds?.length ?? 0);
    });
    const shown = tui.activeWorkspaceModal;
    if (added && (shown?.kind === 'channel' || shown?.kind === 'inspector')) shown.statusNotice = doneNotice(`Your account was added to ${added.label}`);
    actions.renderNow();
  });
}

class ChannelVisit extends PagesVisit<ChannelPage, ChannelVisit, ChannelScreen> {
  leave(notice?: string): void {
    if (this.isOver()) return;
    const { list } = this.screen;
    list.statusNotice = notice;
    this.tui.activeWorkspaceModal = list;
    this.renderNow();
  }

  /** What is typed stays open until the service has taken it. */
  private save(work: () => Promise<unknown>, saving: string, said: string): void {
    this.say(saving);
    this.attempt(async () => {
      await work();
      this.screen.editor = undefined;
      await reload(this.tui, this.screen.list);
    }, said);
  }

  change(change: Parameters<typeof changeChannel>[2], said: string): void {
    this.save(() => changeChannel(this.call, this.screen.channelId, change), 'Saving…', said);
  }

  createCode(channel: MessagingChannel): void {
    const said = waitingCode(channel) ? 'Made a new code. The one before no longer works.' : 'Made a code';
    this.save(() => this.call('channels.createAccountCode', { channelId: channel.id }), 'Making a code…', said);
  }

  setListening({ id, label }: MessagingChannel, method: string, isOn: boolean): void {
    this.save(() => this.call(method, { channelId: id }), isOn ? 'Starting…' : 'Stopping…', isOn ? `GoodVibes listens to ${label}` : `GoodVibes no longer listens to ${label}`);
  }

  send({ id, label }: MessagingChannel, text: string): void {
    this.save(() => sendToChannel(this.call, id, text), 'Sending…', `Sent to ${label}`);
  }
}

function accountsRow(channel: MessagingChannel): Row {
  const { kind, label, accountRequired, allowedSenderIds = [] } = channel;
  const name = !accountRequired ? 'Allowed sender IDs' : kind === 'whatsapp' ? 'Your phone numbers' : 'Your account IDs';
  const before = allowedSenderIds.join(', ');
  return {
    id: 'accounts',
    label: name,
    right: before || 'none',
    run: (visit) => visit.edit({
      label: name,
      help: accountRequired
        ? 'Only these can write to GoodVibes here. Put commas between several.'
        : 'Who can write to GoodVibes in a group. Put commas between several.',
      before,
      save: (_, text) => {
        const ids = typedAccountIds(kind, text);
        if (ids.join(', ') === before) visit.screen.editor = undefined;
        else visit.change({ allowedSenderIds: ids.length > 0 ? ids : null }, `Saved who can write in ${label}`);
      },
    }),
  };
}

function channelView(channel: MessagingChannel, tui: TuiSessionState): View {
  const { projects } = tui.client.getState();
  const { kind, label, target, enabled, projectId, accountRequired, listenerActive } = channel;
  const listener = enabled ? channelListener(channel) : undefined;
  const isListening = listenerActive === true;
  const isWarning = needsAccount(channel);
  const missing = missingSecretsText(channel);
  return {
    title: label,
    lines: [
      ...(missing ? [{ text: `${missing}.`, isWarning: true }] : []),
      ...(channel.missedProblem ? [{ text: channel.missedProblem, isWarning: true }] : []),
      ...channelAccountLines(channel).map((text, idx, all) => ({ text, isWarning: isWarning && idx === all.length - 1 })),
      ...(enabled ? [] : [{ text: 'It is turned off.', isWarning: true }]),
      { text: `${kind} · ${target}` },
    ],
    rows: [
      {
        id: 'project',
        label: 'Project',
        right: channelProjectText(channel, projects),
        run: (visit) => visit.open({ at: 'project' }, 1 + projects.findIndex(({ id }) => id === projectId)),
      },
      ...(accountRequired || (kind === 'telegram' && channelListener(channel)) ? [accountsRow(channel)] : []),
      ...(enabled && accountRequired
        ? [{
            id: 'code',
            label: waitingCode(channel) ? 'Make a new code' : isWarning ? 'Make a code that adds your account' : 'Make a code that adds another account of yours',
            run: (visit: ChannelVisit) => visit.createCode(channel),
          }]
        : []),
      ...(listener
        ? [{
            id: 'listen',
            label: isListening ? 'Stop listening' : 'Start listening',
            right: isListening ? 'listening' : 'not listening',
            run: (visit: ChannelVisit) => visit.setListening(channel, isListening ? listener.stop : listener.start, !isListening),
          }]
        : []),
      ...(enabled
        ? [{
            id: 'send',
            label: 'Send a message…',
            run: (visit: ChannelVisit) => visit.edit({
              label: `Message to ${label}`,
              enter: 'send',
              before: '',
              save: (_, text) => {
                if (text.trim()) visit.send(channel, text.trim());
              },
            }),
          }]
        : []),
      {
        id: 'enabled',
        label: enabled ? 'Turn it off' : 'Turn it on',
        run: (visit) => visit.change({ enabled: !enabled }, `${label} is ${enabled ? 'off' : 'on'}`),
      },
    ],
  };
}

function projectView({ label, projectId }: MessagingChannel, { search }: ChannelScreen, tui: TuiSessionState): View {
  const { projects } = tui.client.getState();
  const query = search.trim().toLowerCase();
  const choose = (id: string | null, name: string): Row['run'] => (visit) => {
    visit.back();
    visit.change({ projectId: id }, `${label} works in ${name}`);
  };
  const rows: Row[] = [
    { id: 'auto', label: 'Auto', detail: 'the project you used last', ...(projectId ? {} : { right: '✓' }), run: choose(null, 'the project you used last') },
    ...projects.map((project): Row => ({
      id: project.id,
      label: project.name,
      detail: project.path,
      ...(project.id === projectId ? { right: '✓' } : {}),
      run: choose(project.id, project.name),
    })),
  ];
  return {
    title: `${label}: project`,
    lines: projectId && !projects.some(({ id }) => id === projectId) ? [{ text: 'The project it had is no longer in GoodVibes.', isWarning: true }] : [],
    search,
    rows: rows.filter((row) => !query || row.label.toLowerCase().includes(query) || row.detail?.toLowerCase().includes(query)),
  };
}

function shownView(screen: ChannelScreen, tui: TuiSessionState): View {
  const channel = channelOf(screen.list, screen.channelId);
  if (!channel) return { title: screen.channelId, lines: [{ text: 'This channel was removed.', isWarning: true }], rows: [] };
  return screen.path.at(-1)?.page.at === 'project' ? projectView(channel, screen, tui) : channelView(channel, tui);
}

/** What is drawn; everything that can change on the screen is in it. */
export function channelOnScreen(screen: ChannelScreen, tui: TuiSessionState): PagesOnScreen {
  return pagesOnScreen(screen, shownView(screen, tui));
}

export function openChannel(tui: TuiSessionState, actions: Actions, list: InspectorModal, channelId: string): void {
  tui.activeWorkspaceModal = {
    kind: 'channel',
    list,
    channelId,
    path: [{ page: { at: 'channel' }, selectedIndex: 0 }],
    selectedIndex: 0,
    search: '',
  };
  actions.renderNow();
}

/** Esc: out of what is typed in, then a page back. */
export function leaveChannel(tui: TuiSessionState, actions: Actions, screen: ChannelScreen): void {
  if (escapeOnPage(screen)) actions.renderNow();
  else new ChannelVisit(tui, actions.renderNow, screen).back();
}

export function handleChannelKey(tui: TuiSessionState, actions: Actions, screen: ChannelScreen, ev: ModalKeyEvent, nav: ModalNav): void {
  if (pressOnPage(screen, shownView(screen, tui), new ChannelVisit(tui, actions.renderNow, screen), ev, nav)) actions.renderNow();
}

export function typeInChannel(actions: Actions, screen: ChannelScreen, text: string): void {
  if (typeOnPage(screen, text, screen.path.at(-1)?.page.at === 'project')) actions.renderNow();
}

export function clickChannel(tui: TuiSessionState, actions: Actions, screen: ChannelScreen, hitId: string): void {
  const at = rowOfHit(hitId);
  if (screen.editor || at === undefined) return;
  screen.selectedIndex = at;
  handleChannelKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
