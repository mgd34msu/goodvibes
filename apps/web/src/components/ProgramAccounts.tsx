/** The accounts of the outside programs in the settings: one card for each program, with its switch and its own page. */
import { useState, type ReactNode } from 'react';
import { Plus, SlidersHorizontal } from 'lucide-react';
import { changeProgramAccount, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  agentToAddAgain,
  isAccountOn,
  isAgentGone,
  programKey,
  runningLine,
  sameProgram,
  type ProgramAccountSettings,
  type ProgramRef,
} from '@goodvibes/contracts/programs';
import { WithFullRights } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useProgramAccounts } from '../lib/use-program-accounts.ts';
import { AccountCardHeader } from './AccountCardHeader.tsx';
import { AccountProblem } from './AccountProblem.tsx';
import { AddAgent } from './AddAgent.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { ProgramAccountPage, type AccountProject } from './ProgramAccountPage.tsx';
import { ProgramAccountCard, programCallOf } from './ProgramSignIn.tsx';

const keyOf = ({ driverId, acpAgentId }: ProgramRef): string => programKey(driverId, acpAgentId);

/** Whether it is shown although its program is not on this computer. */
function isAlwaysListed({ driverId, fields }: ProgramAccountSettings): boolean {
  return driverId === 'codex' || driverId === 'claude-code' || Object.keys(fields).length > 0;
}

