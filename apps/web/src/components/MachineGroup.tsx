/** The user's machines as a group: which there are, how they reach each other, and letting one in, connecting it or taking it out. */
import { useEffect, useState, type ReactNode } from 'react';
import { Server } from 'lucide-react';
import { typedSecret } from '@goodvibes/contracts';
import {
  ABOUT_ACCESS_TOKEN,
  aboutAnswer,
  aboutNoGroup,
  aboutOlder,
  aboutOlderMember,
  aboutOlderNewMachine,
  aboutRemovingMachine,
  answerRequest,
  changeTakesWork,
  clockOffLine,
  connectMachine,
  createMachineGroup,
  disconnectedThereLine,
  disconnectMachine,
  enterByHand,
  enteredByHand,
  joinGroupOf,
  joinWithAnswer,
  leaveMachineGroup,
  letMachineIn,
  letOthersReach,
  MACHINE_GROUP_MODULE,
  MACHINE_GROUP_WORDS as WORDS,
  machineLine,
  makeNewJoinKey,
  projectsOf,
  readGroupOfAnother,
  readMachines,
  removeEnteredByHand,
  removeMachine,
  renameMachine,
  renameMachineGroup,
  requestToJoin,
  stopBeingReachable,
  storeAccessToken,
  tokenFieldOf,
  tokenLine,
  turnOnMachine,
  typedPort,
  unreachableLine,
  wakeOf,
  whyNotDone,
  worksHereLine,
  type GoodVibesClient,
  type GroupMachine,
  type MachineGroup as Group,
  type Machines,
  type ProgramRpcCall,
  type TypedComputer,
  type WorkingMachine,
} from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-state.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { useServiceNow } from '../lib/service-clock.ts';
import { isStepUpCancelledError, quietly } from '../lib/step-up-rpc.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct, type Act } from '../lib/use-action.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { AS_TYPED, Field, Form, WARNING } from './FormField.tsx';
import { RenameField } from './RenameField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SecretInput } from './SecretInput.tsx';
import { OneTimeSecret } from './OneTimeSecret.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

/** Another machine this app is connected with. */
export interface OtherMachine {
  readonly id: string;
  readonly name: string;
  readonly client: GoodVibesClient;
}

type Open = 'create' | 'join' | 'letIn' | 'byHand';

interface Asked {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly run: () => Promise<string>;
}

const SMALL = { fontSize: 12 } as const;
const LONG_TEXT = { minHeight: 72, resize: 'vertical', wordBreak: 'break-all', fontSize: 11 } as const;

const without = (dots: string): string => dots.replace('…', '');

/** What is known of the other machines' groups; `off` for one that has groups switched off, and nothing for one that has not answered yet. */
function useOtherGroups(others: readonly OtherMachine[]): { readonly groups: ReadonlyMap<string, Group | 'off'>; readonly silent: ReactNode } {
  const [groups, setGroups] = useState<ReadonlyMap<string, Group | 'off'>>(new Map());
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
  const [tries, setTries] = useState(0);
  const ids = others.map(({ id }) => id).join();
  useEffect(() => {
    let isLeft = false;
    setProblems(new Map());
    for (const { id, client } of others) {
      readGroupOfAnother(quietly(client))
        .then((group) => { if (!isLeft) setGroups((now) => new Map(now).set(id, group)); })
        .catch((err: unknown) => { if (!isLeft) setProblems((now) => new Map(now).set(id, errMsg(err))); });
    }
    return () => { isLeft = true; };
  }, [ids, tries]);
  const silent = others.map(({ id, name }) => problems.has(id) && (
    <div key={id} className="gv-row-wrap" role="alert" style={WARNING}>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{whyNotDone(`"${name}" could not be asked whether it is in a group`, problems.get(id))}</span>
      <button type="button" className="gv-btn" onClick={() => setTries((now) => now + 1)}>Try again</button>
    </div>
  ));
  return { groups, silent };
}

function JoinKeyField({ label = WORDS.joinKey, value, onText }: { readonly label?: string; readonly value: string; readonly onText: (text: string) => void }) {
  return (
    <Field label={label}>
      <SecretInput className="gv-input gv-mono" autoComplete="new-password" value={value} onText={onText} />
    </Field>
  );
}

