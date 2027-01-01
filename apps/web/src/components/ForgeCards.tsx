/**
 * What GitHub, GitLab and the like have on one repository, with the forms to send something there. It is the repository
 * of the open project until another one is typed, and its lists load by themselves.
 */
import { useId, useRef, useState, type ReactNode } from 'react';
import {
  branchFor, FORGE_VERDICTS, FORGES, isRefused, type Forge, type ForgeCheck, type ForgeIssues, type ForgeIssueTypes, type ForgeItem,
  type GoodVibesClient, type NewPullRequest, type ProgramRpcCall, type Review,
} from '@goodvibes/client-runtime';
import type { ForgeId, ProjectRemotes, RemoteRepository } from '@goodvibes/contracts';
import { askingInTurn, type Asker } from '../lib/sequential-passkey.ts';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { takenOut, useKeptForm, useSending, type ChangeForm, type KeptForm } from '../lib/form-draft.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { isSwitchedOff } from '../lib/rights.ts';
import { useActiveState } from '../lib/use-changes.ts';
import { useReadingByItself, useReadings, type Reading, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useForgeList, type ForgeList } from '../lib/use-forge-list.ts';
import { useNamesInEnvironment } from '../lib/use-names-in-environment.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { useProjectRemotes, useReturns } from '../lib/use-project-remotes.ts';
import { ForgeServerMismatch } from './ForgeServerMismatch.tsx';
import { Collapsible } from './Collapsible.tsx';
import { AS_TYPED } from './FormField.tsx';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SignInForm } from './SignInForm.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

interface ForgeCardsProps {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  /** The folder of the open project, `.` when none is open. */
  readonly cwd: string;
  /** Shows this forge only, whatever the project belongs to. */
  readonly forgeId?: ForgeId | undefined;
  /** Another value whenever the project may be on another branch. */
  readonly changes?: string | undefined;
  readonly onNotify: Notify;
}

interface ForgeCardProps extends Omit<ForgeCardsProps, 'forgeId' | 'changes'> {
  readonly forge: Forge;
  /** Stands in the place of its name. */
  readonly heading?: ReactNode;
  /** Missing until they are read. */
  readonly remotes: ProjectRemotes | undefined;
  /** The forge is reached with something else from now on. */
  readonly onSignedIn: () => void;
}

/** Two checks can have the same name. */
interface ShownCheck extends ForgeCheck {
  readonly id: string;
}

/** Something on the card that loads by itself. */
interface Part {
  readonly label: string;
  readonly reading: Reading | undefined;
  readonly load: (why: WhyRead, asker?: Asker) => Promise<void>;
}

const NO_REVIEW: KeptForm = { reviewed: undefined, reviewedAt: undefined, verdict: undefined, review: undefined };

const itemId = ({ id }: ForgeItem): number => id;
const checkId = ({ id }: ShownCheck): string => id;
const callOf = (from: Asker): ProgramRpcCall => (method, params, options) => from.call(method, params, options);
const lower = (text: string): string => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

/** This server has nothing of the kind, as Bitbucket has no issues any more, or an older GoodVibes can't read it. */
const isMissingThere = (reading: Reading | undefined): boolean => reading?.code === 'NOT_ON_THIS_SERVER' || reading?.isOff === true;

const isTrouble = (reading: Reading | undefined): reading is Reading => reading !== undefined && reading.code !== 'BRANCH_NOT_THERE';

/** It could not be read yet, and why is said above all the lists. */
const isStillOut = ({ isLoaded, reading }: Pick<ForgeList<unknown>, 'isLoaded' | 'reading'>): boolean => !isLoaded && isTrouble(reading);

/** "Pull requests, issues and checks" */
function together(labels: readonly string[]): string {
  const [first = '', ...rest] = labels;
  const last = rest.map(lower).pop();
  return last === undefined ? first : `${[first, ...rest.slice(0, -1).map(lower)].join(', ')} and ${last}`;
}

