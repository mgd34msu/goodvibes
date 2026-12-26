/** Adding an ACP agent, from the public list or by its command. */
import { useEffect, useState, type FormEvent } from 'react';
import { addPublicAgent, addTypedAgent, loadPublicAgents, whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { PublicAgent } from '@goodvibes/contracts/programs';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';
import { programCallOf, SignInDialogFrame } from './ProgramSignIn.tsx';

const MOST_AGENTS = 40;

export function AddAgent(props: {
  readonly client: GoodVibesClient;
  /** The ids of the agents that are there already. */
  readonly known: ReadonlySet<string>;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onAdded: (agentId: string) => void;
  readonly onClose: () => void;
}) {
  const { client, known, onNotify, onAdded, onClose } = props;
  const call = programCallOf(client);
  const [agents, setAgents] = useState<readonly PublicAgent[]>();
  const [problem, setProblem] = useState<string>();
  const [search, setSearch] = useState('');
  const [typed, setTyped] = useState({ name: '', command: '', args: '' });
  const [isAdding, setAdding] = useState(false);
  const [isLeaving, setLeaving] = useState(false);

  useEffect(() => {
    let isCurrent = true;
    loadPublicAgents(programCallOf(client)).then(
      (read) => { if (isCurrent) setAgents(read); },
      (err: unknown) => { if (isCurrent) setProblem(whyNotDone('The public list could not be read', errMsg(err))); },
    );
    return () => { isCurrent = false; };
  }, [client]);

  const attempt = async (add: () => Promise<string>): Promise<void> => {
    setAdding(true);
    try {
      onAdded(await add());
    } catch (err) {
      setAdding(false);
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const type = (next: Partial<typeof typed>): void => setTyped({ ...typed, ...next });
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void attempt(() => addTypedAgent(call, typed, known));
  };
  const close = (): void => {
    if (Object.values(typed).some((text) => text.trim() !== '')) setLeaving(true);
    else onClose();
  };
  const needle = search.trim().toLowerCase();
  const found = (agents ?? []).filter(({ id, name, description }) => !needle || `${id} ${name} ${description ?? ''}`.toLowerCase().includes(needle));
  return (
    <SignInDialogFrame title="Add an ACP agent" onClose={close}>
      <div className="gv-card">
        <strong>From the public list of ACP agents</strong>
        <input className="gv-input" aria-label="Search the agents" placeholder="Search the agents" value={search} onChange={(event) => setSearch(event.target.value)} />
        {!agents && !problem && <span className="gv-muted">Reading the list…</span>}
        {problem && <span role="status" style={{ color: 'var(--warn)', fontSize: 12 }}>{problem}</span>}
        {found.slice(0, MOST_AGENTS).map(({ id, name, description, command, note }) => (
          <div key={id} className="gv-row-between" style={{ gap: 8 }}>
            <span style={{ minWidth: 0 }}>
              <strong>{name}</strong>
              {description && <div className="gv-muted" style={{ fontSize: 12 }}>{description}</div>}
              {(command ?? note) && <div className="gv-muted gv-mono" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{command ?? note}</div>}
            </span>
            {known.has(id)
              ? <span className="gv-pill">added</span>
              : command && <button type="button" className="gv-btn" disabled={isAdding} onClick={() => void attempt(() => addPublicAgent(call, id))}>Add</button>}
          </div>
        ))}
        {found.length > MOST_AGENTS && <span className="gv-muted" style={{ fontSize: 12 }}>{found.length - MOST_AGENTS} more. Search to see them.</span>}
        {agents && found.length === 0 && <span className="gv-muted" style={{ fontSize: 12 }}>No agent fits this search.</span>}
      </div>
      <form className="gv-card" onSubmit={submit}>
        <strong>By its command</strong>
        <input className="gv-input" aria-label="Name of the agent" placeholder="Name" value={typed.name} onChange={(event) => type({ name: event.target.value })} />
        <input className="gv-input gv-mono" aria-label="Command of the agent" placeholder="Command or path" autoCapitalize="off" spellCheck={false} value={typed.command} onChange={(event) => type({ command: event.target.value })} />
        <textarea className="gv-input gv-mono" rows={3} aria-label="Arguments of the agent, one per line" placeholder="Arguments, one per line" autoCapitalize="off" spellCheck={false} value={typed.args} onChange={(event) => type({ args: event.target.value })} />
        <div className="gv-row">
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isAdding || !typed.name.trim() || !typed.command.trim()}>Add agent</button>
        </div>
      </form>
      <ConfirmDialog
        open={isLeaving}
        title="Leave without adding it?"
        message="What you typed is not kept."
        confirmLabel="Leave"
        danger
        onCancel={() => setLeaving(false)}
        onConfirm={onClose}
      />
    </SignInDialogFrame>
  );
}
