/**
 * A messaging channel as pages of the terminal app, opened from the list of channels: its project, the accounts that can write there,
 * a message to send, the messages that did not arrive, and what unknown senders wrote.
 */
import {
  changeChannel,
  channelListener,
  decideHeldMessage,
  heldMessages,
  missingSecretsText,
  sendMessageAgain,
  sendToChannel,
  typedAccountIds,
  undeliveredMessages,
  WAITING_MESSAGES,
  type HeldMessage,
  type MessagingChannel,
  type UndeliveredMessage,
} from '@goodvibes/client-runtime';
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
import { dayOrTime, oneLine } from './modals/mail.ts';
import { doneNotice, failedNotice, failure } from './modals/notice.ts';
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
import { clipText } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type ChannelPage =
  | { readonly at: 'channel' | 'project' | 'undelivered' | 'held' }
  /** A message that did not arrive; the question when its channel has another address by now; what an unknown sender wrote. */
  | { readonly at: 'undelivered-message' | 'new-address' | 'held-message'; readonly id: string };

type Actions = Pick<TuiSessionActions, 'renderNow'>;

/** Messages of a channel that wait for the user. */
interface Waiting<Message> {
  /** Missing until they were read once. */
  items?: readonly Message[] | undefined;
  /** Why they could not be read the last time. */
  problem?: string | undefined;
  /** Counts the readings, so that only the newest one is shown. */
  reading: number;
}

export interface ChannelScreen extends Pages<ChannelPage, ChannelVisit> {
  readonly kind: 'channel';
  /** Where Esc leads back to. It holds the channel as it was last read. */
  readonly list: InspectorModal;
  readonly channelId: string;
  readonly undelivered: Waiting<UndeliveredMessage>;
  readonly held: Waiting<HeldMessage>;
  /** One of these messages is being sent or decided. */
  isBusy?: boolean | undefined;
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
  if (open?.kind === 'channel') void new ChannelVisit(tui, actions.renderNow, open).readWaiting();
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

  async readWaiting(): Promise<void> {
    const { undelivered, held, list, channelId } = this.screen;
    await Promise.all([
      this.read('undelivered', undelivered, () => undeliveredMessages(this.call, channelId)),
      ...(channelOf(list, channelId)?.kind === 'telegram' ? [this.read('held', held, () => heldMessages(this.call, channelId))] : []),
    ]);
  }