/** The parts that wait for the same or have the same problem, so that it is said once. */
function troublesOf(parts: readonly Part[]): ReadonlyArray<{ readonly reading: Reading; readonly parts: readonly Part[] }> {
  const troubles = new Map<string, { readonly reading: Reading; readonly parts: Part[] }>();
  for (const part of parts) {
    const { reading } = part;
    if (!isTrouble(reading)) continue;
    const said = reading.awaits ?? reading.problem ?? reading.waits ?? '';
    const same = troubles.get(said);
    if (same) same.parts.push(part);
    else troubles.set(said, { reading, parts: [part] });
  }
  return [...troubles.values()];
}

/** The forges that the open project belongs to. When it belongs to none, one can be picked to look at another repository. */
export function ForgeCards({ forgeId, changes, ...card }: ForgeCardsProps) {
  const { client, isConnected, hostId, cwd } = card;
  const { remotes, reading, load } = useProjectRemotes(client, isConnected, cwd, changes);
  const modulesOff = useActiveState((state) => state.modulesOff);
  const [{ picked = 'github' }, pick] = useKeptForm(hostId, `forge:${cwd}`);
  const own = FORGES.filter(({ id }) => (forgeId ? id === forgeId : remotes?.repositories.some(({ forge }) => forge === id)));
  const isPicking = own.length === 0 && remotes !== undefined;
  const picker = isPicking && (
    <select className="gv-select" aria-label="Where the repository is" value={picked} onChange={(event) => pick(() => ({ picked: event.target.value }))}>
      {FORGES.filter(({ moduleId }) => !isSwitchedOff({ modulesOff }, moduleId)).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select>
  );
  return (
    <>
      {reading && !reading.isOff && <LoadStatusLine reading={reading} what="The repositories of this project" onLoad={() => load()} />}
      {(isPicking ? FORGES.filter(({ id }) => id === picked) : own).map((forge) => (
        <ForgeCard
          {...card}
          key={`${hostId} ${cwd} ${forge.id}`}
          forge={forge}
          heading={picker || undefined}
          remotes={remotes}
          onSignedIn={() => load({ isByPerson: true, isChanged: true })}
        />
      ))}
    </>
  );
}

function ForgeCard({ forge, heading, client, isConnected, hostId, cwd, remotes, onSignedIn, onNotify }: ForgeCardProps) {
  const formName = `${forge.id}:${cwd}`;
  const [typed, type] = useKeptForm(hostId, formName);
  /** The repository that is shown while another one is typed. */
  const [held, setHeld] = useState<string>();
  const [isSignInOpen, setSignInOpen] = usePlaceState<boolean | undefined>(`fold.signIn ${formName}`, undefined);
  const signInPart = useRef<HTMLDetailsElement>(null);
  /** How often something could not be sent without a sign-in. Its fields are below the lists, so they are brought into view. */
  const [refusals, setRefusals] = useState(0);
  useOnChange([refusals], () => {
    const part = signInPart.current;
    if (!part) return;
    // The button that was pressed would get the focus back, and the view would go with it.
    if (!document.activeElement?.matches('input, textarea, select')) part.querySelector('summary')?.focus({ preventScroll: true });
    part.scrollIntoView({ block: 'nearest' });
  });
  const [isReviewBegun, setReviewBegun] = useState(false);
  const { act, isBusy } = useAct(client, onNotify);
  const { tellError } = useClientCalls(client, onNotify);
  const suggestions = useId();

  const own = (remotes?.repositories ?? []).filter((one) => one.forge === forge.id);
  const names = [...new Set(own.map(forge.writeRepository))];
  const [first] = own;
  const [firstName = ''] = names;
  const written = held === undefined ? typed['repository'] || firstName : typed['repository'] ?? '';
  const repository = (held ?? written).trim();
  const at = own.find((one) => forge.writeRepository(one) === repository);
  const branch = at && at === first ? remotes?.branch : undefined;
  const isPlaced = remotes !== undefined && forge.isRepository(repository);
  const isElsewhere = isPlaced && at?.isSetUp === false;
  const isShown = isPlaced && !isElsewhere;

  const nameOf = (label: string): string => [forge.id, at?.server ?? '', label, repository].join(' ');
  const checks = useForgeList<ShownCheck>(checkId, client, `${nameOf('checks')} ${branch ?? ''}`);
  // A forge has the same lists at every render, and a card stays with its forge.
  const lists = forge.lists.map(({ label, readPage }) => {
    const list = useForgeList<ForgeItem>(itemId, client, nameOf(label));
    const load = (why: WhyRead, asker?: Asker): Promise<void> => list.load((from, cursor) => readPage(callOf(from), repository, cursor), why, asker);
    return { label, list, reading: list.reading, load };
  });
  const { readChecks, sendReview } = forge;
  const loadChecks = readChecks && ((why: WhyRead, asker?: Asker): Promise<void> => checks.load(async (from) => {
    const read = await readChecks(callOf(from), repository, branch);
    return { items: read.map((check, i) => ({ ...check, id: `${i} ${check.name}` })) };
  }, why, asker));
  const all: readonly Part[] = [...lists, ...(loadChecks ? [{ label: 'Checks', reading: checks.reading, load: loadChecks }] : [])];
  const parts = all.filter(({ reading }) => !isMissingThere(reading));
  const load = (wanted: readonly Part[], why: WhyRead): void => {
    if (!client) return;
    // Several that need the passkey ask for it in turn, and no more once the person closed the question.
    const asker = why.isByPerson ? askingInTurn(client) : undefined;
    for (const part of wanted) void part.load(why, asker);
  };
  useReadingByItself(client, isConnected, undefined, (why) => {
    if (isShown) load(parts, why);
  }, [nameOf(''), branch ?? '', isShown, useReturns()].join(' '));

  const [isModuleOff, setModuleOff] = useState(false);
  const { read } = useReadings(client);
  // That server is asked for nothing yet, so the lists don't tell whether the module is on.
  useReadingByItself(client, isConnected && isElsewhere, undefined, () => {
    void read<{ readonly modules: ReadonlyArray<{ readonly id: string; readonly enabled: boolean }> }>('modules', 'modules.list', {}, ({ modules }) => {
      setModuleOff(modules.find(({ id }) => id === forge.moduleId)?.enabled === false);
    });
  });

  const troubles = isShown ? troublesOf(parts) : [];
  const needsSignIn = isElsewhere || troubles.some(({ reading }) => reading.code === 'SIGN_IN_NEEDED');
  const isSigningIn = isSignInOpen ?? needsSignIn;
  const inEnvironment = useNamesInEnvironment(client, isSigningIn);

  if (isElsewhere ? isModuleOff : all.every(({ reading }) => reading?.isOff)) {
    return (
      <ModuleOffNotice
        client={client}
        call={(method, params, options) => client?.call(method, params, options) ?? Promise.resolve()}
        moduleId={forge.moduleId}
        onOn={() => {
          setModuleOff(false);
          if (isShown) load(all, { isByPerson: true, isChanged: true });
        }}
        onError={tellError}
      >
        {heading ?? forge.name} is switched off.
      </ModuleOffNotice>
    );
  }
  const endTyping = (): void => {
    setHeld(undefined);
    if (written.trim() === '' || written.trim() === firstName) type(() => ({ repository: undefined }));
  };
  /** What needs a sign-in to be sent opens the fields for it, also where all can be read without one. */
  const sending = async <T,>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (err) {
      if (isRefused(err, 'SIGN_IN_NEEDED')) {
        setSignInOpen(true);
        setRefusals((n) => n + 1);
      }
      throw err;
    }
  };
  const beginReview = ({ id }: ForgeItem): void => {
    setReviewBegun(true);
    type(() => ({ reviewed: String(id), reviewedAt: repository }));
  };
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 10 }} data-testid={`forge-${forge.id}`}>
      <div className="gv-row-wrap">
        {heading ?? <strong>{forge.name}</strong>}
        <input
          {...AS_TYPED}
          className="gv-input"
          style={{ flex: 1, minWidth: 160 }}
          aria-label={`Repository on ${forge.name}, as ${forge.example}`}
          placeholder={forge.example}
          list={names.length > 1 ? suggestions : undefined}
          value={written}
          onChange={({ target: { value } }) => {
            // One that was picked from the list is whole.
            setHeld(names.includes(value) ? undefined : held ?? repository);
            type(() => ({ repository: value }));
          }}
          onBlur={endTyping}
          onKeyDown={(event) => { if (event.key === 'Enter') endTyping(); }}
        />
        {names.length > 1 && <datalist id={suggestions}>{names.map((name) => <option key={name} value={name} />)}</datalist>}
      </div>
      {remotes !== undefined && !isPlaced && (
        <div className="gv-muted">
          {repository
            ? `A repository on ${forge.name} is written as ${forge.example}.`
            : `${cwd && cwd !== '.' ? `GoodVibes found no repository of this project on ${forge.name}. ` : ''}Type one as ${forge.example}, or enter the address of your own server under "Sign-in".`}
        </div>
      )}
      {isElsewhere && at && <ForgeServerMismatch server={at.server} forge={forge.name} />}
      {troubles.map(({ reading, parts: wanted }) => (
        <LoadStatusLine
          key={wanted.map(({ label }) => label).join()}
          reading={reading}
          what={together(wanted.map(({ label }) => label))}
          // What helps then is the sign-in, which is open below. After it they are read again.
          onLoad={reading.code === 'SIGN_IN_NEEDED' ? undefined : () => load(wanted, { isByPerson: true })}
        />
      ))}
      {isShown && readChecks && !isMissingThere(checks.reading) && !isStillOut(checks) && <Checks name={formName} list={checks} branch={branch} />}
      {isShown && lists.map(({ label, list, reading, load: loadList }, i) => !isMissingThere(reading) && (
        <div key={label} className="gv-dest-stack" style={{ gap: 6 }}>
          {!isStillOut(list) && (
            <>
              <strong>{label}{forgeListCount(list)}</strong>
              <ForgeListRows list={{ ...list, reading: undefined }} noun={lower(label)}>
                {(item) => <ItemRow item={item} onReview={sendReview && i === 0 ? () => beginReview(item) : undefined} />}
              </ForgeListRows>
            </>
          )}
          {i === 0 && sendReview && typed['reviewed'] && typed['reviewedAt'] === repository && (
            <ReviewForm
              name={`${hostId}:${formName}:review`}
              number={Number(typed['reviewed'])}
              isBegun={isReviewBegun}
              typed={typed}
              type={type}
              onSend={client ? (review) => sending(sendReview(callOf(client), repository, review)) : undefined}
              forge={forge}
              onNotify={onNotify}
            />
          )}
          {i === 0 && (!isStillOut(list) || typed['title']) && (
            <PullRequestForm
              name={`${hostId}:${formName}:new`}
              typed={typed}
              type={type}
              at={at}
              branchInto={(mainBranch) => branchFor(at, first, remotes?.branch, mainBranch)}
              forge={forge}
              repository={repository}
              client={client}
              isConnected={isConnected}
              onSend={client ? async (pullRequest) => {
                const created = await sending(forge.createPullRequest(callOf(client), repository, pullRequest));
                void loadList({ isChanged: true });
                return created;
              } : undefined}
              onNotify={onNotify}
            />
          )}
          {i === 1 && forge.issues && (!isStillOut(list) || typed['issueTitle']) && (
            <IssueForm
              name={`${hostId}:${formName}:issue`}
              typed={typed}
              type={type}
              forge={forge}
              issues={forge.issues}
              repository={repository}
              client={client}
              isConnected={isConnected}
              onSend={client ? async (create) => {
                const created = await sending(create(callOf(client)));
                void loadList({ isChanged: true });
                return created;
              } : undefined}
              onNotify={onNotify}
            />
          )}
        </div>
      ))}
      <details ref={signInPart} open={isSigningIn}>
        <summary
          onClick={(event) => {
            event.preventDefault();
            setSignInOpen(!isSigningIn);
          }}
        >
          Sign-in
        </summary>
        <div style={{ marginTop: 8 }}>
          <SignInForm
            fields={forge.signIn}
            inEnvironment={inEnvironment}
            given={isElsewhere && at ? { [forge.serverField]: at.server } : undefined}
            isBusy={isBusy}
            onSave={(entered) => act(async () => {
              if (!client) return '';
              const note = await forge.saveSignIn(callOf(client), entered);
              setSignInOpen(undefined);
              onSignedIn();
              // Another server may have what this one has not.
              if (isShown) load(all, { isByPerson: true, isChanged: true });
              return [`Saved the sign-in for ${forge.name}.`, note].filter(Boolean).join(' ');
            })}
          />
        </div>
      </details>
    </div>
  );
}

