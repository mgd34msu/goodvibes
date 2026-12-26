/** Messages of the channels that wait for the user: those that did not arrive, and what unknown senders wrote to a Telegram bot. */
import { useState, type ReactNode } from 'react';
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
import { isRead, useListReading } from '../lib/readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { ListEnd } from './ListEnd.tsx';
import { LongText } from './LongText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';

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
      <ReadingLine reading={reading} what="The messages" onLoad={load} />
      {isRead(reading) && list.total === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>{whenNone}</div>}
      {list.total > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 420 }}>
          {list.items.map(children)}
          <ListEnd shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
        </div>
      )}
    </>
  );
}

/** What unknown senders wrote to a Telegram bot, to approve or reject. `children` stand above the messages. */
export function UnknownSenderMessages(props: PanelProps & { readonly children?: ReactNode }) {
  const { client, channelName, onNotify, children } = props;
  const { run } = useClientCalls(client, onNotify);
  const waiting = useWaiting<HeldMessage>(props, (call, page) => heldMessages(call, page));
  const { list, reading, load } = waiting;
  const decide = (message: HeldMessage, decision: 'approved' | 'denied'): void => {
    void run((c) => decideHeldMessage(callOf(c), message.id, decision), () => {
      load({ isChanged: true });
      onNotify(`${decision === 'approved' ? 'Approved' : 'Rejected'} the message from ${message.sender}`, 'success');
    });
  };
  return (
    <div className="gv-card" data-testid="telegram-quarantine-panel">
      <div className="gv-row-between">
        <strong>Telegram Unknown-Sender Quarantine{reading?.isShown ? ` (${list.total} pending)` : ''}</strong>
        <button type="button" className="gv-btn" onClick={() => load()}>Refresh</button>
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
  return (
    <div className="gv-card" data-testid="channel-dlq-panel">
      <div className="gv-row-between">
        <strong>Messages That Did Not Arrive{reading?.isShown ? ` (${list.total})` : ''}</strong>
        <button type="button" className="gv-btn" onClick={() => load()}>Refresh</button>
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
