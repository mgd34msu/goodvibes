/**
 * A messaging channel as pages of the terminal app, opened from the list of channels: its project, the accounts that can write there,
 * a message to send, the messages that did not arrive, what unknown senders wrote, and its end.
 */
import {
  changeChannel,
  channelAddress,
  channelKindName,
  channelListener,
  decideHeldMessage,
  dropUndelivered,
  heldMessages,
  listeningText,
  missingAddress,
  missingSecretsText,
  projectsToChoose,
  sendMessageAgain,
  sendToChannel,
  signInOfChannel,
  startListening,
  typedAccountIds,
  undeliveredMessages,
  whyNotDone,
  type ChannelListener,
  type ChannelSignIn,
  type HeldMessage,
  type MessagingChannel,
  type UndeliveredMessage,
} from '@goodvibes/client-runtime';
import { DATE_LANGUAGE } from '@goodvibes/contracts';
import { openChannelSignIn, openNewChannel } from './channel-form.ts';
import { reloadList, type InspectorModal } from './modal-keys/inspector-items.ts';
import {
  channelAccountLines,
  channelProjectText,
  needsAccount,
  waitingCode,
  type ModalKeyEvent,
  type ModalNav,
} from './modal-keys/loaders.ts';
import { dayOrTime, oneLine } from './modals/mail.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { PagedRows, type RowsView } from './paged-list.ts';
import {
  escapeOnPage,
  pagesOnScreen,
  PagesVisit,
  pressOnPage,
  selectClicked,
  stillDoing,
  typeOnPage,
  type Pages,
  type PagesOnScreen,
  type Row as PagesRow,
  type View as PagesView,
} from './pages.ts';
import { clipText } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type ChannelPage =
  | { readonly at: 'channel' | 'project' | 'undelivered' | 'held' | 'delete' }
  /** A message that did not arrive; the question when its channel has another address by now; what an unknown sender wrote. */
  | { readonly at: 'undelivered-message' | 'new-address' | 'held-message'; readonly id: string };

type Actions = Pick<TuiSessionActions, 'renderNow'>;

export interface ChannelScreen extends Pages<ChannelPage, ChannelVisit> {
  readonly kind: 'channel';
  /** Where Esc leads back to. It holds the channel as it was last read. */
  readonly list: InspectorModal;
  readonly channelId: string;
  readonly undelivered: PagedRows<UndeliveredMessage>;
  readonly held: PagedRows<HeldMessage>;
  /** What is being sent, decided or saved now. */
  doing?: string | undefined;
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

const reload = (tui: TuiSessionState, list: InspectorModal): Promise<boolean> => reloadList(tui, list, whileShown(tui, list));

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
  readonly name = 'Channels';

  leave(notice?: string): void {
    if (this.isOver()) return;
    const { list } = this.screen;
    list.statusNotice = notice;
    this.tui.activeWorkspaceModal = list;
    this.renderNow();
  }

  signIn(signIn: ChannelSignIn): void {
    const { tui, screen, renderNow } = this;
    openChannelSignIn(tui, { renderNow }, signIn, (notice) => {
      screen.statusNotice = notice;
      tui.activeWorkspaceModal = screen;
      renderNow();
      // What was missing may be there now.
      void reload(tui, screen.list).then((isNew) => { if (isNew) renderNow(); });
    });
  }

  /** What is typed stays open until the service has taken it. */
  private save(work: () => Promise<unknown>, doing: string, said: string): void {
    const { screen } = this;
    if (!this.begins(doing)) return;
    const close = this.closeOnceTaken();
    this.attempt(async () => {
      try {
        await work();
        close();
        await reload(this.tui, screen.list);
      } finally {
        screen.doing = undefined;
      }
    }, said);
  }