function ItemRow({ item: { name, title, state, url }, onReview }: { readonly item: ForgeItem; readonly onReview?: (() => void) | undefined }) {
  return (
    <div className="gv-row-between">
      <button type="button" className="gv-nav-item" style={{ whiteSpace: 'normal', minWidth: 0 }} onClick={() => void openExternalUrl(url)}>
        <span style={{ overflowWrap: 'anywhere' }}>{name} {title}</span>
        <span className="gv-pill">{state}</span>
      </button>
      {onReview && <button type="button" className="gv-btn" style={{ flex: 'none' }} aria-label={`Review ${name}`} onClick={onReview}>Review</button>}
    </div>
  );
}

/** Those that say something first; the ones that passed are only counted until they are opened. */
function Checks({ name, list, branch }: { readonly name: string; readonly list: ForgeList<ShownCheck>; readonly branch: string | undefined }) {
  const { items, isLoaded, reading } = list;
  const passed = items.filter(({ hasPassed }) => hasPassed);
  const others = items.filter(({ hasPassed }) => !hasPassed).sort((a, b) => Number(b.hasFailed) - Number(a.hasFailed));
  const row = ({ id, name, state, hasPassed, hasFailed, url }: ShownCheck) => (
    <button key={id} type="button" className="gv-nav-item" data-row={id} disabled={!url} onClick={() => { if (url) void openExternalUrl(url); }}>
      <span>{name}</span>
      <span className={`gv-pill ${hasPassed ? 'gv-pill-ok' : hasFailed ? 'gv-pill-danger' : ''}`}>{state}</span>
    </button>
  );
  return (
    <div className="gv-dest-stack" style={{ gap: 6 }}>
      <strong style={{ overflowWrap: 'anywhere' }}>{branch === undefined ? 'Checks' : `Checks of ${branch}`}{forgeListCount(list)}</strong>
      {reading?.code === 'BRANCH_NOT_THERE' && <div className="gv-muted">{reading.problem}</div>}
      {items.length === 0
        ? <ForgeListRows list={{ ...list, reading: undefined }} noun="checks">{row}</ForgeListRows>
        : isLoaded && others.length > 0 && <div className="gv-long-list">{others.map(row)}</div>}
      {passed.length > 0 && (
        <Collapsible name={`checks.passed ${name}`} title={`${passed.length} passed`}>
          <div className="gv-long-list">{passed.map(row)}</div>
        </Collapsible>
      )}
    </div>
  );
}

