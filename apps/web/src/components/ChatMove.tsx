/** Moving a chat to GoodVibes on another computer, and taking in one from there. */
import { useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Square } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { takeInChat } from '@goodvibes/client-runtime/chat-handover';
import { fileSizeText, type SessionRecord } from '@goodvibes/contracts';
import { fileAtHand } from '../lib/file-at-hand.ts';
import { isRead, useReadings, type WhyRead } from '../lib/readings.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useAct } from '../lib/use-act.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SecretInput } from './SecretInput.tsx';

interface LinkedComputer {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
}

/** How far a move is, as the service says it. */
interface MoveNow {
  readonly to: string;
  /** The work in the chat has to be finished first. */
  readonly isWaiting?: boolean;
  readonly sentBytes?: number;
  readonly totalBytes?: number;
  /** All of it has gone, and the other computer is taking it in. */
  readonly isTakenIn?: boolean;
  readonly isLost?: boolean;
}

/** A file with a chat that is on its way to the service. */
interface FileNow {
  readonly name: string;
  readonly sentBytes: number;
  readonly totalBytes: number;
  readonly stop: () => void;
}

/** Stands for a computer that is not linked. */
const BY_ADDRESS = '';
const READ_EVERY_MS = 2_000;
const STAYS = 'The chat stays here.';

const SMALL = { fontSize: 12 } as const;

const share = (sentBytes: number, totalBytes: number): string =>
  `${Math.floor((Math.min(sentBytes, totalBytes) / Math.max(1, totalBytes)) * 100)}% of ${fileSizeText(totalBytes)}`;

function howFar({ to, isWaiting, isTakenIn, isLost, sentBytes, totalBytes }: MoveNow): string {
  if (isWaiting) return `It moves to ${to} as soon as nothing runs in it.`;
  if (isTakenIn) return `All of it has gone to ${to}, which is taking it in now.`;
  const sent = sentBytes !== undefined && totalBytes !== undefined ? `: ${share(sentBytes, totalBytes)}` : '';
  return `It is on its way to ${to}${sent}.${isLost ? ' There is no connection right now. It goes on by itself when there is one again.' : ''}`;
}

