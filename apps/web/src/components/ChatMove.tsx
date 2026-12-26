/** Moving a chat to GoodVibes on another computer, saving it as a file and taking in one from there. */
import { useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Download, Square } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  HANDOVER_WORDS as WORDS,
  howFarMoved,
  howFarOfFile,
  keepChatHere,
  moveChat,
  MOVES_SETTING,
  type ChatFileNow,
  type MoveNow,
  type MovesNow,
} from '@goodvibes/client-runtime/chat-handover';
import type { SessionRecord } from '@goodvibes/contracts';
import { saveChatFile, takeInChatFile, useChatFile } from '../lib/chat-files.ts';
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

/** Stands for a computer that is not linked. */
const BY_ADDRESS = '';
const READ_EVERY_MS = 2_000;

const SMALL = { fontSize: 12 } as const;

/** How much of a file is there, with what stops it. */
function FileLine({ file, does }: { readonly file: ChatFileNow; readonly does: 'Saving' | 'Taking in' }) {
  return (
    <div className="gv-row-wrap" role="status" style={{ ...SMALL, overflowWrap: 'anywhere' }}>
      <span>{howFarOfFile(file, does)}</span>
      <button type="button" className="gv-icon-btn" aria-label={`Stop ${does.toLowerCase()} ${file.name || 'the chat'}`} title="Stop" onClick={file.stop}>
        <Square size={11} />
      </button>
    </div>
  );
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
  const [savesFiles, setSavesFiles] = useState(true);
  const [moveNow, setMoveNow] = useState<MoveNow>();
  const saved = useChatFile(client, sessionId);
  const takenIn = useChatFile(client);
  const wasKept = useRef(false);
  const { readings, read } = useReadings(client);
  const { run } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setLinks([]);
    setLinkId(undefined);
    setToken('');
    setMoveNow(undefined);
  });
  const isOnTheWay = moveNow !== undefined || isBusy;

  const loadLinks = (why?: WhyRead): Promise<void> => read<{ readonly links: readonly LinkedComputer[] }>(
    'links', 'peers.listLinks', {}, (answer) => setLinks(answer.links.filter(({ enabled }) => enabled)), why,
  );
  const loadMove = (): Promise<void> => read<{ readonly value: MovesNow | null }>(
    'move', 'settings.get', { key: MOVES_SETTING }, ({ value }) => setMoveNow(value?.[sessionId]),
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
        return (await moveChat(call, { sessionId, to: chosen ? { linkId: chosen.id } : { address }, token, withChanges: withFiles })).said;
      } catch (err) {
        if (wasKept.current) return WORDS.stays;
        throw err;
      }
    });
    void loadMove();
    if (isMoved) setToken(emptied(token));
  };
  const stay = async (): Promise<void> => {
    wasKept.current = true;
    const isAnswered = await run(() => keepChatHere(call, sessionId), (isKept) => {
      wasKept.current = isKept;
      if (!isKept) onNotify(WORDS.isThere, 'info');
      else if (!isBusy) onNotify(WORDS.stays, 'success');
    });
    if (!isAnswered) wasKept.current = false;
    void loadMove();
  };

  return (
    <div className="gv-dest-stack" data-testid="chat-move">
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong className="gv-row"><ArrowRightLeft size={13} /> {WORDS.move}</strong>
        <div className="gv-muted" style={SMALL}>{WORDS.aboutMoving}</div>
        {!readings['links']?.isOff && <ReadingLine reading={readings['links']} what="Your linked computers" onLoad={() => void loadLinks({ isByPerson: true })} />}
        {(readings['links']?.isOff || isRead(readings['links'])) && links.length === 0 && (
          <div className="gv-muted" style={SMALL}>No computer is linked. You can link one in Places, under Machines, Linked Computers, or give its address here.</div>
        )}
        {links.length > 0 && (
          <Field label={WORDS.to}>
            <select className="gv-select" value={chosen?.id ?? BY_ADDRESS} onChange={(event) => setLinkId(event.target.value)}>
              {links.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              <option value={BY_ADDRESS}>{WORDS.notLinked}</option>
            </select>
          </Field>
        )}
        {!chosen && (
          <Field label={WORDS.address}>
            <input {...AS_TYPED} className="gv-input" placeholder={WORDS.example} value={address} onChange={(event) => setAddress(event.target.value)} />
          </Field>
        )}
        <Field label={WORDS.token} help={chosen ? WORDS.aboutToken : undefined}>
          <SecretInput className="gv-input gv-mono" autoComplete="new-password" value={token} onText={setToken} />
        </Field>
        <label className="gv-check-label">
          <input type="checkbox" checked={withFiles} onChange={(event) => setWithFiles(event.target.checked)} />
          {WORDS.withChanges}
        </label>
        <span>
          <button type="button" className="gv-btn gv-btn-accent" disabled={!isConnected || !isReady || isOnTheWay || status === 'closed'} onClick={() => void move()}>
            <ArrowRightLeft size={12} /> {isBusy ? 'Moving…' : WORDS.moveIt}
          </button>
        </span>
        {moveNow !== undefined && (
          <div className="gv-row-wrap" role="status" style={SMALL}>
            <span>{howFarMoved(moveNow)}</span>
            <button type="button" className="gv-btn" disabled={!isConnected} onClick={() => void stay()}>{WORDS.keep}</button>
          </div>
        )}
      </div>
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong className="gv-row"><Download size={13} /> {WORDS.save}</strong>
        <div className="gv-muted" style={SMALL}>{WORDS.aboutSaving}</div>
        <label className="gv-check-label">
          <input type="checkbox" checked={savesFiles} onChange={(event) => setSavesFiles(event.target.checked)} />
          {WORDS.withHistory}
        </label>
        <span>
          <button type="button" className="gv-btn" disabled={!isConnected || !client || saved?.stop !== undefined} onClick={() => { if (client) void saveChatFile(client, sessionId, savesFiles, onNotify); }}>
            <Download size={12} /> {saved?.stop ? 'Saving…' : WORDS.saveIt}
          </button>
        </span>
        {saved?.stop && <FileLine file={saved} does="Saving" />}
        {saved && !saved.stop && (
          <div style={SMALL}>
            {WORDS.leftOut}
            <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: 'anywhere' }}>
              {saved.leftOut.map((what) => <li key={what}>{what}</li>)}
            </ul>
          </div>
        )}
      </div>
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong>{WORDS.takeIn}</strong>
        <div className="gv-muted" style={SMALL}>{WORDS.aboutTakingIn}</div>
        <input
          type="file"
          aria-label="File with the chat"
          disabled={!isConnected || !client || takenIn !== undefined}
          onChange={(event) => {
            const input = event.target;
            const file = input.files?.[0];
            if (file && client) void takeInChatFile(client, call, file, onNotify).finally(() => { input.value = ''; });
          }}
        />
        {takenIn && <FileLine file={takenIn} does="Taking in" />}
      </div>
    </div>
  );
}
