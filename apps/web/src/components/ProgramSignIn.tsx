/** Signing in to the outside programs: one view for every step, in the settings and over a conversation. */
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound, X } from 'lucide-react';
import {
  answerProgramSignIn,
  cancelProgramSignIn,
  chooseForProgramServer,
  followProgramSignIn,
  listProgramAccounts,
  loadProgramAccount,
  programAccountKey,
  signOutOfProgram,
  startProgramSignIn,
  type GoodVibesClient,
  type ProgramAccountRef,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  ACCOUNT_STATE_LABELS,
  isSignInLink,
  isSignInOver,
  programAccountLine,
  type DriverId,
  type ProgramAccountStatus,
  type ProgramSignIn,
  type SignInAnswer,
  type SignInField,
} from '@goodvibes/contracts/programs';
import { openExternalUrl } from '../lib/desktop-bridge.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeCopyText } from '../lib/safe-browser.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';

const XtermTerminal = lazy(() => import('./XtermTerminal.tsx').then((m) => ({ default: m.XtermTerminal })));

type Notify = (msg: string, tone?: 'info' | 'success' | 'error') => void;

export function programCallOf(client: GoodVibesClient): ProgramRpcCall {
  return (method, params, options) => client.call(method, params, options);
}

/** A page a program opens can only return to it from a browser on its own machine. */
export function isRemoteClient(client: GoodVibesClient): boolean {
  return client.getActiveRoute()?.kind !== 'loopback';
}

export interface SignInFlow {
  readonly signIn: ProgramSignIn | undefined;
  readonly problem: string | undefined;
  readonly isStarting: boolean;
  readonly begin: (start: () => Promise<ProgramSignIn>) => void;
  /** Goes on showing one that runs already. */
  readonly resume: (signIn: ProgramSignIn) => void;
  readonly answer: (answer: SignInAnswer) => Promise<boolean>;
  readonly cancel: () => void;
  readonly open: (url: string) => void;
}

/** Follows a sign-in while the view is open. Closing the view does not end it. */
export function useSignInFlow(client: GoodVibesClient | null, onOver: (signIn: ProgramSignIn) => void): SignInFlow {
  const [signIn, setSignIn] = useState<ProgramSignIn>();
  const [problem, setProblem] = useState<string>();
  const [isStarting, setStarting] = useState(false);
  const view = useRef<{ readonly client: GoodVibesClient; followed?: string | undefined; readonly opened: Set<string> } | null>(null);
  const latestOnOver = useRef(onOver);
  latestOnOver.current = onOver;

  useEffect(() => {
    if (!client) return undefined;
    const current = { client, opened: new Set<string>() };
    view.current = current;
    setSignIn(undefined);
    setProblem(undefined);
    setStarting(false);
    return () => { if (view.current === current) view.current = null; };
  }, [client]);

  const open = (url: string): void => {
    view.current?.opened.add(url);
    void openExternalUrl(url);
  };

  const follow = async (begun: ProgramSignIn, opensPages: boolean): Promise<void> => {
    const at = view.current;
    if (!at || at.followed === begun.id) return;
    at.followed = begun.id;
    const isGone = (): boolean => view.current !== at || at.followed !== begun.id;
    const ended = await followProgramSignIn(programCallOf(at.client), begun, (state) => {
      if (isGone()) return;
      setSignIn(state);
      const { step } = state;
      if (opensPages && step?.kind === 'page' && !step.needsConsent && isSignInLink(step.url) && !at.opened.has(step.url)) open(step.url);
    }, isGone);
    if (isGone()) return;
    at.followed = undefined;
    if (ended) latestOnOver.current(ended);
    else setSignIn(undefined);
  };

  const attempt = async (work: (client: GoodVibesClient) => Promise<void>): Promise<boolean> => {
    const at = view.current;
    if (!at) return false;
    setProblem(undefined);
    try {
      await work(at.client);
      return true;
    } catch (err) {
      if (view.current === at && !isStepUpCancelledError(err)) setProblem(errMsg(err));
      return false;
    }
  };

  return {
    signIn,
    problem,
    isStarting,
    begin: (start) => {
      setStarting(true);
      void attempt(async () => {
        const at = view.current;
        const begun = await start();
        if (view.current === at) void follow(begun, true);
      }).finally(() => setStarting(false));
    },
    resume: (running) => void follow(running, false),
    answer: (answer) => attempt(async (at) => {
      if (!signIn) return;
      const next = await answerProgramSignIn(programCallOf(at), signIn.id, answer);
      setSignIn((shown) => shown?.id === next.id ? next : shown);
    }),
    cancel: () => void attempt(async (at) => {
      if (signIn) await cancelProgramSignIn(programCallOf(at), signIn.id);
    }),
    open,
  };
}

