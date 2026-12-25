/** Everything that can be set for one account of an outside program. */
import { useEffect, useState, type ReactNode } from 'react';
import { changeProgramAccount, removeProgramAccount, signInRef, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  FIRST_ACCOUNT,
  runningLine,
  sameAccount,
  sameProgram,
  type AccountChange,
  type ProgramAccountSettings,
} from '@goodvibes/contracts/programs';
import { draftChange, draftProblems, EMPTY_DRAFT, type AccountDraft } from '../lib/account-draft.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { AccountRemarks } from './AccountParts.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { AccountFields, AccountNameFields, AccountVariables, Switch, type AccountFormProps } from './ProgramAccountForm.tsx';
import { ProgramAccountModels } from './ProgramAccountModels.tsx';
import { ProgramSetupLine, useProgramSetups } from './ProgramSetup.tsx';
import { ProgramAccountCard, programCallOf, SignInDialogFrame } from './ProgramSignIn.tsx';
import type { DriverUsageEntry } from './settings-sections.ts';

export interface AccountProject {
  readonly id: string;
  readonly name: string;
}

function Limits({ client, account }: { readonly client: GoodVibesClient; readonly account: ProgramAccountSettings }) {
  const [usage, setUsage] = useState<DriverUsageEntry>();
  const { driverId, id } = account;
  useEffect(() => {
    let isCurrent = true;
    client.call<{ usage: DriverUsageEntry[] }>('drivers.usage', { driverId, profileId: id }).then(
      (answer) => { if (isCurrent) setUsage(answer.usage[0]); },
      // The account's own line says when the program does not answer.
      () => {},
    );
    return () => { isCurrent = false; };
  }, [client, driverId, id]);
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

/** Whether signing out ends the sign-in of this account and of no other one. */
function hasOwnSignIn(account: ProgramAccountSettings, accounts: readonly ProgramAccountSettings[]): boolean {
  return account.folder !== undefined
    && !accounts.some((other) => sameProgram(other, account) && !sameAccount(other, account) && other.folder === account.folder);
}

export function ProgramAccountPage(props: {
  readonly client: GoodVibesClient;
  readonly account: ProgramAccountSettings;
  readonly accounts: readonly ProgramAccountSettings[];
  readonly shortensAt: number | 'off' | undefined;
  readonly project: AccountProject | undefined;
  /** Just added: the ways to sign in are shown at once. */
  readonly isNew: boolean;
  readonly read: (again?: boolean) => Promise<readonly ProgramAccountSettings[] | undefined>;
  readonly onTurn: (isOn: boolean) => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onClose: () => void;
}) {
  const { client, account, accounts, project, read, onNotify, onClose } = props;
  const [draft, setDraft] = useState<AccountDraft>(EMPTY_DRAFT);
  const [isSaving, setSaving] = useState(false);
  const [asks, setAsks] = useState<'leave' | 'remove'>();
  const call = programCallOf(client);
  const isFirst = account.id === FIRST_ACCOUNT;
  const change = draftChange(account, draft);
  const problems = draftProblems(account, draft, accounts);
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

  const attempt = async (work: () => Promise<unknown>): Promise<boolean> => {
    setSaving(true);
    try {
      await work();
      return true;
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
      return false;
    } finally {
      setSaving(false);
    }
  };
  const send = (sent: AccountChange): Promise<boolean> => attempt(async () => {
    await changeProgramAccount(call, account, sent);
    await read();
  });
  const save = async (): Promise<void> => {
    if (change && await send(change)) {
      setDraft(EMPTY_DRAFT);
      onNotify(`Saved. It counts from the next message with ${change.name ?? account.name}.`, 'success');
    }
  };
  const remove = async (signOut: boolean): Promise<void> => {
    setAsks(undefined);
    const isDone = await attempt(async () => {
      await removeProgramAccount(call, account, signOut);
      await read();
    });
    if (!isDone) return;
    onNotify(isFirst ? `${account.name} is back at its defaults.` : `${account.name} was removed.`, 'success');
    if (isFirst) setDraft(EMPTY_DRAFT);
    else onClose();
  };
  const close = (): void => {
    if (change) setAsks('leave');
    else onClose();
  };

  const form: AccountFormProps = { account, draft, problems, onChange: setDraft, shortensAt: props.shortensAt };
  const card = (title: string, content: ReactNode): ReactNode => (
    <div className="gv-card"><strong>{title}</strong>{content}</div>
  );
  const canSignOutToo = !isFirst && hasOwnSignIn(account, accounts);
  const folder = account.folder ? ` The folder ${account.folder} stays${canSignOutToo ? ', with the sign-in in it unless you also sign out' : ''}.` : '';

  return (
    <SignInDialogFrame title={account.name} onClose={close}>
      {account.isOn ? (
        <ProgramAccountCard
          key={JSON.stringify([account.fields, account.storedFields, account.variables, account.problem])}
          client={client}
          account={signInRef(account)}
          onNotify={onNotify}
          showsAbsent
          beginsWithSignIn={props.isNew}
          controls={<Switch label={`Use ${account.name}`} isOn onChange={props.onTurn} />}
        >
          <AccountRemarks account={account} onReadAgain={() => void read(true)} />
        </ProgramAccountCard>
      ) : (
        <div className="gv-card">
          <div className="gv-row-between">
            <span>This account is off. No conversation can use it.</span>
            <Switch label={`Use ${account.name}`} isOn={false} onChange={props.onTurn} />
          </div>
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
      {account.isOn && account.driverId !== 'acp' && <Limits client={client} account={account} />}
      {card('Name', <AccountNameFields {...form} />)}
      {card('Settings', <AccountFields {...form} />)}
      {card('Environment variables', <AccountVariables {...form} />)}
      {change && (
        <div
          className="gv-card"
          style={{ position: 'sticky', bottom: 0, zIndex: 1, boxShadow: '0 -6px 16px color-mix(in srgb, var(--bg) 60%, transparent)' }}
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
          <ProgramAccountModels client={client} account={account} onChange={(models) => send({ models })} />
        </div>
      )}
      <div className="gv-row">
        <button type="button" className="gv-btn gv-btn-danger" disabled={isSaving} onClick={() => void read().then(() => setAsks('remove'))}>
          {isFirst ? 'Reset to defaults' : 'Remove account'}
        </button>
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
        open={asks === 'remove'}
        title={isFirst ? `Reset ${account.name}?` : `Remove ${account.name}?`}
        message={isFirst
          ? 'Its name, colour, settings, variables, stored keys and model list go back to the defaults. The sign-in and the conversations stay.'
          : `${runningLine(account.running)} Its settings and stored keys are deleted. Its conversations stay, and another account can go on with them.${folder}`}
        confirmLabel={isFirst ? 'Reset' : 'Remove'}
        danger
        {...(canSignOutToo ? { alternative: { label: 'Remove and sign out', onChoose: () => void remove(true) } } : {})}
        onCancel={() => setAsks(undefined)}
        onConfirm={() => void remove(false)}
      />
    </SignInDialogFrame>
  );
}