interface FormProps {
  /** Names what is sent, so that it goes out once. */
  readonly name: string;
  readonly forge: Forge;
  readonly typed: KeptForm;
  readonly type: (change: ChangeForm) => void;
  readonly onNotify: Notify;
}

function ReviewForm({ name, forge, number, isBegun, typed, type, onSend, onNotify }: FormProps & {
  readonly number: number;
  /** The person has just pressed the button for it, so the text comes next. */
  readonly isBegun: boolean;
  readonly onSend: ((review: Review) => Promise<void>) | undefined;
}) {
  const [isSending, send] = useSending(name, onNotify);
  const verdict = FORGE_VERDICTS.find(([one]) => one === typed['verdict'])?.[0] ?? 'COMMENT';
  const text = typed['review'] ?? '';
  const isSaid = verdict === 'APPROVE' || text.trim() !== '';
  const submit = (): void => {
    if (!onSend || !isSaid) return;
    const isOut = takenOut({ review: text });
    void send(async () => {
      await onSend({ number, verdict, text: text.trim() });
      type((now) => {
        const { review } = isOut(now);
        // It goes on when more was typed meanwhile.
        return review ? { review } : NO_REVIEW;
      });
      return `Your review of #${number} is on ${forge.name}.`;
    });
  };
  return (
    <form
      data-kept
      className="gv-dest-stack"
      style={{ gap: 6 }}
      data-testid="forge-review-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="gv-row-wrap">
        <strong>Review of #{number}</strong>
        <select className="gv-select" aria-label="What the review says" value={verdict} onChange={(event) => type(() => ({ verdict: event.target.value }))}>
          {FORGE_VERDICTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      <textarea
        key={number}
        autoFocus={isBegun}
        className="gv-input"
        rows={3}
        aria-label="Text of the review"
        placeholder={verdict === 'APPROVE' ? 'What you want to say (if you like)' : 'What you want to say'}
        value={text}
        onChange={(event) => type(() => ({ review: event.target.value }))}
      />
      <div className="gv-row-wrap">
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isSending || !onSend || !isSaid}>{isSending ? 'Sending…' : 'Send Review'}</button>
        <button type="button" className="gv-btn" onClick={() => type(() => NO_REVIEW)}>Cancel</button>
      </div>
    </form>
  );
}

