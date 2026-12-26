/** Issues on Jira: first the open ones of the user, then what they look for. */
import { useId, useRef, useState } from 'react';
import { filledIn, type AccessField, type GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { takenOut, useKeptForm, useSending } from '../lib/kept-form.ts';
import { useReadingByItself, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useForgeList } from '../lib/use-forge-list.ts';
import { useReturns } from '../lib/use-project-remotes.ts';
import { AS_TYPED } from './FormField.tsx';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SignInForm } from './SignInForm.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

interface JiraIssue {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  readonly url?: string | undefined;
}

const SIGN_IN: readonly AccessField[] = [
  { key: 'JIRA_BASE_URL', label: 'Address of your Jira', help: 'As https://your-team.atlassian.net.' },
  { key: 'JIRA_EMAIL', label: 'Your email address there', help: 'Leave it empty for a Jira on a server of your own.' },
  { key: 'JIRA_API_TOKEN', label: 'API token', isSecret: true },
];

/** A Jira of one's own wants the token alone, so an email address that is saved for another Jira goes with the old address. */
function signInOf(typed: Readonly<Record<string, string>>): Readonly<Record<string, string | null>> {
  const entered = filledIn(typed);
  const { JIRA_BASE_URL: address, JIRA_EMAIL: email } = entered;
  const isOwn = address !== undefined && URL.canParse(address) && !/\.atlassian\.(?:net|com)$/i.test(new URL(address).hostname);
  return isOwn && email === undefined ? { ...entered, JIRA_EMAIL: null } : entered;
}

const issueId = ({ id }: JiraIssue): string => id;

const MINE = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';

