/** Commands on the SSH hosts: a line to start one, and all that run or have ended, each with what it writes, as it comes. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  showSshRun,
  sshOutputMissing,
  sshRunState,
  startSshCommand,
  stopSshCommand,
  wholeSshOutput,
  type GoodVibesClient,
  type SshRunWindow,
} from '@goodvibes/client-runtime';
import type { SshHostKey, SshRun } from '@goodvibes/contracts/ssh-runs';
import { AnsiText } from '../lib/ansi-renderer.tsx';
import { usePlaceState } from '../lib/page-place.ts';
import { saveFile } from '../lib/save-file.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { SshHostKeyNote } from './SshHostKeyNote.tsx';

/** The end of what a command writes, while it runs and afterwards. */
function RunOutput({ client, isConnected, run, onSave, onProblem }: {
  readonly client: GoodVibesClient;
  readonly isConnected: boolean;
  readonly run: SshRun;
  readonly onSave: () => void;
  readonly onProblem: (err: unknown) => void;
}) {
  const [shown, setShown] = useState<SshRunWindow>();
  const box = useRef<HTMLPreElement>(null);
  /** Until somebody scrolls up, the newest line stays in sight. */
  const isAtEnd = useRef(true);
  const { id } = run;

  useEffect(() => {
    if (!isConnected) return;
    const leave = new AbortController();
    isAtEnd.current = true;
    showSshRun(client, id, setShown, () => isAtEnd.current, leave.signal).catch((err: unknown) => { if (!leave.signal.aborted) onProblem(err); });
    return () => leave.abort();
  }, [client, isConnected, id]);
  useLayoutEffect(() => {
    if (box.current && isAtEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown]);

  if (!shown) return null;
  const missing = sshOutputMissing(run);
  return (
    <>
      {shown.text === ''
        ? <div className="gv-muted" style={{ fontSize: 12 }}>{run.state === 'ended' ? 'It has written nothing.' : 'It has written nothing yet.'}</div>
        : (
          <pre
            ref={box}
            className="gv-code"
            style={{ maxHeight: '50vh', overflow: 'auto', overflowWrap: 'anywhere' }}
            tabIndex={0}
            aria-label={`Output of ${run.command}`}
            onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => { isAtEnd.current = scrollHeight - scrollTop - clientHeight < 8; }}
          >
            <AnsiText text={shown.text} />
          </pre>
        )}
      {shown.text !== '' && (
        <div className="gv-row-between gv-muted" style={{ fontSize: 12 }}>
          <span>{[shown.isWhole ? undefined : 'This is the end of it.', missing].filter(Boolean).join(' ')}</span>
          <button type="button" className="gv-btn" onClick={onSave}>Save the whole output</button>
        </div>
      )}
    </>
  );
}