function PullRequestForm({ name, forge, typed, type, at, branchInto, repository, client, isConnected, onSend, onNotify }: FormProps & {
  /** The remote of the project that leads to the repository, if there is one. */
  readonly at: RemoteRepository | undefined;
  /** The branch with the changes until another is typed, when they go into this one. */
  readonly branchInto: (mainBranch: string) => string;
  readonly repository: string;
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onSend: ((pullRequest: NewPullRequest) => Promise<ForgeItem>) | undefined;
}) {
  const [isSending, send] = useSending(name, onNotify);
  const title = typed['title'] ?? '';
  const [found, setFound] = useState<{ readonly repository: string; readonly mainBranch: string }>();
  const { load } = useReadings(client);
  const isAsked = title !== '' && at?.mainBranch === undefined;
  useReadingByItself(client, isConnected, undefined, () => {
    if (!isAsked) return;
    void load('main branch', async (asker, isNewest) => {
      const mainBranch = await forge.readMainBranch(callOf(asker), repository);
      if (!isNewest()) return false;
      setFound({ repository, mainBranch });
      return true;
    });
  }, `${isAsked} ${repository}`);
  const into = at?.mainBranch ?? (found?.repository === repository ? found.mainBranch : '');
  const from = into && branchInto(into);
  const sourceBranch = (typed['from'] || from).trim();
  const targetBranch = (typed['into'] || into).trim();
  const isReady = title.trim() !== '' && sourceBranch !== '' && targetBranch !== '';
  const submit = (): void => {
    if (!onSend || !isReady) return;
    const isOut = takenOut({ title, from: typed['from'], into: typed['into'], description: typed['description'] });
    void send(async () => {
      const created = await onSend({ title: title.trim(), sourceBranch, targetBranch, description: typed['description']?.trim() ?? '' });
      type(isOut);
      return `Created the ${forge.pullRequest} ${created.name}: ${created.title}`;
    });
  };
  const branchField = (field: 'from' | 'into', label: string, usual: string) => (
    <label className="gv-row" style={{ flex: '1 1 140px', minWidth: 0 }}>
      {label}
      <input
        {...AS_TYPED}
        className="gv-input"
        style={{ flex: 1, minWidth: 0 }}
        aria-label={field === 'from' ? 'Branch with the changes' : 'Branch they go into'}
        placeholder={usual || 'branch'}
        value={typed[field] ?? usual}
        onChange={(event) => type(() => ({ [field]: event.target.value }))}
        onBlur={() => { if (!typed[field]?.trim()) type(() => ({ [field]: undefined })); }}
      />
    </label>
  );
  return (
    <form
      data-kept
      className="gv-dest-stack"
      style={{ gap: 6 }}
      data-testid="forge-new-pull-request"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <input
        className="gv-input"
        aria-label={`Title of a new ${forge.pullRequest}`}
        placeholder={`New ${forge.pullRequest}: title`}
        value={title}
        onChange={(event) => type(() => ({ title: event.target.value }))}
      />
      {title !== '' && (
        <>
          <div className="gv-row-wrap">
            {branchField('from', 'From', from)}
            {branchField('into', 'Into', into)}
          </div>
          <textarea
            className="gv-input"
            rows={3}
            aria-label={`Description of the new ${forge.pullRequest}`}
            placeholder="Description (if you like)"
            value={typed['description'] ?? ''}
            onChange={(event) => type(() => ({ description: event.target.value }))}
          />
          <span>
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isSending || !onSend || !isReady}>{isSending ? 'Creating…' : 'Create'}</button>
          </span>
        </>
      )}
    </form>
  );
}

