/** The accounts of the outside programs in the settings: one card for each, with its switch and its own page. */
import { useState, type ReactNode } from 'react';
import { Plus, SlidersHorizontal } from 'lucide-react';
import { changeProgramAccount, programAccountKey, signInRef, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  accountMarks,
  FIRST_ACCOUNT,
  isAccountOn,
  runningLine,
  sameAccount,
  sameProgram,
  type AccountRef,
  type ProgramAccountSettings,
} from '@goodvibes/contracts/programs';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useProgramAccounts } from '../lib/use-program-accounts.ts';
import { AccountMark, AccountRemarks } from './AccountParts.tsx';
import { AddProgramAccount } from './AddProgramAccount.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { ProgramAccountPage, type AccountProject } from './ProgramAccountPage.tsx';
import { ProgramAccountCard, programCallOf } from './ProgramSignIn.tsx';

const keyOf = (account: AccountRef): string => programAccountKey(signInRef(account));

/** Whether it is shown although its program is not on this computer. */
function isAlwaysListed({ driverId, id, fields }: ProgramAccountSettings): boolean {
  return driverId === 'codex' || driverId === 'claude-code' || id !== FIRST_ACCOUNT || Object.keys(fields).length > 0;
}

export function ProgramAccounts(props: {
  readonly client: GoodVibesClient;
  /** As the service last sent them. */
  readonly live: readonly ProgramAccountSettings[] | undefined;
  readonly project: AccountProject | undefined;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, live, project, onNotify } = props;
  const { accounts, shortening, machine, problem, read } = useProgramAccounts(client, live);
  const [absent, setAbsent] = useState<ReadonlySet<string>>(new Set());
  const [openedRef, setOpened] = useState<AccountRef>();
  const [isAdding, setAdding] = useState(false);
  /** Just added: its sign-in comes next. */
  const [newRef, setNew] = useState<AccountRef>();
  /** The account to turn off, with how many conversations ran when that was asked. */
  const [turningOff, setTurningOff] = useState<ProgramAccountSettings>();
  const all = accounts ?? [];
  const opened = openedRef && all.find((account) => sameAccount(account, openedRef));
  const notFound = all.filter((account) => account.isOn && absent.has(keyOf(account)) && !isAlwaysListed(account));

  const change = async (account: AccountRef, isOn: boolean): Promise<void> => {
    try {
      await changeProgramAccount(programCallOf(client), account, { isOn });
      await read();
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const turn = (account: ProgramAccountSettings, isOn: boolean): void => {
    if (isOn) void change(account, true);
    else void read().then((now) => setTurningOff(now?.find((other) => sameAccount(other, account)) ?? account));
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
    const mark = <AccountMark mark={accountMarks(all.filter((other) => sameProgram(other, account))).get(account)} color={account.color} />;
    const controls = (
      <>
        <button type="button" className="gv-btn" aria-label={`Settings of ${account.name}`} onClick={() => setOpened(account)}>
          <SlidersHorizontal size={12} /> Settings
        </button>
        <Switch label={`Use ${account.name}`} isOn={account.isOn} onChange={(isOn) => turn(account, isOn)} />
      </>
    );
    if (!account.isOn) {
      return (
        <div key={key} className="gv-card">
          <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span className="gv-row">{mark}<strong className="gv-muted">{account.name}</strong></span>
            <div className="gv-row-wrap"><span className="gv-pill">off</span>{controls}</div>
          </div>
        </div>
      );
    }
    return (
      <ProgramAccountCard
        // With another path, folder or key there is another program or sign-in to ask about.
        key={`${key} ${JSON.stringify([account.name, account.fields, account.storedFields, account.variables, account.problem])}`}
        client={client}
        account={signInRef(account)}
        onNotify={onNotify}
        showsAbsent={isAlwaysListed(account)}
        onStatus={({ state }) => noteFound(key, state !== 'not-installed')}
        mark={mark}
        controls={controls}
      >
        {project && !isAccountOn(account, project.id) && <span className="gv-muted" style={{ fontSize: 12 }}>Off in {project.name}.</span>}
        <AccountRemarks account={account} onReadAgain={() => void read(true)} />
      </ProgramAccountCard>
    );
  };

  return (
    <>
      <div className="gv-row-between">
        <strong>Accounts of other agent programs{machine ? ` on ${machine}` : ''}</strong>
        <button type="button" className="gv-btn" disabled={!accounts} onClick={() => setAdding(true)}><Plus size={12} /> Add an account</button>
      </div>
      {problem && !accounts && <span role="alert" style={{ color: 'var(--warn)', fontSize: 12 }}>{problem}</span>}
      {all.map(card)}
      {notFound.length > 0 && (
        <div className="gv-card">
          <span className="gv-muted" style={{ fontSize: 12 }}>Not found on this computer. Open one to install it or to say where it is.</span>
          <div className="gv-row-wrap">
            {notFound.map((account) => (
              <button key={keyOf(account)} type="button" className="gv-btn" onClick={() => setOpened(account)}>{account.name}</button>
            ))}
          </div>
        </div>
      )}
      {opened && (
        <ProgramAccountPage
          key={keyOf(opened)}
          client={client}
          account={opened}
          accounts={all}
          shortensAt={opened.driverId === 'claude-code' ? shortening[opened.id] : undefined}
          project={project}
          isNew={newRef !== undefined && sameAccount(newRef, opened)}
          read={read}
          onTurn={(isOn) => turn(opened, isOn)}
          onNotify={onNotify}
          onClose={() => {
            setOpened(undefined);
            setNew(undefined);
          }}
        />
      )}
      {isAdding && (
        <AddProgramAccount
          client={client}
          accounts={all}
          onNotify={onNotify}
          onClose={() => setAdding(false)}
          onAdded={(account) => {
            setAdding(false);
            setNew(account);
            void read().then(() => setOpened(account));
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