function PasteField(props: {
  readonly label: string;
  readonly isBusy: boolean;
  readonly isHidden?: boolean | undefined;
  readonly onSend: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const send = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (text.trim() && await props.onSend(text.trim())) setText('');
  };
  return (
    <form className="gv-row" onSubmit={(event) => void send(event)}>
      <input
        className="gv-input gv-mono"
        style={{ flex: 1, minWidth: 0 }}
        type={props.isHidden ? 'password' : 'text'}
        aria-label={props.label}
        placeholder={props.label}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <button type="submit" className="gv-btn gv-btn-accent" disabled={props.isBusy || !text.trim()}>Continue</button>
    </form>
  );
}

function FieldsForm(props: {
  readonly fields: readonly SignInField[];
  readonly isBusy: boolean;
  readonly onSend: (values: Record<string, string>) => Promise<boolean>;
}) {
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const isComplete = props.fields.every((field) => values[field.name]?.trim() || field.isStored || field.isOptional);
  const send = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (isComplete && await props.onSend({ ...values })) setValues({});
  };
  return (
    <form style={{ display: 'flex', flexDirection: 'column', gap: 6 }} onSubmit={(event) => void send(event)}>
      {props.fields.map((field) => (
        <label key={field.name} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span>{field.label}{field.isOptional ? ' (optional)' : ''}</span>
          <input
            className="gv-input gv-mono"
            type={field.isSecret ? 'password' : 'text'}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={field.isStored ? 'Stored. Leave it empty to keep it.' : ''}
            value={values[field.name] ?? ''}
            onChange={(event) => {
              const { value } = event.target;
              setValues((typed) => ({ ...typed, [field.name]: value }));
            }}
          />
        </label>
      ))}
      <div className="gv-row">
        <button type="submit" className="gv-btn gv-btn-accent" disabled={props.isBusy || !isComplete}>Connect</button>
      </div>
    </form>
  );
}

function CopyButton({ text, label, onCopied }: { readonly text: string; readonly label: string; readonly onCopied?: () => void }) {
  const [said, setSaid] = useState<string>();
  return (
    <button
      type="button"
      className="gv-btn"
      onClick={() => {
        void safeCopyText(text).then((isCopied) => {
          setSaid(isCopied ? 'Copied' : 'Not copied');
          if (isCopied) onCopied?.();
        });
      }}
    >
      {said ?? label}
    </button>
  );
}