function CreateGroup({ isOff, onCreate }: { readonly isOff: boolean; readonly onCreate: (name: string, ownKey: string) => void }) {
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const typed = name.trim();
  return (
    <Form onSubmit={() => { if (typed && !isOff) onCreate(typed, typedSecret(key)); }}>
      <Field label={WORDS.groupName}>
        <input className="gv-input" autoFocus maxLength={64} value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <JoinKeyField label="Join key of your own (if you like)" value={key} onText={setKey} />
      <span><button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !typed}>Create it</button></span>
    </Form>
  );
}

function JoinGroup({ call, others, isOff, act, onNotify, onDone }: {
  readonly call: ProgramRpcCall;
  readonly others: readonly OtherMachine[];
  readonly isOff: boolean;
  readonly act: Act;
  readonly onNotify: Notify;
  readonly onDone: () => void;
}) {
  const [key, setKey] = useState('');
  const [request, setRequest] = useState<string>();
  const [answer, setAnswer] = useState('');
  const { groups, silent } = useOtherGroups(others);
  const members = others.flatMap((other) => {
    const group = groups.get(other.id);
    return group !== undefined && group !== 'off' && group.name !== undefined ? [{ ...other, group: group.name, isOlder: group.isOlder }] : [];
  });
  const joinKey = typedSecret(key);

  const join = (work: () => Promise<string>): void => {
    void act(work).then((isDone) => { if (isDone) onDone(); });
  };
  return (
    <div className="gv-dest-stack" style={{ gap: 8 }}>
      <JoinKeyField value={key} onText={setKey} />
      {members.map(({ id, name, group, client, isOlder }) => (isOlder ? <div key={id} style={SMALL}>{aboutOlderMember(name, group)}</div> : (
        <div key={id} className="gv-row-between" style={SMALL}>
          <span>&quot;{name}&quot; is in the group &quot;{group}&quot;.</span>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={isOff || !joinKey}
            onClick={() => join(() => joinGroupOf(call, { name, call: (method, params) => client.call(method, params) }, group, joinKey))}
          >
            Join it
          </button>
        </div>
      )))}
      {silent}
      {members.length > 0 && <div className="gv-muted" style={SMALL}>For a group on a machine this app is not connected with:</div>}
      <div>
        <div className="gv-section-label">1. {WORDS.request}</div>
        {request === undefined ? (
          <button
            type="button"
            className="gv-btn"
            disabled={isOff}
            onClick={() => void act(async () => {
              setRequest(await requestToJoin(call));
              return WORDS.aboutRequest;
            })}
          >
            Show it
          </button>
        ) : (
          <>
            <div style={SMALL}>{WORDS.aboutRequest}</div>
            <OneTimeSecret text={request} onHide={() => setRequest(undefined)} onNotify={onNotify} />
          </>
        )}
      </div>
      <Form
        onSubmit={() => {
          if (!isOff && answer.trim() && joinKey) join(() => joinWithAnswer(call, answer, joinKey));
        }}
      >
        <Field label={`2. ${WORDS.typedAnswer}`}>
          <textarea {...AS_TYPED} className="gv-input gv-mono" style={LONG_TEXT} value={answer} onChange={(event) => setAnswer(event.target.value)} />
        </Field>
        <span><button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !answer.trim() || !joinKey}>Join the group</button></span>
      </Form>
    </div>
  );
}

