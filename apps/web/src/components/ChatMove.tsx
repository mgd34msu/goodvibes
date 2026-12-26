/** Moving a chat to GoodVibes on another computer, and taking in one from there. */
import { useEffect, useState } from 'react';
import { ArrowRightLeft } from 'lucide-react';
import { takeInChat, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { isRead, useReadings, type WhyRead } from '../lib/readings.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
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

const SMALL = { fontSize: 12 } as const;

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
  const [movesTo, setMovesTo] = useState<string>();
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setLinks([]);
    setLinkId(undefined);
    setToken('');
    setMovesTo(undefined);
  });
  const isOff = isBusy || !isConnected;

  const loadLinks = (why?: WhyRead): Promise<void> => read<{ readonly links: readonly LinkedComputer[] }>(
    'links', 'peers.listLinks', {}, (answer) => setLinks(answer.links.filter(({ enabled }) => enabled)), why,
  );
  const loadWaiting = (): Promise<void> => read<{ readonly value: Readonly<Record<string, { readonly to: string }>> | null }>(
    'waiting', 'settings.get', { key: 'handoff.waiting' }, ({ value }) => setMovesTo(value?.[sessionId]?.to),
  );
  useEffect(() => {
    if (isConnected) void loadLinks();
  }, [client, isConnected]);
  useEffect(() => {
    if (isConnected) void loadWaiting();
  }, [client, isConnected, sessionId, status]);

  // As long as nothing is chosen, the first linked computer is.
  const chosen = links.find(({ id }) => id === linkId) ?? (linkId === undefined ? links[0] : undefined);
  const isReady = chosen !== undefined || (address.trim() !== '' && token.trim() !== '');
  const move = async (): Promise<void> => {
    const emptied = emptiedSince();
    const isMoved = await act(async () => {
      const { waiting, warnings = [] } = await call('session.handoff', {
        sessionId,
        ...(chosen ? { peerId: chosen.id } : { targetUrl: address.trim() }),
        ...(token.trim() ? { targetBearerToken: token.trim() } : {}),
        includeDiff: withFiles,
        includeGit: withFiles,
        version: 2,
      }) as { readonly waiting?: boolean; readonly warnings?: readonly string[] };
      return waiting ? 'The chat moves as soon as nothing runs in it.' : ['The chat moved.', ...warnings].join(' ');
    });
    void loadWaiting();
    if (isMoved) setToken(emptied(token));
  };
  const stay = (): Promise<boolean> => act(async () => {
    const { ok } = await call('session.handoff', { sessionId, stay: true }) as { readonly ok: boolean };
    void loadWaiting();
    return ok ? 'The chat stays here.' : 'It is on its way already.';
  });
  const takeIn = (file: File): Promise<boolean> => act(async () => {
    await takeInChat(call, await file.text());
    return 'The chat is here now, in the list of your chats.';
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
          <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !isReady || movesTo !== undefined || status === 'closed'} onClick={() => void move()}>
            <ArrowRightLeft size={12} /> {isBusy ? 'Moving…' : 'Move it'}
          </button>
        </span>
        {movesTo !== undefined && (
          <div className="gv-row-wrap" role="status" style={SMALL}>
            <span>It moves to {movesTo} as soon as nothing runs in it.</span>
            <button type="button" className="gv-btn" disabled={isOff} onClick={() => void stay()}>Keep it here</button>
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
          disabled={isOff}
          onChange={(event) => {
            const input = event.target;
            const file = input.files?.[0];
            if (file) void takeIn(file).finally(() => { input.value = ''; });
          }}
        />
      </div>
    </div>
  );
}