export function ProgramAccounts(props: {
  readonly client: GoodVibesClient;
  /** As the service last sent them. */
  readonly live: readonly ProgramAccountSettings[] | undefined;
  readonly project: AccountProject | undefined;
  /** What the settings were opened for, when it is a program. */
  readonly wanted: ProgramRef | undefined;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, live, project, wanted, onNotify } = props;
  const { accounts, shortening, machine, problem, read } = useProgramAccounts(client, live);
  const [absent, setAbsent] = useState<ReadonlySet<string>>(new Set());
  const [openedRef, setOpened] = useState<ProgramRef>();
  const [isAdding, setAdding] = useState(false);
  /** Just added: its sign-in comes next. */
  const [newRef, setNew] = useState<ProgramRef>();
  /** The program to turn off, with how many conversations ran when that was asked. */
  const [turningOff, setTurningOff] = useState<ProgramAccountSettings>();
  /** How often a sign-in has ended or the user has signed out on the page of each program. */
  const [signIns, setSignIns] = useState<Readonly<Record<string, number>>>({});
  const all = accounts ?? [];
  const opened = openedRef && all.find((account) => sameProgram(account, openedRef));
  const notFound = all.filter((account) => account.isOn && absent.has(keyOf(account)) && !isAlwaysListed(account));

  const change = async (account: ProgramRef, isOn: boolean): Promise<void> => {
    try {
      await changeProgramAccount(programCallOf(client), account, { isOn });
      await read();
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const turn = (account: ProgramAccountSettings, isOn: boolean): void => {
    if (isOn) void change(account, true);
    else void read().then((now) => setTurningOff(now?.find((other) => sameProgram(other, account)) ?? account));
  };
  const noteFound = (key: string, isFound: boolean): void => setAbsent((known) => {
    if (known.has(key) !== isFound) return known;
    const next = new Set(known);
    if (isFound) next.delete(key);
    else next.add(key);
    return next;
  });

  const card = (account: ProgramAccountSettings): ReactNode => {
    const key = keyOf(account);
    const corner = <WithFullRights><Switch label={`Use ${account.name}`} isOn={account.isOn} onChange={(isOn) => turn(account, isOn)} /></WithFullRights>;
    const controls = (
      <WithFullRights><button type="button" className="gv-btn" aria-label={`Settings of ${account.name}`} onClick={() => setOpened(account)}>
        <SlidersHorizontal size={12} /> Settings
      </button></WithFullRights>
    );
    // Nothing is asked of a program that is not to be started.
    if (!account.isOn || account.problem !== undefined) {
      return (
        <div key={key} className="gv-card" data-row={key}>
          <AccountCardHeader
            name={<span className={account.isOn ? undefined : 'gv-muted'}>{account.name}</span>}
            line={account.isOn ? <span style={{ color: 'var(--warn)' }}>Cannot be used</span> : 'Off'}
            corner={corner}
          >
            {controls}
          </AccountCardHeader>
          {account.isOn && <AccountProblem account={account} onReadAgain={() => void read(true)} />}
        </div>
      );
    }
    return (
      <ProgramAccountCard
        // With another path, folder or key there is another program or sign-in to ask about.
        key={`${key} ${JSON.stringify([account.fields, account.storedFields, account.variables])}`}
        client={client}
        program={account}
        name={account.name}
        revision={(account.revision ?? 0) + (signIns[key] ?? 0)}
        onNotify={onNotify}
        showsAbsent={isAlwaysListed(account)}
        onStatus={({ state }) => noteFound(key, state !== 'not-installed')}
        corner={corner}
        controls={controls}
      >
        {project && !isAccountOn(account, project.id) && <span className="gv-muted" style={{ fontSize: 12 }}>Off in {project.name}.</span>}
      </ProgramAccountCard>
    );
  };

  return (
    <>
      <div className="gv-row-between">
        <strong>Accounts of other agent programs{machine ? ` on ${machine}` : ''}</strong>
        <WithFullRights><button type="button" className="gv-btn" disabled={!accounts} onClick={() => setAdding(true)}><Plus size={12} /> Add an ACP agent</button></WithFullRights>
      </div>
      {problem && !accounts && <span role="alert" style={{ color: 'var(--warn)', fontSize: 12 }}>{problem}</span>}
      {all.map(card)}
      {wanted?.acpAgentId && accounts && isAgentGone(wanted, accounts) && (
        <div className="gv-card" data-row={keyOf(wanted)}>
          <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span style={{ color: 'var(--warn)', fontSize: 12, flex: '1 1 200px', overflowWrap: 'anywhere' }}>{agentToAddAgain(wanted.acpAgentId)}</span>
            <WithFullRights><button type="button" className="gv-btn" onClick={() => setAdding(true)}><Plus size={12} /> Add it again</button></WithFullRights>
          </div>
        </div>
      )}
      {notFound.length > 0 && (
        <WithFullRights><div className="gv-card">
          <span className="gv-muted" style={{ fontSize: 12 }}>Not found on this computer. Open one to install it or to say where it is.</span>
          <div className="gv-row-wrap">
            {notFound.map((account) => (
              <button key={keyOf(account)} type="button" className="gv-btn" data-row={keyOf(account)} onClick={() => setOpened(account)}>{account.name}</button>
            ))}
          </div>
        </div></WithFullRights>
      )}
      {opened && (
        <ProgramAccountPage
          key={keyOf(opened)}
          client={client}
          account={opened}
          shortensAt={opened.driverId === 'claude-code' ? shortening : undefined}
          project={project}
          isNew={newRef !== undefined && sameProgram(newRef, opened)}
          read={read}
          onTurn={(isOn) => turn(opened, isOn)}
          signIns={signIns[keyOf(opened)] ?? 0}
          onAccountChanged={() => setSignIns((known) => ({ ...known, [keyOf(opened)]: (known[keyOf(opened)] ?? 0) + 1 }))}
          onNotify={onNotify}
          onClose={() => {
            setOpened(undefined);
            setNew(undefined);
          }}
        />
      )}
      {isAdding && (
        <AddAgent
          client={client}
          known={new Set(all.flatMap(({ acpAgentId }) => acpAgentId ?? []))}
          onNotify={onNotify}
          onClose={() => setAdding(false)}
          onAdded={(acpAgentId) => {
            const agent = { driverId: 'acp', acpAgentId } as const;
            setAdding(false);
            setNew(agent);
            void read().then(() => setOpened(agent));
          }}
        />
      )}
      <ConfirmDialog
        open={turningOff !== undefined}
        title={`Turn off ${turningOff?.name ?? ''}?`}
        message={`${runningLine(turningOff?.running ?? 0)} Its settings, sign-in and conversations stay.`}
        confirmLabel="Turn off"
        onCancel={() => setTurningOff(undefined)}
        onConfirm={() => {
          if (turningOff) void change(turningOff, false);
          setTurningOff(undefined);
        }}
      />
    </>
  );
}
