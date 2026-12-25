/** Adding an account of an outside program, or another ACP agent. */
import { useEffect, useState, type FormEvent } from 'react';
import {
  addProgramAccount,
  addPublicAgent,
  addTypedAgent,
  loadPublicAgents,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import {
  FIRST_ACCOUNT,
  PROGRAM_NAMES,
  programKey,
  programSetupAction,
  type AccountRef,
  type ProgramAccountSettings,
  type PublicAgent,
} from '@goodvibes/contracts/programs';
import { draftChange, draftProblems, EMPTY_DRAFT, type AccountDraft } from '../lib/account-draft.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';
import { AccountFields, AccountNameFields, AccountVariables, type AccountFormProps } from './ProgramAccountForm.tsx';
import { ProgramSetupLine, useProgramSetups } from './ProgramSetup.tsx';
import { programCallOf, SignInDialogFrame } from './ProgramSignIn.tsx';

type Notify = (message: string, tone?: 'info' | 'success' | 'error') => void;
const MOST_AGENTS = 40;

function blankAccount({ driverId, acpAgentId }: AccountRef): ProgramAccountSettings {
  return {
    driverId,
    ...(acpAgentId ? { acpAgentId } : {}),
    id: 'new',
    name: '',
    isOn: true,
    fields: {},
    storedFields: [],
    variables: [],
    models: {},
    running: 0,
  };
}

function NewAccount(props: {
  readonly client: GoodVibesClient;
  readonly program: ProgramAccountSettings;
  readonly accounts: readonly ProgramAccountSettings[];
  readonly draft: AccountDraft;
  readonly onDraft: (draft: AccountDraft) => void;
  readonly onNotify: Notify;
  readonly onBack: () => void;
  readonly onAdded: (account: ProgramAccountSettings) => void;
}) {
  const { client, program, accounts, draft, onDraft, onNotify } = props;
  const [isAdding, setAdding] = useState(false);
  const call = programCallOf(client);
  const account = blankAccount(program);
  const change = draftChange(account, draft);
  const problems = draftProblems(account, draft, accounts);
  const setups = useProgramSetups({
    client,
    isShown: program.driverId !== 'acp',
    driverId: program.driverId,
    callWithStepUp: call,
    onNotify,
    onError: (err) => { if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error'); },
    onChanged: () => {},
  });
  const setup = setups.of(program.driverId);
  const add = async (): Promise<void> => {
    if (!change?.name) return;
    setAdding(true);
    try {
      props.onAdded(await addProgramAccount(call, program, change));
    } catch (err) {
      setAdding(false);
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const form: AccountFormProps = { account, draft, problems, onChange: onDraft };
  return (
    <>
      {setup && (programSetupAction(setup) === 'install' || setup.job) && (
        <div className="gv-card"><ProgramSetupLine setup={setup} setups={setups} /></div>
      )}
      <div className="gv-card"><strong>{program.driverId === 'acp' ? program.name : PROGRAM_NAMES[program.driverId]}</strong><AccountNameFields {...form} /></div>
      <div className="gv-card"><strong>Settings</strong><AccountFields {...form} /></div>
      <div className="gv-card"><strong>Environment variables</strong><AccountVariables {...form} /></div>
      <div className="gv-row-between">
        <button type="button" className="gv-btn" onClick={props.onBack}>Back</button>
        <button type="button" className="gv-btn gv-btn-accent" disabled={isAdding || !change?.name || problems.hasAny} onClick={() => void add()}>
          {isAdding ? 'Adding…' : 'Add account'}
        </button>
      </div>
    </>
  );
}

function NewAgent(props: {
  readonly client: GoodVibesClient;
  readonly known: ReadonlySet<string>;
  readonly onNotify: Notify;
  readonly onTyped: (isTyped: boolean) => void;
  readonly onBack: () => void;
  readonly onAdded: (agentId: string) => void;
}) {
  const { client, known, onNotify } = props;
  const call = programCallOf(client);
  const [agents, setAgents] = useState<readonly PublicAgent[]>();
  const [problem, setProblem] = useState<string>();
  const [search, setSearch] = useState('');
  const [typed, setTyped] = useState({ name: '', command: '', args: '' });
  const [isAdding, setAdding] = useState(false);

  useEffect(() => {
    let isCurrent = true;
    loadPublicAgents(programCallOf(client)).then(
      (read) => { if (isCurrent) setAgents(read); },
      (err: unknown) => { if (isCurrent) setProblem(`The public list cannot be read. ${errMsg(err)}`); },
    );
    return () => { isCurrent = false; };
  }, [client]);

  const attempt = async (add: () => Promise<string>): Promise<void> => {
    setAdding(true);
    try {
      props.onAdded(await add());
    } catch (err) {
      setAdding(false);
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const type = (next: Partial<typeof typed>): void => {
    const now = { ...typed, ...next };
    setTyped(now);
    props.onTyped(Object.values(now).some((text) => text.trim() !== ''));
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void attempt(() => addTypedAgent(call, typed, known));
  };
  const needle = search.trim().toLowerCase();
  const found = (agents ?? []).filter(({ id, name, description }) => !needle || `${id} ${name} ${description ?? ''}`.toLowerCase().includes(needle));
  return (
    <>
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
        <div className="gv-row-between">
          <button type="button" className="gv-btn" onClick={props.onBack}>Back</button>
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isAdding || !typed.name.trim() || !typed.command.trim()}>Add agent</button>
        </div>
      </form>
    </>
  );
}

export function AddProgramAccount(props: {
  readonly client: GoodVibesClient;
  readonly accounts: readonly ProgramAccountSettings[];
  readonly onNotify: Notify;
  readonly onAdded: (account: AccountRef) => void;
  readonly onClose: () => void;
}) {
  const { client, accounts, onNotify, onAdded, onClose } = props;
  const [program, setProgram] = useState<ProgramAccountSettings | 'agent'>();
  const [draft, setDraft] = useState<AccountDraft>(EMPTY_DRAFT);
  const [isAgentTyped, setAgentTyped] = useState(false);
  const [leavingTo, setLeavingTo] = useState<'list' | 'settings'>();
  const programs = accounts.filter(({ id }) => id === FIRST_ACCOUNT);
  const isTyped = program === 'agent' ? isAgentTyped : program !== undefined && draftChange(blankAccount(program), draft) !== undefined;
  const leave = (to: 'list' | 'settings'): void => {
    if (to === 'settings') onClose();
    setProgram(undefined);
    setDraft(EMPTY_DRAFT);
    setAgentTyped(false);
    setLeavingTo(undefined);
  };
  const ask = (to: 'list' | 'settings') => (): void => { if (isTyped) setLeavingTo(to); else leave(to); };
  return (
    <SignInDialogFrame title="Add an account" onClose={ask('settings')}>
      {program === undefined && (
        <>
          <span className="gv-muted" style={{ fontSize: 12 }}>
            Another account of a program has its own sign-in, limits and settings.
          </span>
          {programs.map((first) => (
            <button key={programKey(first.driverId, first.acpAgentId)} type="button" className="gv-nav-item" onClick={() => setProgram(first)}>
              <span className="gv-truncate">{first.driverId === 'acp' ? first.name : PROGRAM_NAMES[first.driverId]}</span>
            </button>
          ))}
          <button type="button" className="gv-nav-item" onClick={() => setProgram('agent')}>
            <span className="gv-truncate">Another ACP agent…</span>
          </button>
        </>
      )}
      {program === 'agent' && (
        <NewAgent
          client={client}
          known={new Set(accounts.flatMap(({ acpAgentId }) => acpAgentId ?? []))}
          onNotify={onNotify}
          onTyped={setAgentTyped}
          onBack={ask('list')}
          onAdded={(acpAgentId) => onAdded({ driverId: 'acp', acpAgentId, id: FIRST_ACCOUNT })}
        />
      )}
      {program !== undefined && program !== 'agent' && (
        <NewAccount
          client={client}
          program={program}
          accounts={accounts}
          draft={draft}
          onDraft={setDraft}
          onNotify={onNotify}
          onBack={ask('list')}
          onAdded={onAdded}
        />
      )}
      <ConfirmDialog
        open={leavingTo !== undefined}
        title="Leave without adding it?"
        message="What you typed is not kept."
        confirmLabel="Leave"
        danger
        onCancel={() => setLeavingTo(undefined)}
        onConfirm={() => { if (leavingTo) leave(leavingTo); }}
      />
    </SignInDialogFrame>
  );
}