function LetIn({ call, others, knownKey, isOff, act, onNotify, onDone }: {
  readonly call: ProgramRpcCall;
  readonly others: readonly OtherMachine[];
  /** The one that was just made and is still shown. */
  readonly knownKey: string | undefined;
  readonly isOff: boolean;
  readonly act: Act;
  readonly onNotify: Notify;
  /** One is in the group and there is nothing more to do for it. */
  readonly onDone: () => void;
}) {
  const [typedKey, setTypedKey] = useState('');
  const [request, setRequest] = useState('');
  const [made, setMade] = useState<{ readonly text: string; readonly machine: string }>();
  const { groups, silent } = useOtherGroups(others);
  const joinKey = knownKey ?? typedSecret(typedKey);
  const candidates = others.flatMap((other) => {
    const group = groups.get(other.id);
    if (group === 'off') return [{ ...other, isSwitchedOff: true, isOlder: false }];
    return group !== undefined && group.name === undefined ? [{ ...other, isSwitchedOff: false, isOlder: group.isOlder }] : [];
  });
  return (
    <div className="gv-dest-stack" style={{ gap: 8 }}>
      {knownKey === undefined && <JoinKeyField value={typedKey} onText={setTypedKey} />}
      {candidates.map(({ id, name, client, isSwitchedOff, isOlder }) => (isOlder ? <div key={id} style={SMALL}>{aboutOlderNewMachine(name)}</div> : (
        <div key={id} className="gv-row-between" style={SMALL}>
          <span>&quot;{name}&quot; is in no group yet.</span>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={isOff || !joinKey}
            onClick={() => void act(() => letMachineIn(call, { name, isSwitchedOff, call: (method, params) => client.call(method, params) }, joinKey))
              .then((isDone) => { if (isDone) onDone(); })}
          >
            Let it in
          </button>
        </div>
      )))}
      {silent}
      {candidates.length > 0 && <div className="gv-muted" style={SMALL}>For a machine this app is not connected with:</div>}
      <Form
        onSubmit={() => {
          if (isOff || !request.trim() || !joinKey) return;
          void act(async () => {
            const emptied = emptiedSince();
            const { said, ...answer } = await answerRequest(call, request, joinKey);
            setMade(answer);
            setRequest(emptied(request));
            return said;
          });
        }}
      >
        <Field label={WORDS.typedRequest} help={WORDS.whereRequest}>
          <textarea
            {...AS_TYPED}
            className="gv-input gv-mono"
            style={LONG_TEXT}
            value={request}
            onChange={(event) => {
              setMade(undefined);
              setRequest(event.target.value);
            }}
          />
        </Field>
        <span><button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !request.trim() || !joinKey}>Make the answer</button></span>
      </Form>
      {made && (
        <div>
          <div className="gv-section-label">{WORDS.answer}</div>
          <div style={SMALL}>{aboutAnswer(made.machine)}</div>
          <OneTimeSecret text={made.text} onHide={() => setMade(undefined)} onNotify={onNotify} />
        </div>
      )}
    </div>
  );
}

/** Takes minutes, so nothing else on the page waits for it. */
function WakeButton({ client, call, machine, isOff, onNotify, onDone }: {
  readonly client: GoodVibesClient | null;
  readonly call: ProgramRpcCall;
  readonly machine: GroupMachine;
  readonly isOff: boolean;
  readonly onNotify: Notify;
  readonly onDone: () => void;
}) {
  const { act, isBusy } = useAct(client, onNotify);
  return (
    <button
      type="button"
      className="gv-btn"
      disabled={isOff || isBusy}
      aria-label={`${WORDS.wake} ${machine.name}`}
      onClick={() => void act(() => turnOnMachine(call, machine)).then(onDone)}
    >
      {isBusy ? WORDS.waking : WORDS.wake}
    </button>
  );
}