/** What this step of a sign-in needs from the user. */
export function SignInSteps(props: {
  readonly client: GoodVibesClient;
  readonly name: string;
  readonly flow: SignInFlow;
  readonly onNotify: Notify;
}) {
  const { client, name, flow, onNotify } = props;
  const { signIn } = flow;
  const [isAnswering, setAnswering] = useState(false);
  const problem = flow.problem ? <span role="alert" style={{ color: 'var(--warn)', fontSize: 12 }}>{flow.problem}</span> : null;
  if (!signIn || isSignInOver(signIn)) return problem;
  if (signIn.isElsewhere) return <span className="gv-muted" role="status" style={{ fontSize: 12 }}>A sign-in is running on another device.</span>;

  const answer = async (given: SignInAnswer): Promise<boolean> => {
    setAnswering(true);
    try {
      return await flow.answer(given);
    } finally {
      setAnswering(false);
    }
  };
  const { step } = signIn;
  const url = step && 'url' in step && isSignInLink(step.url) ? step.url : undefined;
  const cancel = <button type="button" className="gv-btn" onClick={flow.cancel}>Cancel</button>;

  let content: ReactNode = <div className="gv-row">{cancel}</div>;
  if (step?.kind === 'page' && url && step.needsConsent) {
    content = (
      <>
        <span>{name} asks to open this page:</span>
        <code className="gv-mono" style={{ wordBreak: 'break-all' }}>{url}</code>
        <div className="gv-row-wrap">
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={isAnswering}
            onClick={() => {
              flow.open(url);
              void answer({ kind: 'consent', agrees: true });
            }}
          >
            Open the page
          </button>
          <CopyButton text={url} label="Copy link" onCopied={() => void answer({ kind: 'consent', agrees: true })} />
          <button type="button" className="gv-btn" disabled={isAnswering} onClick={() => void answer({ kind: 'consent', agrees: false })}>
            Do not open it
          </button>
          {cancel}
        </div>
      </>
    );
  } else if (step?.kind === 'page' && url) {
    content = (
      <>
        <div className="gv-row-wrap">
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => flow.open(url)}>Open the page</button>
          <CopyButton text={url} label="Copy link" />
          {cancel}
        </div>
        {step.bringsBack && (
          <PasteField
            label={step.bringsBack === 'code' ? 'Code from the page' : 'Address the browser ended on'}
            isBusy={isAnswering}
            onSend={(text) => answer({ kind: 'text', text })}
          />
        )}
      </>
    );
  } else if (step?.kind === 'code' && url) {
    content = (
      <>
        <strong className="gv-mono" style={{ fontSize: 26, letterSpacing: 2, userSelect: 'all', wordBreak: 'break-all' }}>{step.code}</strong>
        <div className="gv-row-wrap">
          <CopyButton text={step.code} label="Copy code" />
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => flow.open(url)}>Open the page</button>
          <CopyButton text={url} label="Copy link" />
          {cancel}
        </div>
      </>
    );
  } else if (step?.kind === 'form') {
    content = (
      <>
        <FieldsForm key={signIn.id} fields={step.fields} isBusy={isAnswering} onSend={(values) => answer({ kind: 'form', values })} />
        <div className="gv-row">{cancel}</div>
      </>
    );
  } else if (step?.kind === 'terminal') {
    content = (
      <>
        <Suspense fallback={<span className="gv-muted">Opening the terminal…</span>}>
          <XtermTerminal client={client} ptyId={step.ptyId} onNotify={onNotify} onKill={flow.cancel} />
        </Suspense>
        <PasteField label="Answer" isBusy={isAnswering} isHidden={isRemoteClient(client)} onSend={(text) => answer({ kind: 'text', text })} />
        <div className="gv-row">{cancel}</div>
      </>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12 }}>
      {signIn.message && <span role="status">{signIn.message}</span>}
      {content}
      {problem}
    </div>
  );
}

