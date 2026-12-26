/** Signing in to the outside programs: one view for every step, in the settings and over a conversation. */
import { Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound, X } from 'lucide-react';
import {
  answerProgramSignIn,
  cancelProgramSignIn,
  chooseForProgramServer,
  followProgramSignIn,
  loadProgramAccount,
  signOutOfProgram,
  startProgramSignIn,
  type GoodVibesClient,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  ACCOUNT_STATE_LABELS,
  isSignInLink,
  isSignInOver,
  programAccountLine,
  programKey,
  type ProgramAccountStatus,
  type ProgramRef,
  type ProgramSignIn,
  type SignInAnswer,
  type SignInField,
} from '@goodvibes/contracts/programs';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { lazy } from '../lib/lazy-part.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeCopyText } from '../lib/safe-browser.ts';
import { isStepUpCancelledError, isStepUpRequiredError, quietly } from '../lib/step-up-rpc.ts';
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
  /** How far it is, by a press; missing while that is noticed by itself. */
  readonly look: (() => void) | undefined;
}

interface SignInView {
  readonly client: GoodVibesClient;
  followed?: string | undefined;
  readonly opened: Set<string>;
  /** A look that waits for a press, or for how the sign-in ended if another answer tells. */
  look?: ((known?: ProgramSignIn) => void) | undefined;
}

/** Follows a sign-in while the view is open. Closing the view does not end it. */
export function useSignInFlow(client: GoodVibesClient | null, onOver: (signIn: ProgramSignIn) => void): SignInFlow {
  const [signIn, setSignIn] = useState<ProgramSignIn>();
  const [problem, setProblem] = useState<string>();
  const [isStarting, setStarting] = useState(false);
  const [waitsForPress, setWaitsForPress] = useState(false);
  const view = useRef<SignInView | null>(null);
  const latestOnOver = useRef(onOver);
  latestOnOver.current = onOver;

  useEffect(() => {
    if (!client) return undefined;
    const current: SignInView = { client, opened: new Set<string>() };
    view.current = current;
    setSignIn(undefined);
    setProblem(undefined);
    setStarting(false);
    setWaitsForPress(false);
    return () => { if (view.current === current) view.current = null; };
  }, [client]);

  const open = (url: string): void => {
    view.current?.opened.add(url);
    void openExternalUrl(url);
  };

  /** Looks by itself as long as that doesn't need the passkey. Where it does, each look waits for a press. */
  const lookIn = (at: SignInView): ProgramRpcCall => {
    let needsPress = false;
    return async (method, params, options) => {
      if (!needsPress) {
        try {
          return await quietly(at.client)(method, params, options);
        } catch (err) {
          if (!isStepUpRequiredError(err)) throw err;
          needsPress = true;
        }
      }
      const known = await new Promise<ProgramSignIn | undefined>((resolve) => {
        at.look = resolve;
        if (view.current === at) setWaitsForPress(true);
      });
      at.look = undefined;
      if (view.current === at) setWaitsForPress(false);
      return known ? { signIn: known } : at.client.call(method, params, options);
    };
  };

  const follow = async (begun: ProgramSignIn, opensPages: boolean): Promise<void> => {
    const at = view.current;
    if (!at || at.followed === begun.id) return;
    at.followed = begun.id;
    const isGone = (): boolean => view.current !== at || at.followed !== begun.id;
    const ended = await followProgramSignIn(lookIn(at), begun, (state) => {
      if (isGone()) return;
      setSignIn(state);
      const { step } = state;
      if (opensPages && step?.kind === 'page' && !step.needsConsent && isSignInLink(step.url) && !at.opened.has(step.url)) open(step.url);
    }, isGone);
    if (isGone()) return;
    at.followed = undefined;
    // An answer that came after the end was refused; how the sign-in ended is what counts.
    setProblem(undefined);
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
      if (isSignInOver(next)) view.current?.look?.(next);
    }),
    cancel: () => void attempt(async (at) => {
      if (!signIn) return;
      await cancelProgramSignIn(programCallOf(at), signIn.id);
      view.current?.look?.({ ...signIn, state: 'cancelled' });
    }),
    open,
    look: waitsForPress ? () => view.current?.look?.() : undefined,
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
  const look = flow.look && (
    <div className="gv-row-wrap" style={{ fontSize: 12 }}>
      <span className="gv-muted">Over this connection, GoodVibes needs your passkey to see how the sign-in goes on.</span>
      <button type="button" className="gv-btn" onClick={flow.look}>Look now</button>
    </div>
  );
  if (signIn.isElsewhere) {
    return (
      <>
        <span className="gv-muted" role="status" style={{ fontSize: 12 }}>A sign-in is running on another device.</span>
        {look}
      </>
    );
  }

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
      {look}
      {problem}
    </div>
  );
}