function MachineRow({ machine, machines, now, worker, isOff, wake, onConnect, onDisconnect, onWork, onRename, onRemove }: {
  readonly machine: GroupMachine;
  readonly machines: Machines;
  /** On the computer of the service. */
  readonly now: number;
  readonly worker: WorkingMachine | undefined;
  readonly isOff: boolean;
  /** The button that turns it on. */
  readonly wake: ReactNode;
  /** Without an address wherever it can be reached. Settles with whether that worked. */
  readonly onConnect: (address?: string) => Promise<boolean>;
  readonly onDisconnect: () => void;
  readonly onWork: (worker: WorkingMachine) => void;
  /** Settles with whether that worked. */
  readonly onRename: (name: string) => Promise<boolean>;
  readonly onRemove: () => void;
}) {
  const [address, setAddress] = usePlaceState<string | undefined>(`typed.machines.address ${machine.id}`, undefined);
  const [newName, setNewName] = usePlaceState<string | undefined>(`typed.machines.name ${machine.id}`, undefined);
  const [areProjectsOpen, setProjectsOpen] = useState(false);
  const { name, isThis, isConnected, isDisconnected } = machine;
  const isAway = !isConnected && !isDisconnected;
  const waking = wakeOf(machines, machine);
  const projects = projectsOf(machines, machine);
  const assistant = worksHereLine(machines, machine);
  const clock = clockOffLine(machines, machine);
  const disconnected = disconnectedThereLine(machine);
  return (
    <div className="gv-dest-stack" data-row={machine.id} style={{ gap: 4 }}>
      <div className="gv-row-between" style={SMALL}>
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <strong>{name}</strong> <span className={isThis || isConnected ? 'gv-muted' : undefined}>{machineLine(machines, machine, now)}</span>
          {assistant && <span className="gv-muted">. {assistant}.</span>}
        </span>
        <span className="gv-row-wrap" style={{ justifyContent: 'flex-end' }}>
          {waking && waking.whyNot === undefined && wake}
          {projects.length > 0 && (
            <button type="button" className="gv-btn" aria-expanded={areProjectsOpen} aria-label={`Projects on ${name}`} onClick={() => setProjectsOpen((isOpen) => !isOpen)}>
              {projects.length === 1 ? '1 project' : `${projects.length} projects`}
            </button>
          )}
          {!isThis && isDisconnected && (
            <button type="button" className="gv-btn" disabled={isOff} aria-label={`Connect ${name}`} onClick={() => void onConnect()}>{WORDS.connectAgain}</button>
          )}
          {!isThis && isConnected && !isDisconnected && (
            <button type="button" className="gv-btn" disabled={isOff} aria-label={`Disconnect ${name}`} onClick={onDisconnect}>{WORDS.disconnect}</button>
          )}
          {!isThis && isAway && address === undefined && (
            <button type="button" className="gv-btn" disabled={isOff} aria-label={`Connect ${name} by address`} onClick={() => setAddress('')}>{WORDS.connect}</button>
          )}
          {newName === undefined && (
            <button type="button" className="gv-btn" disabled={isOff} aria-label={`Rename ${name}`} onClick={() => setNewName(name)}>{WORDS.rename}</button>
          )}
          {!isThis && <button type="button" className="gv-btn" disabled={isOff} aria-label={`Remove ${name} from the group`} onClick={onRemove}>{WORDS.remove}</button>}
        </span>
      </div>
      {newName !== undefined && (
        <RenameField
          of={name}
          help={WORDS.aboutName}
          typed={newName}
          isOff={isOff}
          onType={setNewName}
          onSave={() => void onRename(newName).then((isDone) => { if (isDone) setNewName(undefined); })}
        />
      )}
      {clock && <div style={SMALL}>{clock}</div>}
      {disconnected && <div style={SMALL}>{disconnected}</div>}
      {waking?.whyNot && <div className="gv-muted" style={SMALL}>{waking.whyNot}</div>}
      {areProjectsOpen && projects.length > 0 && <div className="gv-muted" style={{ ...SMALL, overflowWrap: 'anywhere' }}>{projects.join(', ')}</div>}
      {worker && (
        <label className="gv-row" style={SMALL}>
          <Switch label={`${WORDS.takesWork}: ${name}`} isOn={!worker.draining} disabled={isOff} onChange={() => onWork(worker)} />
          <span>{WORDS.takesWork}</span>
        </label>
      )}
      {address !== undefined && isAway && (
        <Form
          onSubmit={() => {
            if (isOff || !address.trim()) return;
            void onConnect(address).then((isDone) => { if (isDone) setAddress(undefined); });
          }}
        >
          <Field label={`Address of "${name}"`} help={WORDS.aboutAddress}>
            <span className="gv-row">
              <input {...AS_TYPED} className="gv-input gv-mono" style={{ flex: 1, minWidth: 0 }} autoFocus value={address} onChange={(event) => setAddress(event.target.value)} />
              <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !address.trim()}>{WORDS.connectAgain}</button>
              <button type="button" className="gv-btn" onClick={() => setAddress(undefined)}>Leave it</button>
            </span>
          </Field>
        </Form>
      )}
    </div>
  );
}

