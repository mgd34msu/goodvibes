/** Messages of the channels that wait for the user: those that did not arrive or came in a backup, and what unknown senders wrote to a Telegram bot. */
import { useEffect, useState, type ReactNode } from 'react';
import {
  decideHeldMessage,
  heldMessages,
  sendMessageAgain,
  undeliveredMessages,
  type GoodVibesClient,
  type HeldMessage,
  type ProgramRpcCall,
  type UndeliveredMessage,
  type WaitingMessages,
} from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { usePagedList, type PagedList } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';
import { LongText } from './LongText.tsx';
import { ConfirmDialog } from './Overlays.tsx';

const TEXT_CHARS = 160;

interface PanelProps {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Another number whenever something about the channels changed. */
  readonly changes: number | undefined;
  readonly channelName: (id: string) => string;
  readonly onNotify: Notify;
}

const callOf = (client: GoodVibesClient): ProgramRpcCall => (method, params, options) => client.call(method, params, options);

function useWaiting<T extends { readonly id: string }>(
  { client, isConnected, changes }: PanelProps,
  read: (call: ProgramRpcCall, page: { readonly limit: number; readonly offset: number }) => Promise<WaitingMessages<T>>,
  onError: (err: unknown) => void,
): Waiting<T> & { readonly refresh: () => void } {
  const [last, setLast] = useState<{ readonly from: GoodVibesClient; readonly problem?: string }>();
  const list = usePagedList<T>(client, (c, { limit, offset }) => read(callOf(c), { limit, offset }), onError);
  const refresh = (): void => {
    if (!client) return;
    list.reload().then((isShown) => { if (isShown) setLast({ from: client }); }, (err: unknown) => setLast({ from: client, problem: errMsg(err) }));
  };
  useEffect(() => {
    if (isConnected) refresh();
  }, [client, isConnected, changes]);
  const isRead = last !== undefined && last.from === client;
  return { list, isRead: isRead && last.problem === undefined, problem: isRead ? last.problem : undefined, refresh };
}

interface Waiting<T> {
  readonly list: PagedList<T>;
  readonly isRead: boolean;
  /** Why the messages could not be loaded. */
  readonly problem: string | undefined;
}

function WaitingList<T extends { readonly id: string }>({ waiting: { list, isRead, problem }, whenNone, children }: {
  readonly waiting: Waiting<T>;
  readonly whenNone: string;
  readonly children: (item: T) => ReactNode;
}) {
  if (problem !== undefined) return <div role="alert" style={{ fontSize: 12 }}>The messages could not be loaded: {problem}</div>;
  if (!isRead || list.total === 0) return <div className="gv-muted" style={{ fontSize: 12 }}>{isRead ? whenNone : 'Loading…'}</div>;
  return (
    <div className="gv-long-list" style={{ maxHeight: 420 }}>
      {list.items.map(children)}
      <ListEnd shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
    </div>
  );
}

type Decision = 'approved' | 'denied';

function useHeldMessages(props: PanelProps, isFromBackup: boolean, doneText: (message: HeldMessage, decision: Decision) => string) {
  const { client, onNotify } = props;
  const { run, tellError } = useClientCalls(client, onNotify);
  const waiting = useWaiting<HeldMessage>(props, (call, page) => heldMessages(call, page, { isFromBackup }), tellError);
  const decide = (message: HeldMessage, decision: Decision): void => {
    void run((c) => decideHeldMessage(callOf(c), message.id, decision), async () => {
      await waiting.list.reload();
      onNotify(doneText(message, decision), 'success');
    });
  };
  return { waiting, decide };
}

/** What had arrived and had no answer yet when the backup was made that this home comes from. */
export function MessagesOfBackup(props: PanelProps) {
  const { channelName } = props;
  const { waiting, decide } = useHeldMessages(props, true, ({ channelId }, decision) =>
    decision === 'approved' ? `The agent answers in ${channelName(channelId)}` : 'The message was removed');
  const { list, isRead } = waiting;
  if (!isRead || list.total === 0) return null;
  return (
    <div className="gv-card" data-testid="unanswered-messages-panel">
      <strong>Messages Without an Answer ({list.total})</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        The agent had not begun with them when the backup was made. They may have been answered since, so it does not begin by itself.
      </div>
      <WaitingList waiting={waiting} whenNone="">
        {(message) => (
          <div key={message.id} style={{ fontSize: 12 }}>
            <strong>{channelName(message.channelId)}</strong> · {message.sender} · <span className="gv-muted">{new Date(message.createdAt).toLocaleString()}</span>
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0' }}><LongText text={message.text} chars={TEXT_CHARS} /></div>
            <div className="gv-row" style={{ gap: 4 }}>
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => decide(message, 'approved')}>Answer It</button>
              <button type="button" className="gv-btn" onClick={() => decide(message, 'denied')}>Remove</button>
            </div>
          </div>
        )}
      </WaitingList>
    </div>
  );
}