  /** One thing after the other. */
  private begins(doing: string): boolean {
    const { screen } = this;
    const isFree = screen.doing === undefined;
    this.say(isFree || screen.doing === doing ? `${doing}…` : stillDoing(screen.doing));
    screen.doing ??= doing;
    return isFree;
  }

  change(change: Parameters<typeof changeChannel>[2], said: string): void {
    this.save(() => changeChannel(this.call, this.screen.channelId, change), 'Saving', said);
  }

  createCode(channel: MessagingChannel): void {
    const said = waitingCode(channel) ? 'Made a new code. The one before no longer works.' : 'Made a code';
    this.save(() => this.call('channels.createAccountCode', { channelId: channel.id }), 'Making a code', said);
  }

  /** The service can take long to answer, and meanwhile everything else goes on, the end of it too. */
  startListening({ id, label }: MessagingChannel, listener: ChannelListener): void {
    const { tui, screen } = this;
    const starting = 'Starting…';
    this.say(starting);
    const end = (): void => { if (screen.statusNotice === starting) this.say(undefined); };
    void startListening(this.call, listener, id).then(async (isListening) => {
      await reload(tui, screen.list);
      if (isListening) this.say(doneNotice(`GoodVibes listens to ${label}`));
      // Whether it connects stands at the channel.
      else end();
    }, async (err: unknown) => {
      // A change can have it read once more at the same moment.
      if (!await reload(tui, screen.list)) await reload(tui, screen.list);
      // What stands at the channel goes away there once it is over.
      if (!this.isOver() && err instanceof Error && channelOf(screen.list, id)?.listenProblem === err.message) end();
      else this.sayFailure(err);
    });
  }

  stopListening({ id, label }: MessagingChannel, { stop }: ChannelListener): void {
    this.save(() => this.call(stop, { channelId: id }), 'Stopping', `GoodVibes no longer listens to ${label}`);
  }

  send({ id, label }: MessagingChannel, text: string): void {
    this.save(() => sendToChannel(this.call, id, text), 'Sending', `Sent to ${label}`);
  }

  remove({ id, label }: MessagingChannel): void {
    const { screen } = this;
    if (!this.begins('Deleting it')) return;
    void this.call('channels.removeProfile', { id }).then(async () => {
      await reload(this.tui, screen.list);
      this.leave(doneNotice(`Deleted the channel ${label}`));
    }, (err: unknown) => this.sayFailure(err)).finally(() => { screen.doing = undefined; });
  }

  async readWaiting(): Promise<void> {
    await Promise.all([this.screen.undelivered.reload(), this.screen.held.reload()]);
  }

  /** Does something with the message that is open. Its list is shown again when that worked. */
  private settle(doing: string, pages: number, work: () => Promise<string | undefined>): void {
    const { screen } = this;
    if (!this.begins(doing)) return;
    const page = screen.path.at(-1)?.page;
    void work().then(async (said) => {
      if (said === undefined) return;
      await this.readWaiting();
      if (screen.path.at(-1)?.page === page) this.back(pages);
      this.say(doneNotice(said));
    }, async (err: unknown) => {
      await this.readWaiting();
      this.sayFailure(err);
    }).finally(() => { screen.doing = undefined; });
  }

  sendAgain({ id }: UndeliveredMessage, label: string, toNewAddress = false): void {
    this.settle('Sending', toNewAddress ? 2 : 1, async () => {
      if (await sendMessageAgain(this.call, id, toNewAddress)) return `Sent to ${label}`;
      const page = this.screen.path.at(-1)?.page;
      if (page?.at === 'undelivered-message' && page.id === id) this.open({ at: 'new-address', id });
      else this.sayEnd(failedNotice(newAddressText(label)), newAddressText(label));
      return undefined;
    });
  }

  drop({ id }: UndeliveredMessage, label: string): void {
    this.settle('Removing it', 1, async () => {
      await dropUndelivered(this.call, id);
      return `The message to ${label} won't be sent again`;
    });
  }

