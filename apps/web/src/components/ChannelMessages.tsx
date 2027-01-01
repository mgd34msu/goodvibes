/** Messages of the channels that wait for the user: those that did not arrive or came in a backup, and what unknown senders wrote to a Telegram bot. */
import { useState, type ReactNode } from 'react';
import {
  decideHeldMessage,
  dropUndelivered,
  heldMessages,
  sendMessageAgain,
  undeliveredMessages,
  type GoodVibesClient,
  type HeldMessage,
  type ProgramRpcCall,
  type UndeliveredMessage,
  type WaitingMessages,
} from '@goodvibes/client-runtime';
import { isRead, isUpToDate, useListReading } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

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

type Waiting<T extends { readonly id: string }> = ReturnType<typeof useListReading<T>>;

function useWaiting<T extends { readonly id: string }>(
  { client, isConnected, changes }: PanelProps,
  read: (call: ProgramRpcCall, page: { readonly limit: number; readonly offset: number }) => Promise<WaitingMessages<T>>,
): Waiting<T> {
  return useListReading<T>(client, isConnected, changes, (call, { limit, offset }) => read(call, { limit, offset }));
}

function WaitingList<T extends { readonly id: string }>({ waiting: { list, reading, load }, whenNone, children }: {
  readonly waiting: Waiting<T>;
  readonly whenNone: string;
  readonly children: (item: T) => ReactNode;
}) {
  return (
    <>
      <LoadStatusLine reading={reading} what="The messages" onLoad={load} />
      {isUpToDate(reading) && list.total === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>{whenNone}</div>}
      {list.total > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 420 }}>
          {list.items.map((item) => <div key={item.id} data-row={item.id}>{children(item)}</div>)}
          <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
        </div>
      )}
    </>
  );
}

type Decision = 'approved' | 'denied';

function useHeldMessages(props: PanelProps, isFromBackup: boolean, doneText: (message: HeldMessage, decision: Decision) => string) {
  const { client, onNotify } = props;
  const { run } = useClientCalls(client, onNotify);
  const waiting = useWaiting<HeldMessage>(props, (call, page) => heldMessages(call, page, { isFromBackup }));
  const decide = (message: HeldMessage, decision: Decision): void => {
    void run((c) => decideHeldMessage(callOf(c), message.id, decision), () => {
      waiting.load({ isChanged: true });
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
  const { list, reading } = waiting;
  if (!reading || reading.isOff || (isRead(reading) && list.total === 0)) return null;
  return (
    <div className="gv-card" data-testid="unanswered-messages-panel">
      <strong>Messages Without an Answer{reading.isShown ? ` (${list.total})` : ''}</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        The agent had not begun with them when the backup was made. They may have been answered since, so it does not begin by itself.
      </div>
      <WaitingList waiting={waiting} whenNone="">
        {(message) => (
          <div style={{ fontSize: 12 }}>
            <strong>{channelName(message.channelId)}</strong> · {message.sender} · <span className="gv-muted">{new Date(message.createdAt).toLocaleString()}</span>
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '4px 0' }}><ExpandableText id={`message ${message.id}`} text={message.text} chars={TEXT_CHARS} /></div>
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

/** What unknown senders wrote to a Telegram bot, to approve or reject. */
export function UnknownSenderMessages(props: PanelProps) {
  const { channelName } = props;
  const { waiting, decide } = useHeldMessages(props, false, ({ sender }, decision) =>
    `${decision === 'approved' ? 'Approved' : 'Rejected'} the message from ${sender}`);
  const { list, reading, load } = waiting;
  return (
    <div className="gv-card" data-testid="telegram-quarantine-panel">
      <div className="gv-row-between">
        <strong>Messages Waiting for Your Decision{reading?.isShown ? ` (${list.total})` : ''}</strong>
        <button type="button" className="gv-btn" onClick={() => load()}>Refresh</button>
      </div>
      <WaitingList waiting={waiting} whenNone="No message from another Telegram account is waiting.">
        {(message) => (
          <div className="gv-row-between" style={{ gap: 8, fontSize: 12 }}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>From {message.sender}</strong> · {channelName(message.channelId)} · <span className="gv-muted">{new Date(message.createdAt).toLocaleString()}</span>
              <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}><ExpandableText id={`message ${message.id}`} text={message.text} chars={TEXT_CHARS} /></div>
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
  const { run } = useClientCalls(client, onNotify, () => setToNewAddress(undefined));
  const waiting = useWaiting<UndeliveredMessage>(props, (call, page) => undeliveredMessages(call, page));
  const { list, reading, load } = waiting;
  const sendAgain = (message: UndeliveredMessage, isToNewAddress = false): void => {
    void run((c) => sendMessageAgain(callOf(c), message.id, isToNewAddress), (isSent) => {
      if (!isSent) {
        setToNewAddress(message);
        return;
      }
      onNotify(`Sent to ${channelName(message.channelId)}`, 'success');
    }).finally(() => load({ isChanged: true }));
  };
  const drop = ({ id, channelId }: UndeliveredMessage): void => {
    void run((c) => dropUndelivered(callOf(c), id), () => onNotify(`The message to ${channelName(channelId)} won't be sent again`, 'success'))
      .finally(() => load({ isChanged: true }));
  };
  return (
    <div className="gv-card" data-testid="channel-dlq-panel">
      <div className="gv-row-between">
        <strong>Messages That Did Not Arrive{reading?.isShown ? ` (${list.total})` : ''}</strong>
        <button type="button" className="gv-btn" onClick={() => load()}>Refresh</button>
      </div>
      <WaitingList waiting={waiting} whenNone="Every message arrived.">
        {(message) => (
          <div className="gv-row-between" style={{ gap: 8, fontSize: 12 }}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>{channelName(message.channelId)}</strong> · <span className="gv-muted">{message.originalTarget && `${message.originalTarget} · `}{new Date(message.createdAt).toLocaleString()}</span>
              <div>{message.errorReason}</div>
              <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}><ExpandableText id={`message ${message.id}`} text={message.text} chars={TEXT_CHARS} /></div>
            </div>
            <div className="gv-row" style={{ gap: 4, flexShrink: 0 }}>
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => sendAgain(message)}>Send Again</button>
              <button type="button" className="gv-btn" onClick={() => drop(message)}>Don't Send</button>
            </div>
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