/** The account of one program: how it stands, the ways to sign in, and the sign-in that runs. */
export function ProgramAccountCard(props: {
  readonly client: GoodVibesClient;
  readonly program: ProgramRef;
  readonly onNotify: Notify;
  /** Without it a program that is not installed is left out. */
  readonly showsAbsent?: boolean | undefined;
  /** The ways to sign in are shown at once. */
  readonly beginsWithSignIn?: boolean | undefined;
  readonly onSignedIn?: (() => void) | undefined;
  readonly onStatus?: ((status: ProgramAccountStatus) => void) | undefined;
  readonly controls?: ReactNode;
  /** Below the account: what else there is to say about it. */
  readonly children?: ReactNode;
}) {
  const { client, program, onNotify } = props;
  const [status, setStatus] = useState<ProgramAccountStatus>();
  const [loadProblem, setLoadProblem] = useState<string>();
  const [showsMethods, setShowsMethods] = useState(props.beginsWithSignIn === true);
  const [showsEmail, setShowsEmail] = useState(false);
  const [asksSignOut, setAsksSignOut] = useState(false);
  /** The account that is shown, new for each program and client; none once this is gone. */
  const shown = useRef<object>(undefined);
  const call = programCallOf(client);

  const load = async (): Promise<ProgramAccountStatus | undefined> => {
    const account = shown.current;
    const isGone = (): boolean => !account || shown.current !== account;
    try {
      return await loadProgramAccount(call, program, (read) => {
        setStatus(read);
        setLoadProblem(undefined);
        props.onStatus?.(read);
      }, isGone);
    } catch (err) {
      if (!isGone()) setLoadProblem(errMsg(err));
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
    shown.current = {};
    void loadAndFollow();
    return () => { shown.current = undefined; };
  }, [client, programKey(program.driverId, program.acpAgentId)]);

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
  const failure = !isRunning && ended?.state === 'failed' && !ended.isElsewhere ? ended : undefined;
  const start = (method: string): void => {
    setShowsMethods(false);
    flow.begin(() => startProgramSignIn(call, program, { method, remote: isRemoteClient(client) }));
  };
  const signOut = async (): Promise<void> => {
    setAsksSignOut(false);
    try {
      await signOutOfProgram(call, program);
      onNotify(`Signed out of ${name}.`, 'info');
      await load();
      await client.refreshDrivers();
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const allowServer = async (server: string): Promise<void> => {
    try {
      await chooseForProgramServer(call, { driverId: status.driverId, name: server }, 'use');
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
            {[saysMore ? line : '', status.version ?? ''].filter(Boolean).join(' · ')}
            {status.email && (
              <>
                {(saysMore || status.version) && ' · '}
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
          <span className={`gv-pill ${isSignedIn && !isRunning ? 'gv-pill-ok' : ''}`}>{isRunning ? 'signing in' : status.isStarting ? 'starting' : ACCOUNT_STATE_LABELS[status.state]}</span>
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
          {props.controls}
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
      {props.children}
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
  readonly program: ProgramRef;
  readonly onNotify: Notify;
  readonly onClose: () => void;
}) {
  return (
    <SignInDialogFrame title="Sign in" onClose={props.onClose}>
      <ProgramAccountCard client={props.client} program={props.program} onNotify={props.onNotify} showsAbsent onSignedIn={props.onClose} />
    </SignInDialogFrame>
  );
}
