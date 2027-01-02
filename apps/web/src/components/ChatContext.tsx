/** What the model gets of a chat: shortening it, and leaving out or replacing single messages. */
import { useEffect, useState } from 'react';
import { Layers } from 'lucide-react';
import { nameOfProgram, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { LEAST_CHARS_TO_KEEP, whyNotIdle, type SessionRecord } from '@goodvibes/contracts';
import { isInConversation, whoWrote } from '@goodvibes/contracts/message-files';
import type { ProgramCommands } from '@goodvibes/contracts/programs';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { branchesOf, messagesAsOf, type ChatTree } from './ChatBranches.tsx';
import { Collapsible } from './Collapsible.tsx';
import { Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface Edit {
  readonly editId: string;
  readonly operation: 'omit' | 'rewrite';
  readonly targetMessageId?: string | undefined;
  readonly targetIndex?: number | undefined;
  readonly replacementContent?: string | undefined;
  readonly reason?: string | undefined;
}

/** What the service says after a change. */
interface Edited {
  readonly edits: readonly Edit[];
  /** Shortening has taken the message in. */
  readonly isInSummary?: boolean | undefined;
}

const AFTER_UNDOING = 'The chat was shortened since that message, so this counts for the model once you undo the shortening.';

interface Shortened {
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly compacted: boolean;
  readonly strategy: string;
}

interface ChatPartProps {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly session: SessionRecord;
  readonly onNotify: Notify;
}

/** The service takes no smaller number. */
const LEAST_TYPED = 200;
const PREVIEW_CHARS = 100;
const EDITS_AT_ONCE = 30;

const SMALL = { fontSize: 12 } as const;

function shortenedLine({ messagesBefore, messagesAfter, compacted, strategy }: Shortened, program: string): string {
  if (strategy === 'program') return `${program} shortens its conversation now.`;
  return compacted
    ? `Shortened: ${messagesBefore} messages became ${messagesAfter}. The chat shows how to undo it.`
    : 'It is short enough already. Nothing was changed.';
}

export function ShortenChat({ client, call, isConnected, session, onNotify }: ChatPartProps) {
  const [focus, setFocus] = useState('');
  const [most, setMost] = useState('');
  const [shortensItself, setShortensItself] = useState<boolean>();
  const { read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify);
  const program = nameOfProgram(session.driverId);
  const isOwnAgent = session.driverId === 'native';
  useReadingByItself(client, isConnected, session.updatedAt, (why) => {
    if (!isOwnAgent) void read<ProgramCommands>('program', 'session.commands', { sessionId: session.id }, (answer) => setShortensItself(answer.shortensItself), why);
  }, `${session.id} ${session.driverId}`);
  const isIdle = session.status === 'idle';
  const hasNumber = isOwnAgent || shortensItself === false;
  const maxChars = hasNumber ? Math.round(Number(most)) : 0;
  const shorten = (): Promise<boolean> => act(async () => shortenedLine(
    await call('session.compact', {
      sessionId: session.id,
      ...(focus.trim() ? { focus: focus.trim() } : {}),
      ...(maxChars > 0 ? { maxChars: Math.min(Math.max(maxChars, LEAST_TYPED), 500_000) } : {}),
    }) as Shortened,
    program,
  ));
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
      <strong className="gv-row"><Layers size={13} /> Shorten the chat</strong>
      <div className="gv-muted" style={SMALL}>A summary takes the place of the older messages, so that the model has room again.</div>
      <Field label="What it should keep above all (if you like)">
        <input className="gv-input" value={focus} onChange={(event) => setFocus(event.target.value)} />
      </Field>
      {hasNumber && (
        <Field
          label="About how many characters may stay at most (if you like)"
          help={`${isOwnAgent ? `Up to ${LEAST_CHARS_TO_KEEP.toLocaleString('en-US')} may always stay. ` : ''}With a small number a chat that counts as short enough is shortened too.`}
        >
          <input
            className="gv-input"
            type="number"
            min={isOwnAgent ? LEAST_CHARS_TO_KEEP : LEAST_TYPED}
            step={1_000}
            style={{ width: 130 }}
            value={most}
            onChange={(event) => setMost(event.target.value)}
          />
        </Field>
      )}
      {!isOwnAgent && shortensItself && <div className="gv-muted" style={SMALL}>{program} decides how much stays.</div>}
      <span className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={isBusy || !isConnected || !isIdle} onClick={() => void shorten()}>
          {isBusy ? 'Shortening…' : 'Shorten it'}
        </button>
        {!isIdle && <span className="gv-muted" style={SMALL}>{whyNotIdle(session)}</span>}
      </span>
    </div>
  );
}

/** Only GoodVibes' own agent takes them. Another program keeps its conversation itself. */
export function ContextEdits({ client, call, isConnected, session, onNotify }: ChatPartProps) {
  const { id: sessionId, activeLeafId, status } = session;
  const [edits, setEdits] = useState<readonly Edit[]>([]);
  const [tree, setTree] = useState<ChatTree>();
  const [chosen, setChosen] = usePlaceState(`typed.chat.leaveOut ${sessionId}`, '');
  const [operation, setOperation] = usePlaceState<Edit['operation']>(`typed.chat.leaveOutHow ${sessionId}`, 'omit');
  const [replacement, setReplacement] = useState('');
  const [reason, setReason] = useState('');
  const [drawn, setDrawn] = useState(EDITS_AT_ONCE);
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setEdits([]);
    setTree(undefined);
  });
  const loadEdits = (why?: WhyRead): Promise<void> => read<{ readonly edits: readonly Edit[] }>(
    'edits', 'session.contextEdit', { sessionId, action: 'list' }, (answer) => setEdits(answer.edits), why,
  );
  const loadMessages = (): Promise<void> => read('messages', 'session.tree', { sessionId, previewChars: PREVIEW_CHARS }, setTree);

  useEffect(() => {
    if (isConnected) void loadEdits();
  }, [client, isConnected, sessionId]);
  useEffect(() => {
    if (isConnected) void loadMessages();
  }, [client, isConnected, sessionId, activeLeafId, messagesAsOf(session)]);

  const messages = tree ? branchesOf(tree).shown.filter(isInConversation) : [];
  const target = messages.some(({ id }) => id === chosen) ? chosen : '';
  const add = async (): Promise<void> => {
    const emptied = emptiedSince();
    const isAdded = await act(async () => {
      const { edits: now, isInSummary } = await call('session.contextEdit', {
        sessionId,
        action: 'add',
        operation,
        targetMessageId: target,
        ...(operation === 'rewrite' ? { replacementContent: replacement } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      }) as Edited;
      setEdits(now);
      if (isInSummary) return `Saved. ${AFTER_UNDOING}`;
      return operation === 'omit' ? 'The model no longer gets this message.' : 'The model gets your text in place of this message.';
    });
    if (!isAdded) return;
    setChosen((now) => (now === target ? '' : now));
    setReplacement(emptied(replacement));
    setReason(emptied(reason));
  };
  const takeBack = ({ editId, targetMessageId }: Edit): Promise<boolean> => act(async () => {
    const { edits: now, isInSummary } = await call('session.contextEdit', { sessionId, action: 'remove', editId }) as Edited;
    setEdits(now);
    if (isInSummary) return `Taken back. ${AFTER_UNDOING}`;
    const isChangedStill = targetMessageId !== undefined && now.some((edit) => edit.targetMessageId === targetMessageId);
    return isChangedStill ? 'Taken back. What you saved for this message before holds again.' : 'Taken back. The model gets this message as it is again.';
  });
  const nameOf = ({ targetMessageId, targetIndex }: Edit): string => {
    const message = targetMessageId === undefined ? messages[targetIndex ?? -1] : messages.find(({ id }) => id === targetMessageId);
    return message ? `${whoWrote(message)}: ${message.content || '(no text)'}` : 'A message that this branch doesn’t show';
  };

  const newestFirst = [...edits].reverse();
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="context-edits">
      <strong>Messages the model doesn&apos;t get as they are{edits.length > 0 ? ` (${edits.length})` : ''}</strong>
      <div className="gv-muted" style={SMALL}>The chat itself keeps every message.</div>
      <LoadStatusLine reading={readings['edits']} what="What was left out or replaced" onLoad={() => void loadEdits({ isByPerson: true })} />
      {isUpToDate(readings['edits']) && edits.length === 0 && <div className="gv-muted" style={SMALL}>None. The model gets every message.</div>}
      {edits.length > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 260 }}>
          {newestFirst.slice(0, drawn).map((edit) => (
            <div key={edit.editId} data-row={edit.editId} style={SMALL}>
              <div className="gv-row-between">
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><span className="gv-pill">{edit.operation === 'omit' ? 'left out' : 'replaced'}</span> {nameOf(edit)}</span>
                <button type="button" className="gv-btn" style={{ flexShrink: 0 }} disabled={isBusy || !isConnected || status !== 'idle'} onClick={() => void takeBack(edit)}>Take it back</button>
              </div>
              {edit.operation === 'rewrite' && (
                <div style={{ whiteSpace: 'pre-wrap' }}>It gets: <ExpandableText id={`edit ${edit.editId}`} text={edit.replacementContent || '(nothing)'} chars={200} /></div>
              )}
              {edit.reason && <div className="gv-muted">{edit.reason}</div>}
            </div>
          ))}
          <LoadMore shown={drawn} hasMore={newestFirst.length > drawn} onMore={() => setDrawn((now) => now + EDITS_AT_ONCE)} />
        </div>
      )}
      {edits.length > 0 && status !== 'idle' && <div className="gv-muted" style={SMALL}>{whyNotIdle(session)}</div>}
      <Collapsible name={`chat.leaveOut ${sessionId}`} title="Leave out or replace a message">
        <div className="gv-dest-stack" style={{ marginTop: 8, gap: 8 }}>
          <LoadStatusLine reading={readings['messages']} what="The messages" onLoad={() => void loadMessages()} />
          <Field label="Message">
            <select className="gv-select" value={target} onChange={(event) => setChosen(event.target.value)}>
              <option value="">{messages.length === 0 ? 'No messages yet' : 'Choose one, the newest is first'}</option>
              {[...messages].reverse().map((message) => <option key={message.id} value={message.id}>{whoWrote(message)}: {message.content || '(no text)'}</option>)}
            </select>
          </Field>
          <Field label="What happens with it">
            <select className="gv-select" value={operation} onChange={(event) => setOperation(event.target.value === 'rewrite' ? 'rewrite' : 'omit')}>
              <option value="omit">The model doesn&apos;t get it</option>
              <option value="rewrite">The model gets another text in its place</option>
            </select>
          </Field>
          {operation === 'rewrite' && (
            <Field label="Text in its place">
              <textarea className="gv-input" rows={3} value={replacement} onChange={(event) => setReplacement(event.target.value)} />
            </Field>
          )}
          <Field label="Why (if you like)">
            <input className="gv-input" value={reason} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <span className="gv-row-wrap">
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={isBusy || !isConnected || status !== 'idle' || !target}
              onClick={() => void add()}
            >
              Save it
            </button>
            {status !== 'idle' && <span className="gv-muted" style={SMALL}>{whyNotIdle(session)}</span>}
          </span>
        </div>
      </Collapsible>
    </div>
  );
}