  decide({ id, sender, isFromBackup }: HeldMessage, decision: 'approved' | 'denied'): void {
    const isApproved = decision === 'approved';
    const [doing, done] = isFromBackup
      ? isApproved ? ['Passing it on', 'The agent answers the message'] : ['Removing it', 'The message was removed']
      : [isApproved ? 'Approving it' : 'Rejecting it', `${isApproved ? 'Approved' : 'Rejected'} the message from ${sender}`];
    this.settle(doing, 1, async () => {
      await decideHeldMessage(this.call, id, decision);
      return done;
    });
  }
}

const newAddressText = (label: string): string => `${label} has another address since this message was written.`;

function countText({ rows, total, problem }: RowsView<unknown>): string {
  if (!rows) return problem === undefined ? '…' : 'could not be loaded';
  return total === 0 ? 'none' : String(total);
}

function accountsRow(channel: MessagingChannel): Row {
  const { kind, label, accountRequired, allowedSenderIds = [] } = channel;
  const name = !accountRequired ? 'IDs of the accounts that may write' : kind === 'whatsapp' ? 'Your phone numbers' : 'Your account IDs';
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
  const { kind, label, target, enabled, projectId, accountRequired, listenerBegun, quarantineNonOwner } = channel;
  const listener = enabled ? channelListener(channel) : undefined;
  const isWarning = needsAccount(channel);
  const missing = missingSecretsText(channel);
  const address = missingAddress(channel);
  const signIn = signInOfChannel(channel);
  return {
    title: label,
    lines: [
      ...(address ? [{ text: address.problem, isWarning: true }] : []),
      ...(missing ? [{ text: `${missing}.`, isWarning: true }] : []),
      ...[channel.listenProblem, channel.missedProblem].flatMap((text) => (text ? [{ text, isWarning: true }] : [])),
      ...channelAccountLines(channel).map((text, idx, all) => ({ text, isWarning: isWarning && idx === all.length - 1 })),
      ...(enabled ? [] : [{ text: 'It is turned off.', isWarning: true }]),
      { text: `${channelKindName(kind)} · ${channelAddress(target)}` },
    ],
    rows: [
      ...(address
        ? [{
            id: 'address',
            label: address.field,
            right: 'missing',
            run: (visit: ChannelVisit) => visit.edit({
              label: address.field,
              help: address.example && `Such as ${address.example}`,
              before: '',
              save: (_, text) => {
                if (text.trim()) visit.change({ target: text.trim() }, `The address of ${label} is saved`);
              },
            }),
          }]
        : []),
      {
        id: 'project',
        label: tui.assistant.inChannels ? 'Who answers there' : 'Project',
        right: channelProjectText(channel, projects, tui.assistant.inChannels),
        run: (visit) => visit.open({ at: 'project' }, 1 + projectsToChoose(projects, projectId).findIndex(({ id }) => id === projectId)),
      },
      ...(signIn ? [{ id: 'signIn', label: `Sign-in for ${signIn.name}…`, right: missing ? 'missing' : undefined, run: (visit: ChannelVisit) => visit.signIn(signIn) }] : []),
      ...(accountRequired || (kind === 'telegram' && channelListener(channel)) ? [accountsRow(channel)] : []),
      ...(kind === 'telegram' && channelListener(channel)
        ? [{
            id: 'others',
            label: 'What other accounts write',
            right: quarantineNonOwner ? 'waits for you' : 'is left out',
            decides: true,
            run: (visit: ChannelVisit) => visit.change(
              { quarantineNonOwner: !quarantineNonOwner },
              quarantineNonOwner ? 'What other accounts write is left out' : 'What other accounts write waits for you',
            ),
          }]
        : []),
      ...(enabled && accountRequired
        ? [{
            id: 'code',
            label: waitingCode(channel) ? 'Make a new code' : isWarning ? 'Make a code that adds your account' : 'Make a code that adds another account of yours',
            decides: true,
            run: (visit: ChannelVisit) => visit.createCode(channel),
          }]
        : []),
      ...(listener
        ? [{
            id: 'listen',
            label: listenerBegun ? 'Stop listening' : 'Start listening',
            right: listeningText(channel),
            decides: true,
            run: (visit: ChannelVisit) => (listenerBegun ? visit.stopListening(channel, listener) : visit.startListening(channel, listener)),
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
        decides: true,
        run: (visit) => visit.change({ enabled: !enabled }, `${label} is ${enabled ? 'off' : 'on'}`),
      },
      {
        id: 'undelivered',
        label: 'Messages that did not arrive',
        right: countText(undelivered),
        run: (visit) => visit.open({ at: 'undelivered' }, undelivered.selectedIndex),
      },
      ...((kind === 'telegram' && quarantineNonOwner) || held.total > 0
        ? [{
            id: 'held',
            label: 'Messages waiting for your decision',
            right: countText(held),
            run: (visit: ChannelVisit) => visit.open({ at: 'held' }, held.selectedIndex),
          }]
        : []),
      { id: 'delete', label: 'Delete it…', isDanger: true, run: (visit) => visit.open({ at: 'delete' }) },
    ],
  };
}

const deleteView = (channel: MessagingChannel): View => ({
  title: `Delete the channel ${channel.label}?`,
  lines: [{ text: 'GoodVibes no longer reads or sends anything there, and its waiting messages are deleted. The service itself keeps what was written.' }],
  rows: [
    { id: 'keep', label: 'Leave it as it is', run: (visit) => visit.back() },
    { id: 'delete', label: 'Delete it', isDanger: true, decides: true, run: (visit) => visit.remove(channel) },
  ],
});

function waitingView<Message extends { readonly id: string; readonly text: string; readonly createdAt: number }>(
  title: string,
  { rows, total, problem }: RowsView<Message>,
  { getSize }: TuiSessionState,
  { whenNone, detailOf, page }: {
    readonly whenNone: string;
    readonly detailOf: (message: Message) => string;
    readonly page: 'undelivered-message' | 'held-message';
  },
): View {
  // Leaves room for the address or the sender behind it
  const textWidth = Math.min(36, Math.floor(getSize().cols * 0.4));
  return {
    title,
    lines: problem !== undefined
      ? [{ text: whyNotDone('The messages could not be loaded', problem), isWarning: true }]
      : !rows
        ? [{ text: 'Loading…' }]
        : total === 0 ? [{ text: whenNone }] : [],
    rowsToCome: total - (rows?.length ?? 0),
    rows: [
      ...(rows ?? []).map((message): Row => ({
        id: message.id,
        label: clipText(oneLine(message.text), textWidth),
        detail: detailOf(message),
        right: dayOrTime(message.createdAt),
        run: (visit) => visit.open({ at: page, id: message.id }),
      })),
      ...(problem !== undefined ? [{ id: 'again', label: 'Try again', run: (visit: ChannelVisit) => void visit.readWaiting() }] : []),
    ],
  };
}

const writtenAt = (at: number): string => new Date(at).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' });

const doneView = (title: string): View => ({ title, lines: [{ text: 'This message is no longer waiting.' }], rows: [] });

function undeliveredView(message: UndeliveredMessage | undefined, label: string): View {
  if (!message) return doneView(label);
  return {
    title: `${label}: message that did not arrive`,
    lines: [
      { text: message.errorReason, isWarning: true },
      { text: `To ${[label, message.originalTarget, writtenAt(message.createdAt)].filter(Boolean).join(' · ')}` },
    ],
    rows: [
      { id: 'again', label: 'Send again', decides: true, run: (visit) => visit.sendAgain(message, label) },
      { id: 'drop', label: "Don't send", decides: true, run: (visit) => visit.drop(message, label) },
    ],
    written: message,
  };
}

function newAddressView(message: UndeliveredMessage | undefined, { label, target }: MessagingChannel): View {
  if (!message) return doneView(label);
  return {
    title: `${label}: send to the new address?`,
    lines: [
      { text: newAddressText(label) },
      ...(message.originalTarget === undefined ? [] : [{ text: `Then: ${message.originalTarget}` }]),
      { text: `Now: ${channelAddress(target)}` },
    ],
    rows: [
      { id: 'leave', label: 'Leave it as it is', run: (visit) => visit.back() },
      { id: 'there', label: 'Send there', decides: true, run: (visit) => visit.sendAgain(message, label, true) },
    ],
  };
}

function heldView(message: HeldMessage | undefined, label: string): View {
  if (!message) return doneView(label);
  if (message.isFromBackup) {
    return {
      title: `${label}: message without an answer`,
      lines: [
        { text: `From ${message.sender} · ${writtenAt(message.createdAt)}` },
        { text: 'The agent had not begun with it when the backup was made. It may have been answered since, so the agent does not begin by itself.' },
      ],
      rows: [
        { id: 'answer', label: 'Have it answered', decides: true, run: (visit) => visit.decide(message, 'approved') },
        { id: 'remove', label: 'Remove it', decides: true, run: (visit) => visit.decide(message, 'denied') },
      ],
      written: message,
    };
  }
  return {
    title: `${label}: message from ${message.sender}`,
    lines: [
      { text: writtenAt(message.createdAt) },
      { text: 'If you approve it, the agent gets it as text from outside, and the session it goes to can only read.' },
    ],
    rows: [
      { id: 'approve', label: 'Approve', decides: true, run: (visit) => visit.decide(message, 'approved') },
      { id: 'reject', label: 'Reject', isDanger: true, decides: true, run: (visit) => visit.decide(message, 'denied') },
    ],
    written: message,
  };
}

function projectView({ label, projectId }: MessagingChannel, { search }: ChannelScreen, tui: TuiSessionState): View {
  const projects = projectsToChoose(tui.client.getState().projects, projectId);
  const query = search.trim().toLowerCase();
  const { inChannels: assistant } = tui.assistant;
  const choose = (id: string | null, name: string): Row['run'] => (visit) => {
    visit.back();
    visit.change({ projectId: id }, id === null && assistant ? `${name} answers in ${label}` : `${label} works in ${name}`);
  };
  const rows: Row[] = [
    {
      id: 'auto',
      ...(assistant ? { label: assistant } : { label: 'Auto', detail: 'the project you used last' }),
      ...(projectId ? {} : { right: '✓' }),
      run: choose(null, assistant ? tui.assistant.name : 'the project you used last'),
    },
    ...projects.map((project): Row => ({
      id: project.id,
      label: project.name,
      detail: project.path,
      ...(project.id === projectId ? { right: '✓' } : {}),
      run: choose(project.id, project.name),
    })),
  ];
  return {
    title: assistant ? `${label}: who answers` : `${label}: project`,
    lines: projectId && !projects.some(({ id }) => id === projectId) ? [{ text: 'The project it had is no longer in GoodVibes.', isWarning: true }] : [],
    search,
    rows: rows.filter((row) => !query || row.label.toLowerCase().includes(query) || row.detail?.toLowerCase().includes(query)),
  };
}

function shownView(screen: ChannelScreen, tui: TuiSessionState): View {
  const channel = channelOf(screen.list, screen.channelId);
  if (!channel) return { title: 'Channel', lines: [{ text: 'This channel was removed.', isWarning: true }], rows: [] };
  const { undelivered, held } = screen;
  const page = screen.path.at(-1)?.page;
  switch (page?.at) {
    case 'project':
      return projectView(channel, screen, tui);
    case 'delete':
      return deleteView(channel);
    case 'undelivered':
      return waitingView(`${channel.label}: messages that did not arrive`, undelivered, tui, {
        whenNone: 'Every message arrived.',
        detailOf: ({ originalTarget, errorReason }) => [originalTarget, errorReason].filter(Boolean).join(' · '),
        page: 'undelivered-message',
      });
    case 'held':
      return waitingView(`${channel.label}: messages waiting for your decision`, held, tui, {
        whenNone: 'No message is waiting.',
        detailOf: ({ sender, isFromBackup }) => (isFromBackup ? `${sender} · no answer yet` : sender),
        page: 'held-message',
      });
    case 'undelivered-message':
      return undeliveredView(undelivered.rows?.find(({ id }) => id === page.id), channel.label);
    case 'new-address':
      return newAddressView(undelivered.rows?.find(({ id }) => id === page.id), channel);
    case 'held-message':
      return heldView(held.rows?.find(({ id }) => id === page.id), channel.label);
    default:
      return channelView(channel, screen, tui);
  }
}

/** What is drawn; everything that can change on the screen is in it. */
export function channelOnScreen(screen: ChannelScreen, tui: TuiSessionState): PagesOnScreen {
  return pagesOnScreen(screen, shownView(screen, tui));
}

/** The form for a new channel, which leads to that channel. */
export function addChannel(tui: TuiSessionState, actions: Actions, list: InspectorModal): void {
  openNewChannel(tui, actions, (notice, added) => {
    list.statusNotice = notice;
    tui.activeWorkspaceModal = list;
    actions.renderNow();
    if (added === undefined) return;
    void reload(tui, list).then(() => {
      if (tui.activeWorkspaceModal === list && channelOf(list, added)) openChannel(tui, actions, list, added, notice);
      else actions.renderNow();
    });
  });
}

export function openChannel(tui: TuiSessionState, actions: Actions, list: InspectorModal, channelId: string, statusNotice?: string): void {
  const screen: ChannelScreen = {
    kind: 'channel',
    list,
    channelId,
    undelivered: new PagedRows(
      (part) => undeliveredMessages(visit.call, part, channelId),
      () => visit.follow(({ at }) => at === 'undelivered', screen.undelivered.selectedIndex),
    ),
    held: new PagedRows(
      (part) => heldMessages(visit.call, part, { channelId }),
      () => visit.follow(({ at }) => at === 'held', screen.held.selectedIndex),
    ),
    path: [{ page: { at: 'channel' }, selectedIndex: 0 }],
    selectedIndex: 0,
    search: '',
    statusNotice,
  };
  const visit = new ChannelVisit(tui, actions.renderNow, screen);
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  void visit.readWaiting();
}

/** Esc: out of what is typed in, then a page back. */
export function leaveChannel(tui: TuiSessionState, actions: Actions, screen: ChannelScreen): void {
  if (escapeOnPage(screen)) actions.renderNow();
  else new ChannelVisit(tui, actions.renderNow, screen).back();
}

export function handleChannelKey(tui: TuiSessionState, actions: Actions, screen: ChannelScreen, ev: ModalKeyEvent, nav: ModalNav): void {
  const before = screen.path.at(-1)?.page;
  if (!pressOnPage(screen, () => shownView(screen, tui), new ChannelVisit(tui, actions.renderNow, screen), ev, nav)) return;
  const page = screen.path.at(-1)?.page;
  if (page === before && page?.at === 'undelivered') screen.undelivered.select(screen.selectedIndex);
  if (page === before && page?.at === 'held') screen.held.select(screen.selectedIndex);
  actions.renderNow();
}

export function typeInChannel(actions: Actions, screen: ChannelScreen, text: string): void {
  if (typeOnPage(screen, text, screen.path.at(-1)?.page.at === 'project')) actions.renderNow();
}

export function clickChannel(tui: TuiSessionState, actions: Actions, screen: ChannelScreen, hitId: string): void {
  if (selectClicked(screen, hitId)) handleChannelKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