export function SshCommands({ client, isConnected, hosts, runs, onTrustAndRun, onForgetKey, onNotify }: {
  readonly client: GoodVibesClient;
  readonly isConnected: boolean;
  readonly hosts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly runs: readonly SshRun[];
  /** Hands over the command that runs now; the agent runs its own again itself. */
  readonly onTrustAndRun: (run: SshRun, hostKey: SshHostKey, use: (next: SshRun | undefined) => void) => Promise<unknown>;
  readonly onForgetKey: (hostId: string, hostKey: SshHostKey) => Promise<unknown>;
  readonly onNotify: Notify;
}) {
  const [now, setNow] = useState(Date.now);
  const [hostId, setHostId] = usePlaceState('typed.ssh.host', '');
  const [command, setCommand] = useState('');
  const [isStarting, setIsStarting] = useState(false);
  /** The command whose output is shown. Until somebody chooses, it is the newest. */
  const [open, setOpen] = usePlaceState<string | undefined>('ssh.open', undefined);
  const { run: ask, tellError } = useClientCalls(client, onNotify, () => {
    setOpen(undefined);
    setCommand('');
  });
  // A command that was typed for a host that is removed meanwhile, here or in another window, must not go to the next one
  const host = hosts.find(({ id }) => id === hostId) ?? (command === '' ? hosts[0] : undefined);

  useLayoutEffect(() => {
    setNow(Date.now());
    setOpen((before) => before ?? runs[0]?.id);
  }, [runs]);
  const isAnyRunning = runs.some(({ state }) => state !== 'ended');
  useEffect(() => {
    if (!isAnyRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isAnyRunning]);

  const start = async (): Promise<void> => {
    if (!host || !command.trim() || isStarting) return;
    setIsStarting(true);
    const emptied = emptiedSince();
    await ask((c) => startSshCommand(c, host.id, command), ({ id }) => {
      setCommand(emptied(command));
      setOpen(id);
    });
    setIsStarting(false);
  };

  return (
    <>
      {hosts.length > 0 && (
        <form className="gv-row" onSubmit={(event) => { event.preventDefault(); void start(); }}>
          <select className="gv-select" aria-label="SSH host for the command" value={host?.id ?? ''} onChange={(e) => setHostId(e.target.value)}>
            {!host && <option value="">Choose a host</option>}
            {hosts.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
          <input
            className="gv-input gv-mono"
            style={{ flex: 1 }}
            aria-label="Command for the SSH host"
            placeholder="uptime"
            value={command}
            onChange={(e) => {
              // It stays with this host when another one comes first in the list
              if (host) setHostId(host.id);
              setCommand(e.target.value);
            }}
          />
          <button type="submit" className="gv-btn" disabled={!host || isStarting || !command.trim()}>Run</button>
        </form>
      )}
      {hosts.length > 0 && !host && <div className="gv-muted" role="status" style={{ fontSize: 12 }}>The host this command was for was removed.</div>}
      {runs.map((run) => {
        const { hostKey } = run;
        const isOpen = run.id === open;
        return (
          <div key={run.id} data-row={run.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="gv-row-between">
              <div style={{ minWidth: 0, fontSize: 12 }}>
                <div className="gv-mono gv-truncate" title={run.command}>{run.command}</div>
                <div className="gv-muted" style={{ overflowWrap: 'anywhere' }}>
                  {run.host}{run.sessionId === undefined ? '' : ' · started by the agent'} · {hostKey ? 'Nothing was run.' : sshRunState(run, now)}
                </div>
              </div>
              <div className="gv-row">
                <button type="button" className="gv-btn" aria-expanded={isOpen} aria-label={`${isOpen ? 'Hide' : 'Show'} the output of ${run.command}`} onClick={() => setOpen(isOpen ? '' : run.id)}>
                  {isOpen ? 'Hide' : 'Show'}
                </button>
                {run.state === 'ended'
                  ? (
                    <button type="button" className="gv-icon-btn" aria-label={`Remove ${run.command} from the list`} onClick={() => void ask((c) => c.call('ssh.forget', { runId: run.id }))}>
                      <Trash2 size={12} />
                    </button>
                  )
                  : <button type="button" className="gv-btn" aria-label={`Stop ${run.command}`} disabled={run.state === 'stopping'} onClick={() => void ask((c) => stopSshCommand(c, run.id))}>Stop</button>}
              </div>
            </div>
            {hostKey && (
              <SshHostKeyNote
                host={run.host}
                hostKey={hostKey}
                trustLabel={run.sessionId === undefined ? 'Trust this key and run it' : 'Trust this key'}
                onTrust={() => onTrustAndRun(run, hostKey, (next) => {
                  if (next) setOpen(next.id);
                  else onNotify(`${run.host} is known by this key now, and the agent can run its command again`, 'success');
                })}
                onForget={() => onForgetKey(run.hostId, hostKey)}
              />
            )}
            {isOpen && !hostKey && (
              <RunOutput
                client={client}
                isConnected={isConnected}
                run={run}
                onSave={() => void ask((c) => wholeSshOutput(c, run.id), (pieces) => saveFile(`${run.id}.txt`, new Blob(pieces, { type: 'text/plain' }), onNotify))}
                onProblem={tellError}
              />
            )}
          </div>
        );
      })}
    </>
  );
}