function EnteredByHand({ machine, isOff, onToken, onRemove }: {
  readonly machine: WorkingMachine;
  readonly isOff: boolean;
  /** Settles with whether that worked. */
  readonly onToken: (token: string) => Promise<boolean>;
  readonly onRemove: () => void;
}) {
  const [token, setToken] = useState<string>();
  const { id, label } = machine;
  return (
    <div className="gv-dest-stack" data-row={id} style={{ gap: 4 }}>
      <div className="gv-row-between" style={SMALL}>
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{label} <span className="gv-muted">{tokenLine(machine)}</span></span>
        <span className="gv-row-wrap" style={{ justifyContent: 'flex-end' }}>
          {token === undefined && (
            <button type="button" className="gv-btn" disabled={isOff} aria-label={tokenFieldOf(machine)} onClick={() => setToken('')}>{WORDS.accessToken}</button>
          )}
          <button type="button" className="gv-btn" disabled={isOff} aria-label={`Remove ${label} from the list`} onClick={onRemove}>Remove</button>
        </span>
      </div>
      {token !== undefined && (
        <Form
          onSubmit={() => {
            if (isOff || !token.trim()) return;
            void onToken(token).then((isDone) => { if (isDone) setToken(undefined); });
          }}
        >
          <Field label={tokenFieldOf(machine)} help={ABOUT_ACCESS_TOKEN}>
            <span className="gv-row">
              <SecretInput {...AS_TYPED} className="gv-input gv-mono" style={{ flex: 1, minWidth: 0 }} autoFocus autoComplete="new-password" value={token} onText={setToken} />
              <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !token.trim()}>Store it</button>
              <button type="button" className="gv-btn" onClick={() => setToken(undefined)}>Leave it</button>
            </span>
          </Field>
        </Form>
      )}
    </div>
  );
}

function EnterByHand({ isOff, onEnter }: { readonly isOff: boolean; readonly onEnter: (computer: TypedComputer) => void }) {
  const [name, setName] = usePlaceState('typed.machines.byHand.name', '');
  const [address, setAddress] = usePlaceState('typed.machines.byHand.address', '');
  const [abilities, setAbilities] = usePlaceState('typed.machines.byHand.abilities', '');
  const isMissing = !name.trim() || !address.trim();
  return (
    <Form onSubmit={() => { if (!isOff && !isMissing) onEnter({ name, address, abilities }); }}>
      <Field label={WORDS.itsName}>
        <input className="gv-input" autoFocus value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field label={WORDS.itsAddress} help={WORDS.aboutItsAddress}>
        <input {...AS_TYPED} className="gv-input gv-mono" value={address} onChange={(event) => setAddress(event.target.value)} />
      </Field>
      <Field label={WORDS.itsAbilities} help={WORDS.aboutItsAbilities}>
        <input {...AS_TYPED} className="gv-input" value={abilities} onChange={(event) => setAbilities(event.target.value)} />
      </Field>
      <span><button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || isMissing}>Enter it</button></span>
    </Form>
  );
}

function Reachable({ group: { reachable }, refusal, isOff, onChange }: {
  readonly group: Group;
  readonly refusal: string | undefined;
  readonly isOff: boolean;
  /** Without a port it is no longer reachable. */
  readonly onChange: (port: number | undefined) => void;
}) {
  /** Only what is being typed; the field shows the port that counts otherwise. */
  const [typed, setTyped] = useState<string>();
  const text = typed ?? String(reachable.port);
  const port = typedPort(text);
  useOnChange([reachable.port], () => setTyped(undefined));
  const problem = refusal ?? reachable.problem;
  return (
    <div className="gv-dest-stack" style={{ gap: 4 }}>
      <label className="gv-row-between">
        <span>{WORDS.reachable}</span>
        <Switch label={WORDS.reachable} isOn={reachable.isOn} disabled={isOff || (!reachable.isOn && port === undefined)} onChange={(isOn) => onChange(isOn ? port : undefined)} />
      </label>
      <div className="gv-muted" style={SMALL}>{WORDS.aboutReachable}</div>
      {problem && <div role="alert" style={WARNING}>{problem}</div>}
      <Form onSubmit={() => { if (!isOff && port !== undefined && reachable.isOn) onChange(port); }}>
        <Field label={WORDS.port}>
          <span className="gv-row">
            <input className="gv-input" style={{ width: 90 }} inputMode="numeric" value={text} onChange={(event) => setTyped(event.target.value)} />
            {reachable.isOn && port !== undefined && (port !== reachable.port || reachable.problem) && (
              <button type="submit" className="gv-btn" disabled={isOff}>{port === reachable.port ? 'Try again' : 'Use this one'}</button>
            )}
          </span>
        </Field>
      </Form>
    </div>
  );
}