export function ChatMove({ client, call, isConnected, session, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly session: Pick<SessionRecord, 'id' | 'status'>;
  readonly onNotify: Notify;
}) {
  const { id: sessionId, status } = session;
  const [links, setLinks] = useState<readonly LinkedComputer[]>([]);
  const [linkId, setLinkId] = useState<string>();
  const [address, setAddress] = useState('');
  const [token, setToken] = useState('');
  const [withFiles, setWithFiles] = useState(true);
  const [moveNow, setMoveNow] = useState<MoveNow>();
  const [fileNow, setFileNow] = useState<FileNow>();
  const wasKept = useRef(false);
  const { readings, read } = useReadings(client);
  const { run } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setLinks([]);
    setLinkId(undefined);
    setToken('');
    setMoveNow(undefined);
  });
  const { act: actWithFile, isBusy: isTakingIn } = useAct(client, onNotify, () => setFileNow(undefined));
  const isOnTheWay = moveNow !== undefined || isBusy;

  const loadLinks = (why?: WhyRead): Promise<void> => read<{ readonly links: readonly LinkedComputer[] }>(
    'links', 'peers.listLinks', {}, (answer) => setLinks(answer.links.filter(({ enabled }) => enabled)), why,
  );
  const loadMove = (): Promise<void> => read<{ readonly value: Readonly<Record<string, MoveNow>> | null }>(
    'move', 'settings.get', { key: 'handoff.waiting' }, ({ value }) => setMoveNow(value?.[sessionId]),
  );
  useEffect(() => {
    if (isConnected) void loadLinks();
  }, [client, isConnected]);
  useEffect(() => {
    if (!isConnected) return undefined;
    void loadMove();
    if (!isOnTheWay) return undefined;
    const timer = setInterval(() => void loadMove(), READ_EVERY_MS);
    return () => clearInterval(timer);
  }, [client, isConnected, sessionId, status, isOnTheWay]);

  // As long as nothing is chosen, the first linked computer is.
  const chosen = links.find(({ id }) => id === linkId) ?? (linkId === undefined ? links[0] : undefined);
  const isReady = chosen !== undefined || (address.trim() !== '' && token.trim() !== '');
  const move = async (): Promise<void> => {
    const emptied = emptiedSince();
    wasKept.current = false;
    const isMoved = await act(async () => {
      try {
        const { waiting, warnings = [] } = await call('session.handoff', {
          sessionId,
          ...(chosen ? { peerId: chosen.id } : { targetUrl: address.trim() }),
          ...(token.trim() ? { targetBearerToken: token.trim() } : {}),
          includeDiff: withFiles,
          includeGit: withFiles,
          version: 2,
        }) as { readonly waiting?: boolean; readonly warnings?: readonly string[] };
        return waiting ? 'The chat moves as soon as nothing runs in it.' : ['The chat moved.', ...warnings].join(' ');
      } catch (err) {
        if (wasKept.current) return STAYS;
        throw err;
      }
    });
    void loadMove();
    if (isMoved) setToken(emptied(token));
  };
  const stay = async (): Promise<void> => {
    wasKept.current = true;
    await run(() => call('session.handoff', { sessionId, stay: true }), (answer) => {
      const { ok } = answer as { readonly ok: boolean };
      wasKept.current = ok;
      if (!ok) onNotify('It is there already.', 'info');
      else if (!isBusy) onNotify(STAYS, 'success');
    });
    void loadMove();
  };
  const takeIn = (picked: File): Promise<boolean> => actWithFile(async () => {
    if (!client) throw new Error('There is no connection to GoodVibes.');
    const file = fileAtHand(picked);
    const stopper = new AbortController();
    const show = (sentBytes: number): void => setFileNow({ name: file.name, sentBytes, totalBytes: file.sizeBytes, stop: () => stopper.abort() });
    show(0);
    try {
      await takeInChat(client, call, { ...file, id: `${picked.lastModified}:${file.sizeBytes}:${file.name}`.slice(0, 256) }, { onBytes: show, signal: stopper.signal });
      return 'The chat is here now, in the list of your chats.';
    } catch (err) {
      if (stopper.signal.aborted) return `"${file.name}" was not taken in.`;
      throw err;
    } finally {
      setFileNow(undefined);
    }
  });

  return (
    <div className="gv-dest-stack" data-testid="chat-move">
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong className="gv-row"><ArrowRightLeft size={13} /> Move this chat to another computer</strong>
        <div className="gv-muted" style={SMALL}>GoodVibes has to run there. The chat goes on there, and here it can only be read.</div>
        {!readings['links']?.isOff && <ReadingLine reading={readings['links']} what="Your linked computers" onLoad={() => void loadLinks({ isByPerson: true })} />}
        {(readings['links']?.isOff || isRead(readings['links'])) && links.length === 0 && (
          <div className="gv-muted" style={SMALL}>No computer is linked. You can link one in Places, under Machines, Linked Computers, or give its address here.</div>
        )}
        {links.length > 0 && (
          <Field label="Where to">
            <select className="gv-select" value={chosen?.id ?? BY_ADDRESS} onChange={(event) => setLinkId(event.target.value)}>
              {links.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              <option value={BY_ADDRESS}>A computer that isn&apos;t linked</option>
            </select>
          </Field>
        )}
        {!chosen && (
          <Field label="Its address">
            <input {...AS_TYPED} className="gv-input" placeholder="https://laptop.example:4878" value={address} onChange={(event) => setAddress(event.target.value)} />
          </Field>
        )}
        <Field label="Token of that computer" help={chosen ? 'Only when none is stored here yet.' : undefined}>
          <SecretInput className="gv-input gv-mono" autoComplete="new-password" value={token} onText={setToken} />
        </Field>
        <label className="gv-check-label">
          <input type="checkbox" checked={withFiles} onChange={(event) => setWithFiles(event.target.checked)} />
          With its branch and the changed files
        </label>
        <span>
          <button type="button" className="gv-btn gv-btn-accent" disabled={!isConnected || !isReady || isOnTheWay || status === 'closed'} onClick={() => void move()}>
            <ArrowRightLeft size={12} /> {isBusy ? 'Moving…' : 'Move it'}
          </button>
        </span>
        {moveNow !== undefined && (
          <div className="gv-row-wrap" role="status" style={SMALL}>
            <span>{howFar(moveNow)}</span>
            <button type="button" className="gv-btn" disabled={!isConnected} onClick={() => void stay()}>Keep it here</button>
          </div>
        )}
      </div>
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong>Take in a chat from a file</strong>
        <div className="gv-muted" style={SMALL}>For a chat that another GoodVibes gave out as a JSON file.</div>
        <input
          type="file"
          accept="application/json,.json"
          aria-label="File with the chat"
          disabled={!isConnected || isTakingIn}
          onChange={(event) => {
            const input = event.target;
            const file = input.files?.[0];
            if (file) void takeIn(file).finally(() => { input.value = ''; });
          }}
        />
        {fileNow && (
          <div className="gv-row-wrap" role="status" style={SMALL}>
            <span>Taking in {fileNow.name}: {share(fileNow.sentBytes, fileNow.totalBytes)}</span>
            <button type="button" className="gv-icon-btn" aria-label={`Stop taking in ${fileNow.name}`} title="Stop" onClick={fileNow.stop}>
              <Square size={11} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