/** What is looked for, in the language of Jira: that can be typed too, or the key of an issue, or just words. */
export function jqlFor(typed: string): string {
  const text = typed.trim();
  if (text === '') return MINE;
  if (/^[a-z][a-z0-9_]*-\d+$/i.test(text)) return `key = ${text.toUpperCase()}`;
  if (/[=~<>]|\b(?:in|not in)\s*\(|\b(?:is|was|changed)\b.*\b(?:empty|null|by|after|before|during|from|to)\b|\border\s+by\b/i.test(text)) return text;
  // Signs have a meaning of their own in a search for words.
  const words = text.replace(/[^\p{L}\p{M}\p{N}_.@'-]+/gu, ' ').trim();
  return words === '' ? MINE : `text ~ "${words}" ORDER BY updated DESC`;
}

export function JiraIssues({ client, isConnected, hostId, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly onNotify: Notify;
}) {
  const [typed, type] = useKeptForm(hostId, 'jira');
  const [search, setSearch] = useState('');
  /** What is shown; `presses` counts how often the person asked. */
  const [asked, setAsked] = useState({ jql: MINE, presses: 0 });
  const answered = useRef(0);
  const [isSignInOpen, setSignInOpen] = useState<boolean>();
  const { act, isBusy } = useAct(client, onNotify);
  const { tellError } = useClientCalls(client, onNotify);
  const [isSending, send] = useSending(`${hostId}:jira`, onNotify);
  const suggestions = useId();
  const { jql, presses } = asked;
  const issues = useForgeList<JiraIssue>(issueId, client, `jira ${jql}`);
  const load = (why: WhyRead): Promise<void> => issues.load(async (from, cursor) => {
    const { issues: items, nextCursor } = await from.call<{ readonly issues: readonly JiraIssue[]; readonly nextCursor?: string }>('jira.issues.search', { jql, cursor });
    return { items, nextCursor };
  }, why);
  useReadingByItself(client, isConnected, undefined, (why) => {
    const isByPerson = answered.current !== presses;
    answered.current = presses;
    void load(isByPerson ? { isByPerson, isChanged: true } : why);
  }, `${jql} ${presses} ${useReturns()}`);

  if (issues.reading?.isOff) {
    return (
      <SwitchedOff
        client={client}
        call={(method, params, options) => client?.call(method, params, options) ?? Promise.resolve()}
        moduleId="tracker-jira"
        onOn={() => void load({ isByPerson: true, isChanged: true })}
        onError={tellError}
      >
        Jira is switched off.
      </SwitchedOff>
    );
  }
  const projects = [...new Set(issues.items.map(({ key }) => key.replace(/-\d+$/, '')))];
  const project = typed['project'] ?? (projects.length === 1 ? projects[0] ?? '' : '');
  const title = typed['title'] ?? '';
  const isReady = project.trim() !== '' && title.trim() !== '';
  const isSignInNeeded = issues.reading?.code === 'SIGN_IN_NEEDED';
  const isSigningIn = isSignInOpen ?? isSignInNeeded;
  const create = (): void => {
    if (!client || !isReady) return;
    const isOut = takenOut({ title });
    void send(async () => {
      const { key } = await client.call<JiraIssue>('jira.issues.create', { projectKey: project.trim(), summary: title.trim() });
      type(isOut);
      void load({ isChanged: true });
      return `Created the issue ${key}: ${title.trim()}`;
    });
  };
  return (
    <div className="gv-dest-grid">
      <div className="gv-card gv-dest-stack">
        <form
          className="gv-row"
          onSubmit={(event) => {
            event.preventDefault();
            setAsked({ jql: jqlFor(search), presses: presses + 1 });
          }}
        >
          <input
            {...AS_TYPED}
            type="search"
            className="gv-input"
            style={{ flex: 1, minWidth: 0 }}
            aria-label="Search for issues on Jira"
            placeholder="Words, a key such as ENG-12, or JQL"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button type="submit" className="gv-btn">Search</button>
        </form>
        <strong>{jql === MINE ? 'Your Open Issues' : 'Issues Found'}{forgeListCount(issues)}</strong>
        {/* What helps without a sign-in is the form for it, which is open then. */}
        {issues.reading && <ReadingLine reading={issues.reading} what="The issues" onLoad={isSignInNeeded ? undefined : issues.goOn} />}
        <ForgeListRows list={{ ...issues, reading: undefined }} noun="issues" none={jql === MINE ? 'No open issue is assigned to you.' : 'No issue fits.'}>
          {({ key, summary, status, url }) => (
            <button type="button" className="gv-nav-item" style={{ whiteSpace: 'normal' }} disabled={!url} onClick={() => { if (url) void openExternalUrl(url); }}>
              <span style={{ overflowWrap: 'anywhere' }}><strong>{key}</strong> {summary}</span>
              <span className="gv-pill" style={{ flex: 'none' }}>{status}</span>
            </button>
          )}
        </ForgeListRows>
      </div>
      <div className="gv-card gv-dest-stack">
        <form
          className="gv-dest-stack"
          style={{ gap: 8 }}
          onSubmit={(event) => {
            event.preventDefault();
            create();
          }}
        >
          <strong>New Issue on Jira</strong>
          <div className="gv-row-wrap">
            <input
              {...AS_TYPED}
              className="gv-input"
              style={{ width: 130 }}
              aria-label="Key of the project, such as ENG"
              placeholder="Project, as ENG"
              list={suggestions}
              value={project}
              onChange={(event) => type(() => ({ project: event.target.value }))}
              onBlur={() => { if (!typed['project']?.trim()) type(() => ({ project: undefined })); }}
            />
            <datalist id={suggestions}>{projects.map((key) => <option key={key} value={key} />)}</datalist>
            <input
              className="gv-input"
              style={{ flex: 1, minWidth: 160 }}
              aria-label="Title of the new issue"
              placeholder="Title of the new issue"
              value={title}
              onChange={(event) => type(() => ({ title: event.target.value }))}
            />
            <button type="submit" className="gv-btn gv-btn-accent" disabled={!client || isSending || !isReady}>{isSending ? 'Creating…' : 'Create Issue'}</button>
          </div>
        </form>
        <details open={isSigningIn}>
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
              fields={SIGN_IN}
              isBusy={isBusy}
              onSave={(entered) => act(async () => {
                await client?.call('secrets.setAll', { secrets: signInOf(entered) });
                setSignInOpen(undefined);
                void load({ isByPerson: true, isChanged: true });
                return 'Saved the sign-in for Jira.';
              })}
            />
          </div>
        </details>
      </div>
    </div>
  );
}