function IssueForm({ name, typed, type, issues, repository, client, isConnected, onSend, onNotify }: FormProps & {
  readonly issues: ForgeIssues;
  readonly repository: string;
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Makes it with `create`, and shows it in the list. */
  readonly onSend: ((create: (call: ProgramRpcCall) => Promise<ForgeItem>) => Promise<ForgeItem>) | undefined;
}) {
  const { noun, readTypes, create } = issues;
  const [isSending, send] = useSending(name, onNotify);
  const [known, setKnown] = useState<ForgeIssueTypes & { readonly repository: string }>();
  const { readings, load } = useReadings(client);
  const title = typed['issueTitle'] ?? '';
  const isOpen = title !== '';
  const loadTypes = (why: WhyRead): void => {
    if (!readTypes || !isOpen) return;
    void load('types', async (from, isNewest) => {
      const listed = await readTypes(callOf(from), repository);
      if (!isNewest()) return false;
      setKnown({ ...listed, repository });
      return true;
    }, why);
  };
  useReadingByItself(client, isConnected, undefined, loadTypes, `${isOpen} ${repository}`);
  const types = known?.repository === repository ? known : undefined;
  const chosen = typed['issueType'] ?? '';
  const issueType = types && (types.types.includes(chosen) ? chosen : types.preset);
  const submit = (): void => {
    if (!onSend || title.trim() === '') return;
    const isOut = takenOut({ issueTitle: title, issueText: typed['issueText'] });
    void send(async () => {
      const issue = { title: title.trim(), description: typed['issueText']?.trim() ?? '', type: issueType };
      const created = await onSend((call) => create(call, repository, issue));
      type(isOut);
      return `Created ${noun === 'issue' ? `the issue ${created.name}` : created.name}: ${created.title}`;
    });
  };
  return (
    <form
      data-kept
      className="gv-dest-stack"
      style={{ gap: 6 }}
      data-testid="forge-new-issue"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <input
        className="gv-input"
        aria-label={`Title of a new ${noun}`}
        placeholder={`New ${noun}: title`}
        value={title}
        onChange={(event) => type(() => ({ issueTitle: event.target.value }))}
      />
      {isOpen && (
        <>
          {readings['types'] && <LoadStatusLine reading={readings['types']} what="The types" onLoad={() => loadTypes({ isByPerson: true })} />}
          {types && (
            <select className="gv-select" aria-label={`Type of the new ${noun}`} value={issueType} onChange={(event) => type(() => ({ issueType: event.target.value }))}>
              {types.types.map((one) => <option key={one} value={one}>{one}</option>)}
            </select>
          )}
          <textarea
            className="gv-input"
            rows={3}
            aria-label={`Description of the new ${noun}`}
            placeholder="Description (if you like)"
            value={typed['issueText'] ?? ''}
            onChange={(event) => type(() => ({ issueText: event.target.value }))}
          />
          <span>
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isSending || !onSend || title.trim() === ''}>{isSending ? 'Creating…' : 'Create'}</button>
          </span>
        </>
      )}
    </form>
  );
}