  /** What was shown stays when they can't be read, and so does the selection when others come. */
  private async read<Message extends { readonly id: string }>(at: ChannelPage['at'], waiting: Waiting<Message>, ask: () => Promise<readonly Message[]>): Promise<void> {
    const reading = ++waiting.reading;
    let items = waiting.items;
    let problem: string | undefined;
    try {
      items = await ask();
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    if (reading !== waiting.reading || this.isOver()) return;
    const { path } = this.screen;
    const page = path.at(-1)?.page.at === at ? this.screen : path.find((each) => each.page.at === at);
    const selected = page && waiting.items?.[page.selectedIndex]?.id;
    const now = items?.findIndex(({ id }) => id === selected) ?? -1;
    if (page && now >= 0) page.selectedIndex = now;
    Object.assign(waiting, { items, problem });
    this.renderNow();
  }

  /** Does something with the message that is open. Its list is shown again when that worked. */
  private settle(doing: string, pages: number, work: () => Promise<string | undefined>): void {
    const { screen } = this;
    this.say(doing);
    if (screen.isBusy) return;
    screen.isBusy = true;
    const page = screen.path.at(-1)?.page;
    void work().then(async (said) => {
      if (said === undefined) return;
      await this.readWaiting();
      if (screen.path.at(-1)?.page === page) this.back(pages);
      this.say(doneNotice(said));
    }, async (err: unknown) => {
      await this.readWaiting();
      this.say(failure(err));
    }).finally(() => { screen.isBusy = false; });
  }

  sendAgain({ id }: UndeliveredMessage, label: string, toNewAddress = false): void {
    this.settle('Sending…', toNewAddress ? 2 : 1, async () => {
      if (await sendMessageAgain(this.call, id, toNewAddress)) return `Sent to ${label}`;
      const page = this.screen.path.at(-1)?.page;
      if (page?.at === 'undelivered-message' && page.id === id) this.open({ at: 'new-address', id });
      else this.say(failedNotice(newAddressText(label)));
      return undefined;
    });
  }

  decide({ id, sender }: HeldMessage, decision: 'approved' | 'denied'): void {
    this.settle(decision === 'approved' ? 'Approving…' : 'Rejecting…', 1, async () => {
      await decideHeldMessage(this.call, id, decision);
      return `${decision === 'approved' ? 'Approved' : 'Rejected'} the message from ${sender}`;
    });
  }
}

const newAddressText = (label: string): string => `${label} has another address since this message was written.`;

function countText({ items, problem }: Waiting<unknown>): string {
  if (!items) return problem === undefined ? '…' : 'could not be loaded';
  return items.length === 0 ? 'none' : items.length < WAITING_MESSAGES ? String(items.length) : `${WAITING_MESSAGES} or more`;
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

function channelView(channel: MessagingChannel, { undelivered, held }: ChannelScreen, tui: TuiSessionState): View {
  const { projects } = tui.client.getState();
  const { kind, label, target, enabled, projectId, accountRequired, listenerActive, quarantineNonOwner } = channel;
  const listener = enabled ? channelListener(channel) : undefined;
  const isListening = listenerActive === true;
  const isWarning = needsAccount(channel);
  const missing = missingSecretsText(channel);
  return {
    title: label,
    lines: [
      ...(missing ? [{ text: `${missing}.`, isWarning: true }] : []),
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
      {
        id: 'undelivered',
        label: 'Messages that did not arrive',
        right: countText(undelivered),
        run: (visit) => visit.open({ at: 'undelivered' }),
      },
      ...(kind === 'telegram' && (quarantineNonOwner || held.items?.length)
        ? [{
            id: 'held',
            label: 'Messages waiting for your approval',
            right: countText(held),
            run: (visit: ChannelVisit) => visit.open({ at: 'held' }),
          }]
        : []),
    ],
  };
}

function waitingView<Message extends { readonly id: string; readonly text: string; readonly createdAt: number }>(
  title: string,
  { items, problem }: Waiting<Message>,
  { whenNone, whenDone, detailOf, page }: {
    readonly whenNone: string;
    readonly whenDone: string;
    readonly detailOf: (message: Message) => string;
    readonly page: 'undelivered-message' | 'held-message';
  },
): View {
  return {
    title,
    lines: problem !== undefined
      ? [{ text: `The messages could not be loaded: ${problem}`, isWarning: true }]
      : !items
        ? [{ text: 'Loading…' }]
        : items.length === 0
          ? [{ text: whenNone }]
          : items.length < WAITING_MESSAGES ? [] : [{ text: `The newest ${WAITING_MESSAGES} are shown. The ones before come when these are ${whenDone}.` }],
    rows: [
      ...(items ?? []).map((message): Row => ({
        id: message.id,
        label: clipText(oneLine(message.text), 36),
        detail: detailOf(message),
        right: dayOrTime(message.createdAt),
        run: (visit) => visit.open({ at: page, id: message.id }),
      })),
      ...(problem !== undefined ? [{ id: 'again', label: 'Try again', run: (visit: ChannelVisit) => void visit.readWaiting() }] : []),
    ],
  };
}

const writtenAt = (at: number): string => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

const doneView = (title: string): View => ({ title, lines: [{ text: 'This message is no longer waiting.' }], rows: [] });

function undeliveredView(message: UndeliveredMessage | undefined, label: string): View {
  if (!message) return doneView(label);
  return {
    title: `${label}: message that did not arrive`,
    lines: [
      { text: message.errorReason, isWarning: true },
      { text: `To ${message.originalTarget} · ${writtenAt(message.createdAt)}` },
    ],
    rows: [{ id: 'again', label: 'Send again', run: (visit) => visit.sendAgain(message, label) }],
    written: message,
  };
}

function newAddressView(message: UndeliveredMessage | undefined, { label, target }: MessagingChannel): View {
  if (!message) return doneView(label);
  return {
    title: `${label}: send to the new address?`,
    lines: [{ text: newAddressText(label) }, { text: `Then: ${message.originalTarget}` }, { text: `Now: ${target}` }],
    rows: [
      { id: 'leave', label: 'Leave it as it is', run: (visit) => visit.back() },
      { id: 'there', label: 'Send there', run: (visit) => visit.sendAgain(message, label, true) },
    ],
  };
}

function heldView(message: HeldMessage | undefined, label: string): View {
  if (!message) return doneView(label);
  return {
    title: `${label}: message from ${message.sender}`,
    lines: [
      { text: writtenAt(message.createdAt) },
      { text: 'If you approve it, the agent gets it as text from outside, and the session it goes to can only read.' },
    ],
    rows: [
      { id: 'approve', label: 'Approve', run: (visit) => visit.decide(message, 'approved') },
      { id: 'reject', label: 'Reject', isDanger: true, run: (visit) => visit.decide(message, 'denied') },
    ],
    written: message,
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
  const { undelivered, held } = screen;
  const page = screen.path.at(-1)?.page;
  switch (page?.at) {
    case 'project':
      return projectView(channel, screen, tui);
    case 'undelivered':
      return waitingView(`${channel.label}: messages that did not arrive`, undelivered, {
        whenNone: 'Every message arrived.',
        whenDone: 'sent',
        detailOf: ({ originalTarget, errorReason }) => `${originalTarget} · ${errorReason}`,
        page: 'undelivered-message',
      });
    case 'held':
      return waitingView(`${channel.label}: messages waiting for your approval`, held, {
        whenNone: 'No message is waiting.',
        whenDone: 'approved or rejected',
        detailOf: ({ sender }) => sender,
        page: 'held-message',
      });
    case 'undelivered-message':
      return undeliveredView(undelivered.items?.find(({ id }) => id === page.id), channel.label);
    case 'new-address':
      return newAddressView(undelivered.items?.find(({ id }) => id === page.id), channel);
    case 'held-message':
      return heldView(held.items?.find(({ id }) => id === page.id), channel.label);
    default:
      return channelView(channel, screen, tui);
  }
}

/** What is drawn; everything that can change on the screen is in it. */
export function channelOnScreen(screen: ChannelScreen, tui: TuiSessionState): PagesOnScreen {
  return pagesOnScreen(screen, shownView(screen, tui));
}

export function openChannel(tui: TuiSessionState, actions: Actions, list: InspectorModal, channelId: string): void {
  const screen: ChannelScreen = {
    kind: 'channel',
    list,
    channelId,
    undelivered: { reading: 0 },
    held: { reading: 0 },
    path: [{ page: { at: 'channel' }, selectedIndex: 0 }],
    selectedIndex: 0,
    search: '',
  };
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  void new ChannelVisit(tui, actions.renderNow, screen).readWaiting();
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