/** What unknown senders wrote to a Telegram bot, to approve or reject. `children` stand above the messages. */
export function UnknownSenderMessages(props: PanelProps & { readonly children?: ReactNode }) {
  const { channelName, children } = props;
  const { waiting, decide } = useHeldMessages(props, false, ({ sender }, decision) =>
    `${decision === 'approved' ? 'Approved' : 'Rejected'} the message from ${sender}`);
  const { list, isRead, refresh } = waiting;
  return (
    <div className="gv-card" data-testid="telegram-quarantine-panel">
      <div className="gv-row-between">
        <strong>Telegram Unknown-Sender Quarantine{isRead ? ` (${list.total} pending)` : ''}</strong>
        <button type="button" className="gv-btn" onClick={refresh}>Refresh</button>
      </div>
      {children}
      <WaitingList waiting={waiting} whenNone="No quarantined Telegram messages awaiting review.">
        {(message) => (
          <div key={message.id} className="gv-row-between" style={{ gap: 8, fontSize: 12 }}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>{message.sender}</strong> · {channelName(message.channelId)} · <span className="gv-muted">{new Date(message.createdAt).toLocaleString()}</span>
              <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}><LongText text={message.text} chars={TEXT_CHARS} /></div>
            </div>
            <div className="gv-row" style={{ gap: 4, flexShrink: 0 }}>
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => decide(message, 'approved')}>Approve</button>
              <button type="button" className="gv-btn gv-btn-danger" onClick={() => decide(message, 'denied')}>Reject</button>
            </div>
          </div>
        )}
      </WaitingList>
    </div>
  );
}

export function UndeliveredMessages(props: PanelProps) {
  const { client, channelName, onNotify } = props;
  const [toNewAddress, setToNewAddress] = useState<UndeliveredMessage>();
  const { run, tellError } = useClientCalls(client, onNotify, () => setToNewAddress(undefined));
  const waiting = useWaiting<UndeliveredMessage>(props, (call, page) => undeliveredMessages(call, page), tellError);
  const { list, isRead, refresh } = waiting;
  const sendAgain = (message: UndeliveredMessage, isToNewAddress = false): void => {
    void run((c) => sendMessageAgain(callOf(c), message.id, isToNewAddress), (isSent) => {
      if (!isSent) {
        setToNewAddress(message);
        return;
      }
      onNotify(`Sent to ${channelName(message.channelId)}`, 'success');
    }).finally(refresh);
  };
  return (
    <div className="gv-card" data-testid="channel-dlq-panel">
      <div className="gv-row-between">
        <strong>Messages That Did Not Arrive{isRead ? ` (${list.total})` : ''}</strong>
        <button type="button" className="gv-btn" onClick={refresh}>Refresh</button>
      </div>
      <WaitingList waiting={waiting} whenNone="Every message arrived.">
        {(message) => (
          <div key={message.id} className="gv-row-between" style={{ gap: 8, fontSize: 12 }}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>{channelName(message.channelId)}</strong> · <span className="gv-muted">{message.originalTarget} · {new Date(message.createdAt).toLocaleString()}</span>
              <div>{message.errorReason}</div>
              <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}><LongText text={message.text} chars={TEXT_CHARS} /></div>
            </div>
            <button type="button" className="gv-btn gv-btn-accent" style={{ flexShrink: 0 }} onClick={() => sendAgain(message)}>Send Again</button>
          </div>
        )}
      </WaitingList>
      <ConfirmDialog
        open={toNewAddress !== undefined}
        title="Send to the New Address"
        message={`The channel "${toNewAddress ? channelName(toNewAddress.channelId) : ''}" has another address since this message was written.`}
        confirmLabel="Send There"
        danger
        onCancel={() => setToNewAddress(undefined)}
        onConfirm={() => {
          const message = toNewAddress;
          setToNewAddress(undefined);
          if (message) sendAgain(message, true);
        }}
      />
    </div>
  );
}
