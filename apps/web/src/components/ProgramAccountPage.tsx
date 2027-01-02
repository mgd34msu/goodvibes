/** Everything that can be set for an outside program. */
import { useEffect, useState, type ReactNode } from 'react';
import { ACCOUNT_RESET_NOTE, accountSavedLine, changeProgramAccount, resetProgramAccount, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { AccountChange, DriverId, ProgramAccountSettings } from '@goodvibes/contracts/programs';
import { draftAfter, draftChange, draftProblems, EMPTY_DRAFT, type AccountDraft } from '../lib/account-draft.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { AccountProblem } from './AccountProblem.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { AccountFields, AccountNameField, AccountVariables, Switch, type AccountFormProps } from './ProgramAccountForm.tsx';
import { ProgramAccountModels } from './ProgramAccountModels.tsx';
import { ProgramSetupLine, useProgramSetups } from './ProgramSetup.tsx';
import { ProgramAccountCard, programCallOf, SignInDialogFrame } from './ProgramSignIn.tsx';
import type { DriverUsageEntry } from './settings-sections.ts';

export interface AccountProject {
  readonly id: string;
  readonly name: string;
}

/** `revision`: with another one than before another account may be signed in, with limits of its own. */
function Limits({ client, driverId, revision }: { readonly client: GoodVibesClient; readonly driverId: DriverId; readonly revision: number }) {
  const [usage, setUsage] = useState<DriverUsageEntry>();
  useEffect(() => {
    let isCurrent = true;
    client.call<{ usage: DriverUsageEntry[] }>('drivers.usage', { driverId }).then(
      (answer) => { if (isCurrent) setUsage(answer.usage[0]); },
      // The account's own line says when the program does not answer.
      () => { if (isCurrent) setUsage(undefined); },
    );
    return () => { isCurrent = false; };
  }, [client, driverId, revision]);
  if (!usage || (usage.windows.length === 0 && !usage.summary)) return null;
  return (
    <div className="gv-card">
      <strong>Limits</strong>
      {usage.windows.length === 0
        ? <span className="gv-muted" style={{ fontSize: 12 }}>{usage.summary}</span>
        : (
          <div className="gv-row-wrap">
            {usage.windows.map(({ label, usedPct }) => (
              <span key={label} className="gv-pill">{label}: {usedPct === undefined ? 'ok' : `${Math.round(usedPct)}% used`}</span>
            ))}
          </div>
        )}
    </div>
  );
}

export function ProgramAccountPage(props: {
  readonly client: GoodVibesClient;
  readonly account: ProgramAccountSettings;
  readonly shortensAt: number | 'off' | undefined;
  readonly project: AccountProject | undefined;
  /** Just added: the ways to sign in are shown at once. */
  readonly isNew: boolean;
  readonly read: (again?: boolean) => Promise<readonly ProgramAccountSettings[] | undefined>;
  readonly onTurn: (isOn: boolean) => void;
  /** How often a sign-in has ended or the user has signed out here. */
  readonly signIns: number;
  readonly onAccountChanged: () => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onClose: () => void;
}) {
  const { client, account, project, read, onNotify, onClose } = props;
  const [draft, setDraft] = useState<AccountDraft>(EMPTY_DRAFT);
  const [isSaving, setSaving] = useState(false);
  const [asks, setAsks] = useState<'leave' | 'reset'>();
  const call = programCallOf(client);
  /** With another one the limits and the models are read again. */
  const revision = (account.revision ?? 0) + props.signIns;
  const change = draftChange(account, draft);
  const problems = draftProblems(account, draft);
  const setups = useProgramSetups({
    client,
    isShown: account.driverId !== 'acp',
    driverId: account.driverId,
    callWithStepUp: call,
    onNotify,
    onError: (err) => { if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error'); },
    onChanged: () => void read(),
  });
  // What is installed says nothing about a program at a path of its own.
  const setup = account.fields['path'] ? undefined : setups.of(account.driverId);

  /** Undefined when it failed. */
  const attempt = async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    setSaving(true);
    try {
      return await work();
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
      return undefined;
    } finally {
      setSaving(false);
    }
  };
  const send = (sent: AccountChange): Promise<ProgramAccountSettings | undefined> => attempt(async () => {
    const changed = await changeProgramAccount(call, account, sent);
    await read();
    return changed;
  });
  const save = async (): Promise<void> => {
    const changed = change && await send(change);
    if (!changed) return;
    setDraft((now) => draftAfter(now, draft));
    onNotify(accountSavedLine(changed), changed.isOn && changed.problem ? 'info' : 'success');
  };
  const reset = async (): Promise<void> => {
    setAsks(undefined);
    const isDone = await attempt(async () => {
      await resetProgramAccount(call, account);
      await read();
      return true;
    });
    if (!isDone) return;
    onNotify(`${account.name} is back at its defaults.`, 'success');
    setDraft((now) => (now === draft ? EMPTY_DRAFT : now));
  };
  const close = (): void => {
    if (change) setAsks('leave');
    else onClose();
  };

  const form: AccountFormProps = { account, draft, problems, onChange: setDraft, shortensAt: props.shortensAt };
  const card = (title: string, content: ReactNode): ReactNode => (
    <div className="gv-card"><strong>{title}</strong>{content}</div>
  );

  return (
    <SignInDialogFrame title={account.name} onClose={close}>
      {account.isOn && account.problem === undefined ? (
        <ProgramAccountCard
          key={JSON.stringify([account.fields, account.storedFields, account.variables])}
          client={client}
          program={account}
          name={account.name}
          revision={account.revision}
          onNotify={onNotify}
          showsAbsent
          beginsWithSignIn={props.isNew}
          onAccountChanged={props.onAccountChanged}
          corner={<Switch label={`Use ${account.name}`} isOn onChange={props.onTurn} />}
        />
      ) : (
        <div className="gv-card">
          <div className="gv-row-between">
            <span>{account.isOn ? 'No conversation can use this program now.' : 'This program is off. No conversation can use it.'}</span>
            <Switch label={`Use ${account.name}`} isOn={account.isOn} onChange={props.onTurn} />
          </div>
          {account.isOn && <AccountProblem account={account} onReadAgain={() => void read(true)} />}
        </div>
      )}
      {account.isOn && project && (
        <div className="gv-card">
          <div className="gv-row-between">
            <span>Use it in {project.name}</span>
            <Switch
              label={`Use it in ${project.name}`}
              isOn={account.projects?.[project.id] !== false}
              disabled={isSaving}
              onChange={(isOn) => void send({ project: { id: project.id, isOn: isOn ? null : false } })}
            />
          </div>
        </div>
      )}
      {setup && card('Program', <ProgramSetupLine setup={setup} setups={setups} />)}
      {account.isOn && account.driverId !== 'acp' && (
        <Limits client={client} driverId={account.driverId} revision={revision} />
      )}
      {card('Name', <AccountNameField {...form} />)}
      {card('Settings', <AccountFields {...form} />)}
      {card('Environment variables', <AccountVariables {...form} />)}
      {change && (
        <div
          className="gv-card"
          style={{ position: 'sticky', bottom: 0, zIndex: 1, boxShadow: '0 -6px 16px color-mix(in srgb, var(--canvas) 60%, transparent)' }}
        >
          <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span className="gv-muted" style={{ fontSize: 12 }}>A reply that is running is finished as it began.</span>
            <div className="gv-row">
              <button type="button" className="gv-btn" disabled={isSaving} onClick={() => setDraft(EMPTY_DRAFT)}>Discard</button>
              <button type="button" className="gv-btn gv-btn-accent" disabled={isSaving || problems.hasAny} onClick={() => void save()}>
                {isSaving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
      {account.isOn && (
        <div className="gv-card">
          <ProgramAccountModels client={client} account={account} revision={revision} onChange={async (models) => await send({ models }) !== undefined} />
        </div>
      )}
      <div className="gv-row">
        <button type="button" className="gv-btn gv-btn-danger" disabled={isSaving} onClick={() => setAsks('reset')}>Reset to defaults</button>
      </div>
      <ConfirmDialog
        open={asks === 'leave'}
        title="Leave without saving?"
        message={`What you typed for ${account.name} is not saved.`}
        confirmLabel="Leave"
        danger
        onCancel={() => setAsks(undefined)}
        onConfirm={onClose}
      />
      <ConfirmDialog
        open={asks === 'reset'}
        title={`Reset ${account.name}?`}
        message={ACCOUNT_RESET_NOTE}
        confirmLabel="Reset"
        danger
        onCancel={() => setAsks(undefined)}
        onConfirm={() => void reset()}
      />
    </SignInDialogFrame>
  );
}