export function MachineGroup({ client, call, isConnected, changes, others, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Counts up whenever a machine came, went, was connected or lost, or this one became reachable. */
  readonly changes: number | undefined;
  readonly others: readonly OtherMachine[];
  readonly onNotify: Notify;
}) {
  const [machines, setMachines] = useState<Machines>();
  const [open, setOpen] = usePlaceState<Open | undefined>('machines.open', undefined);
  const [newName, setNewName] = usePlaceState<string | undefined>('typed.machines.group', undefined);
  const [shownKey, setShownKey] = useState<string>();
  const [asked, setAsked] = useState<Asked>();
  /** Why the port that was asked for can't be used. */
  const [refusal, setRefusal] = useState<string>();
  const now = useServiceNow(client, false);
  const { readings, load } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setMachines(undefined);
    setOpen(undefined);
    setNewName(undefined);
    setShownKey(undefined);
    setAsked(undefined);
    setRefusal(undefined);
  });
  const isOff = isBusy || !isConnected;

  const read = (why: WhyRead): void => void load('group', async (from, isNewest) => {
    const now = await readMachines((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setMachines(now);
    return true;
  }, why);
  useReadingByItself(client, isConnected, changes, read);
  const isOlder = machines?.group.isOlder === true;
  useEffect(() => {
    if (!isOlder || !isConnected) return undefined;
    const timer = setInterval(() => read({}), 5_000);
    return () => clearInterval(timer);
  }, [client, isOlder, isConnected]);

  const change: Act = async (work) => {
    const isDone = await act(work);
    read({ isChanged: true });
    return isDone;
  };
  const close = (): void => setOpen(undefined);
  const toggle = (which: Open): void => setOpen((now) => (now === which ? undefined : which));
  const ask = (question: Asked): void => setAsked(question);

  const create = (name: string, ownKey: string): void => void change(async () => {
    const { joinKey, said } = await createMachineGroup(call, name, ownKey);
    setShownKey(joinKey);
    setOpen(undefined);
    return said;
  });
  const reach = (port: number | undefined): void => void change(async () => {
    setRefusal(undefined);
    if (port === undefined) return stopBeingReachable(call);
    try {
      return await letOthersReach(call, port);
    } catch (err) {
      if (!isStepUpCancelledError(err)) setRefusal(errMsg(err));
      throw err;
    }
  });

  if (readings['group']?.isOff) {
    return (
      <ModuleOffNotice client={client} call={call} moduleId={MACHINE_GROUP_MODULE} onOn={() => read({ isByPerson: true })} onError={tellError}>
        Working with a group of your machines is switched off.
      </ModuleOffNotice>
    );
  }
  const group = machines?.group;
  const isInGroup = group?.name !== undefined;
  const strangers = machines ? enteredByHand(machines) : [];
  const unreachable = machines && unreachableLine(machines);
  const keyShown = shownKey !== undefined && (
    <div className="gv-dest-stack" style={{ gap: 4 }}>
      <div style={SMALL}>{WORDS.shownKey}</div>
      <OneTimeSecret text={shownKey} onHide={() => setShownKey(undefined)} onNotify={onNotify} />
    </div>
  );
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 10 }} data-testid="machine-group">
      <strong className="gv-row"><Server size={13} /> {isInGroup ? `Your group "${group.name}"` : 'A group of your machines'}</strong>
      <div className="gv-muted" style={SMALL}>{WORDS.about}</div>
      <LoadStatusLine reading={readings['group']} what="The machines of your group" onLoad={() => read({ isByPerson: true })} />
      {group && !isInGroup && (
        <>
          <div style={SMALL}>{aboutNoGroup(group)}</div>
          <div className="gv-row-wrap">
            <button type="button" className="gv-btn" aria-expanded={open === 'create'} onClick={() => toggle('create')}>{WORDS.create}</button>
            {!isOlder && <button type="button" className="gv-btn" aria-expanded={open === 'join'} onClick={() => toggle('join')}>{WORDS.join}</button>}
          </div>
          {open === 'create' && <CreateGroup isOff={isOff} onCreate={create} />}
          {open === 'join' && !isOlder && <JoinGroup call={call} others={others} isOff={isOff} act={change} onNotify={onNotify} onDone={close} />}
        </>
      )}
      {machines && group && isInGroup && (
        <>
          {keyShown}
          {group.machines.map((machine) => (
            <MachineRow
              key={machine.id}
              machine={machine}
              machines={machines}
              now={now}
              worker={machines.workers.find(({ id }) => id === machine.id)}
              isOff={isOff}
              wake={<WakeButton client={client} call={call} machine={machine} isOff={!isConnected} onNotify={onNotify} onDone={() => read({ isChanged: true })} />}
              onConnect={(address) => change(() => connectMachine(call, machine, address))}
              onDisconnect={() => void change(() => disconnectMachine(call, machine))}
              onWork={(worker) => void change(() => changeTakesWork(call, worker, machine.name))}
              onRename={(name) => change(() => renameMachine(call, machine, name))}
              onRemove={() => ask({
                title: 'Remove This Machine From the Group?',
                message: aboutRemovingMachine(machine.name),
                confirmLabel: 'Remove',
                run: () => removeMachine(call, machine),
              })}
            />
          ))}
          {unreachable && <div role="alert" style={WARNING}>{unreachable}</div>}
          <Reachable group={group} refusal={refusal} isOff={isOff} onChange={reach} />
          <div className="gv-row-wrap">
            {!isOlder && <button type="button" className="gv-btn" aria-expanded={open === 'letIn'} onClick={() => toggle('letIn')}>{WORDS.letIn}</button>}
            {newName === undefined && <button type="button" className="gv-btn" disabled={isOff} onClick={() => setNewName(group.name)}>{WORDS.renameGroup}</button>}
            <button
              type="button"
              className="gv-btn"
              disabled={isOff}
              onClick={() => ask({
                title: 'Make a New Join Key?',
                message: WORDS.aboutNewKey,
                confirmLabel: 'Make It',
                run: async () => {
                  const { joinKey, said } = await makeNewJoinKey(call);
                  setShownKey(joinKey);
                  return said;
                },
              })}
            >
              {WORDS.newKey}
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={isOff}
              onClick={() => ask({
                title: 'Leave This Group?',
                message: WORDS.aboutLeaving,
                confirmLabel: without(WORDS.leave),
                run: async () => {
                  const said = await leaveMachineGroup(call);
                  setShownKey(undefined);
                  setOpen(undefined);
                  return said;
                },
              })}
            >
              {WORDS.leave}
            </button>
          </div>
          {newName !== undefined && group.name !== undefined && (
            <RenameField
              of={group.name}
              help={WORDS.aboutGroupName}
              typed={newName}
              isOff={isOff || !newName.trim()}
              onType={setNewName}
              onSave={() => void change(() => renameMachineGroup(call, group.name ?? '', newName)).then((isDone) => { if (isDone) setNewName(undefined); })}
            />
          )}
          {open === 'letIn' && !isOlder && <LetIn call={call} others={others} knownKey={shownKey} isOff={isOff} act={change} onNotify={onNotify} onDone={close} />}
        </>
      )}
      {group && isOlder && <div style={SMALL}>{aboutOlder(group)}</div>}
      {strangers.length > 0 && (
        <div>
          <div className="gv-section-label">{WORDS.enteredByHand}</div>
          <div className="gv-muted" style={SMALL}>{WORDS.aboutEnteredByHand}</div>
          {strangers.map((stranger) => (
            <EnteredByHand
              key={stranger.id}
              machine={stranger}
              isOff={isOff}
              onToken={(token) => change(() => storeAccessToken(call, stranger, token))}
              onRemove={() => void change(() => removeEnteredByHand(call, stranger))}
            />
          ))}
        </div>
      )}
      {group && (
        <div className="gv-dest-stack" style={{ gap: 6 }}>
          <span><button type="button" className="gv-btn" aria-expanded={open === 'byHand'} onClick={() => toggle('byHand')}>{WORDS.enterByHand}</button></span>
          {open === 'byHand' && (
            <EnterByHand
              isOff={isOff}
              onEnter={(computer) => void change(() => enterByHand(call, computer)).then((isDone) => { if (isDone) close(); })}
            />
          )}
        </div>
      )}
      <ConfirmDialog
        open={asked !== undefined}
        title={asked?.title ?? ''}
        message={asked?.message ?? ''}
        confirmLabel={asked?.confirmLabel ?? ''}
        danger
        onCancel={() => setAsked(undefined)}
        onConfirm={() => {
          const question = asked;
          setAsked(undefined);
          if (question) void change(question.run);
        }}
      />
    </div>
  );
}