/** The account of one program: how it stands, the ways to sign in, and the sign-in that runs. */
export function ProgramAccountCard(props: {
  readonly client: GoodVibesClient;
  readonly account: ProgramAccountRef;
  readonly onNotify: Notify;
  /** Without it a program that is not installed is left out. */
  readonly showsAbsent?: boolean | undefined;
  readonly onSignedIn?: (() => void) | undefined;
}) {
  const { client, account, onNotify } = props;
  const [status, setStatus] = useState<ProgramAccountStatus>();
  const [loadProblem, setLoadProblem] = useState<string>();
  const [showsMethods, setShowsMethods] = useState(false);
  const [showsEmail, setShowsEmail] = useState(false);
  const [asksSignOut, setAsksSignOut] = useState(false);
  const shownClient = useRef<GoodVibesClient | null>(null);
  const call = programCallOf(client);

  const load = async (): Promise<ProgramAccountStatus | undefined> => {
    try {
      const read = await loadProgramAccount(call, account);
      if (shownClient.current !== client) return undefined;
      setStatus(read);
      setLoadProblem(undefined);
      return read;
    } catch (err) {
      if (shownClient.current === client) setLoadProblem(errMsg(err));
      return undefined;
    }
  };

  const flow = useSignInFlow(client, (ended) => {
    if (ended.state === 'signed-in') onNotify(`Signed in to ${status?.name ?? 'the program'}.`, 'success');
    void loadAndFollow().then((read) => { if (read && ended.state === 'signed-in') props.onSignedIn?.(); });
    void client.refreshDrivers().catch(() => {});
  });
  /** One that was begun in another window can run already. */
  const loadAndFollow = async (): Promise<ProgramAccountStatus | undefined> => {
    const read = await load();
    if (read?.signIn && !isSignInOver(read.signIn)) flow.resume(read.signIn);
    return read;
  };

  useEffect(() => {
    shownClient.current = client;
    void loadAndFollow();
    return () => { shownClient.current = null; };
  }, [client, programAccountKey(account), account.profileId]);

  if (!status) {
    if (!loadProblem && !props.showsAbsent) return null;
    return <div className="gv-card"><span className="gv-muted">{loadProblem ?? 'Checking the account…'}</span></div>;
  }
  if (status.state === 'not-installed' && !props.showsAbsent) return null;

  const { methods, name } = status;
  const line = programAccountLine(status);
  const isSignedIn = status.state === 'signed-in';
  const isRunning = flow.signIn !== undefined && !isSignInOver(flow.signIn);
  const saysMore = !isRunning && line.toLowerCase() !== ACCOUNT_STATE_LABELS[status.state];
  const ended = flow.signIn ?? status.signIn;
  const failure = !isRunning && !isSignedIn && ended?.state === 'failed' && !ended.isElsewhere ? ended : undefined;
  const start = (method: string): void => {
    setShowsMethods(false);
    flow.begin(() => startProgramSignIn(call, account, { method, remote: isRemoteClient(client) }));
  };
  const signOut = async (): Promise<void> => {
    setAsksSignOut(false);
    try {
      await signOutOfProgram(call, account);
      onNotify(`Signed out of ${name}.`, 'info');
      await load();
      await client.refreshDrivers();
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const allowServer = async (server: string): Promise<void> => {
    try {
      await chooseForProgramServer(call, { driverId: status.driverId, profileId: status.profileId, name: server }, 'use');
      await load();
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };

  return (
    <div className="gv-card">
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <strong>{name}</strong>
          <div className="gv-muted" style={{ fontSize: 11 }}>
            {saysMore && line}
            {status.email && (
              <>
                {saysMore && ' · '}
                <button
                  type="button"
                  aria-expanded={showsEmail}
                  style={{ background: 'none', border: 0, padding: 0, color: 'inherit', font: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
                  onClick={() => setShowsEmail(!showsEmail)}
                >
                  {showsEmail ? status.email : 'Show email'}
                </button>
              </>
            )}
          </div>
        </div>
        <div className="gv-row-wrap">
          <span className={`gv-pill ${isSignedIn && !isRunning ? 'gv-pill-ok' : ''}`}>{isRunning ? 'signing in' : ACCOUNT_STATE_LABELS[status.state]}</span>
          {status.canSignOut && !isRunning && (
            <button type="button" className="gv-btn" onClick={() => setAsksSignOut(true)}>Sign out</button>
          )}
          {methods[0] && !isRunning && (
            <button
              type="button"
              className={`gv-btn ${isSignedIn ? '' : 'gv-btn-accent'}`}
              disabled={flow.isStarting}
              aria-expanded={showsMethods}
              onClick={() => setShowsMethods(!showsMethods)}
            >
              {flow.isStarting ? 'Starting…' : isSignedIn ? 'Change account' : 'Sign in'}
            </button>
          )}
        </div>
      </div>
      {showsMethods && !isRunning && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="gv-row-wrap">
            {methods.map((method) => (
              <button key={method.id} type="button" className="gv-btn" title={method.description} onClick={() => start(method.id)}>
                <KeyRound size={12} /> {method.label}
              </button>
            ))}
          </div>
          <span className="gv-muted" style={{ fontSize: 11 }}>
            Running conversations of this account end when the sign-in starts. They go on with your next message.
          </span>
        </div>
      )}
      <SignInSteps client={client} name={name} flow={flow} onNotify={onNotify} />
      {failure && (
        <div className="gv-row-between" style={{ fontSize: 12 }}>
          <span role="alert" style={{ color: 'var(--warn)' }}>{failure.error ?? 'The sign-in did not succeed.'}</span>
          <button type="button" className="gv-btn" disabled={flow.isStarting} onClick={() => start(failure.method)}>Start again</button>
        </div>
      )}
      {status.help && <span className="gv-muted" style={{ fontSize: 12 }}>{status.help}</span>}
      {status.leftOutServers?.map((server) => (
        <div key={server} className="gv-row-between" style={{ fontSize: 12 }}>
          <span>The MCP server "{server}" is not used in GoodVibes.</span>
          <button type="button" className="gv-btn" onClick={() => void allowServer(server)}>Use it again</button>
        </div>
      ))}
      <ConfirmDialog
        open={asksSignOut}
        title={`Sign out of ${name}`}
        message="Running conversations of this account stop. Their history stays."
        confirmLabel="Sign out"
        onConfirm={() => void signOut()}
        onCancel={() => setAsksSignOut(false)}
      />
    </div>
  );
}

/** The accounts of every outside program that is installed on this host. */
export function ProgramAccounts(props: {
  readonly client: GoodVibesClient;
  readonly drivers: readonly { readonly id: DriverId }[];
  readonly onNotify: Notify;
}) {
  const { client, onNotify } = props;
  const [accounts, setAccounts] = useState<readonly ProgramAccountRef[]>([]);
  const ids = props.drivers.map(({ id }) => id).join(' ');
  useEffect(() => {
    let isCurrent = true;
    void listProgramAccounts(programCallOf(client), props.drivers).then(
      (read) => { if (isCurrent) setAccounts(read); },
      (err: unknown) => { if (isCurrent) onNotify(errMsg(err), 'error'); },
    );
    return () => { isCurrent = false; };
  }, [client, ids]);
  return (
    <>
      {accounts.map((account) => (
        <ProgramAccountCard key={programAccountKey(account)} client={client} account={account} onNotify={onNotify} />
      ))}
    </>
  );
}

export function SignInDialogFrame(props: { readonly title: string; readonly onClose: () => void; readonly children: ReactNode }) {
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: props.onClose });
  return renderInModalPortal(
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={props.onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal"
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="gv-row-between">
          <strong>{props.title}</strong>
          <button type="button" className="gv-icon-btn" aria-label="Close" onClick={props.onClose}><X size={16} /></button>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, overflowY: 'auto', minHeight: 0 }}>{props.children}</div>
      </div>
    </div>,
    portalTarget,
  );
}

/** The sign-in to the program of a conversation, over that conversation. */
export function ProgramSignInDialog(props: {
  readonly client: GoodVibesClient;
  readonly account: ProgramAccountRef;
  readonly onNotify: Notify;
  readonly onClose: () => void;
}) {
  return (
    <SignInDialogFrame title="Sign in" onClose={props.onClose}>
      <ProgramAccountCard client={props.client} account={props.account} onNotify={props.onNotify} showsAbsent onSignedIn={props.onClose} />
    </SignInDialogFrame>
  );
}
