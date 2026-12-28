/** Issues on Jira: first the open ones of the user, then what they look for, and a new one. */
import { useEffect, useId, useRef, useState } from 'react';
import {
  createJiraIssue,
  JIRA_SIGN_IN,
  jiraProjectsOf,
  jiraSearchFor,
  jiraSignInOf,
  jiraTitleProblem,
  jiraTypeOf,
  MY_OPEN_JIRA_ISSUES,
  readJiraIssues,
  type GoodVibesClient,
  type JiraIssue,
  type JiraIssueTypes,
} from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { takenOut, useKeptForm, useSending } from '../lib/kept-form.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useForgeList } from '../lib/use-forge-list.ts';
import { useReturns } from '../lib/use-project-remotes.ts';
import { AS_TYPED, WARNING } from './FormField.tsx';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SignInDetails } from './SignInDetails.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

const CHANGED: WhyRead = { isByPerson: true, isChanged: true };

const issueId = ({ id }: JiraIssue): string => id;

export function JiraIssues({ client, isConnected, hostId, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly onNotify: Notify;
}) {
  const [typed, type] = useKeptForm(hostId, 'jira');
  const [search, setSearch] = useState('');
  /** What is shown; `presses` counts how often the person asked. */
  const [asked, setAsked] = useState({ ...jiraSearchFor(''), presses: 0 });
  const answered = useRef(0);
  /** What an issue can be in the projects that were asked, by their keys. */
  const [typesOf, setTypesOf] = useState<Readonly<Record<string, JiraIssueTypes | undefined>>>({});
  const [isTypingProject, setTypingProject] = useState(false);
  const { readings, read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify, () => setTypesOf({}));
  const [isSending, send] = useSending(`${hostId}:jira`, onNotify);
  const suggestions = useId();
  const { jql, presses } = asked;
  const issues = useForgeList<JiraIssue>(issueId, client, `jira ${jql}`);
  /** What stands above the hits of a search. */
  const [above, setAbove] = useState<{ readonly jql: string; readonly note?: string | undefined }>();
  const load = (why: WhyRead): Promise<void> => (
    issues.load(async (from, cursor) => {
      const page = await readJiraIssues((method, params) => from.call(method, params), asked, cursor);
      if (cursor === '') setAbove({ jql, note: page.note });
      return page;
    }, why)
  );
  useReadingByItself(client, isConnected, undefined, (why) => {
    const isByPerson = answered.current !== presses;
    answered.current = presses;
    void load(isByPerson ? { isByPerson, isChanged: true } : why);
  }, `${jql} ${presses} ${useReturns()}`);

  const projects = jiraProjectsOf(issues.items);
  const isBegun = Boolean(typed['title']?.trim() || typed['type']);
  const isLeftEmpty = typed['project'] === '' && (isTypingProject || isBegun);
  const project = typed['project'] || (projects.length === 1 && !isLeftEmpty ? projects[0] ?? '' : '');
  // Once something else is filled in, the project stays, whatever is looked for and found then.
  const isToStay = isBegun && issues.isLoaded && typed['project'] === undefined;
  useEffect(() => { if (isToStay) type(() => ({ project })); }, [isToStay]);
  const projectKey = project.trim().toUpperCase();
  /** The project whose types are read. Nobody means the one whose key is only half typed. */
  const chosenProject = isTypingProject && !projects.includes(projectKey) ? '' : projectKey;
  const loadTypes = (why: WhyRead): void => {
    if (chosenProject === '') return;
    void read<JiraIssueTypes>(chosenProject, 'jira.issueTypes.list', { projectKey: chosenProject }, (types) => setTypesOf((all) => ({ ...all, [chosenProject]: types })), why);
  };
  useReadingByItself(client, isConnected, undefined, loadTypes, chosenProject);
  const loadAll = (): void => {
    void load(CHANGED);
    loadTypes(CHANGED);
  };

  if (issues.reading?.isOff) {
    return (
      <SwitchedOff
        client={client}
        call={(method, params, options) => client?.call(method, params, options) ?? Promise.resolve()}
        moduleId="tracker-jira"
        onOn={loadAll}
        onError={tellError}
      >
        Jira is switched off.
      </SwitchedOff>
    );
  }
  const types = typesOf[projectKey];
  const typesReading = readings[chosenProject];
  const issueType = types && jiraTypeOf(types, typed['type']);
  const parent = typed['parent'] ?? '';
  const title = typed['title'] ?? '';
  const titleProblem = jiraTitleProblem(title);
  const isReady = projectKey !== '' && title.trim() !== '' && titleProblem === undefined && (!issueType?.isSubtask || parent.trim() !== '');
  const isSignInNeeded = issues.reading?.code === 'SIGN_IN_NEEDED';
  const create = (): void => {
    if (!client || !isReady) return;
    const isOut = takenOut({ title });
    void send(async () => {
      const { key } = await createJiraIssue((method, params) => client.call(method, params), { project, title, type: typed['type'], parent }, types);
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
            setAsked({ ...jiraSearchFor(search), presses: presses + 1 });
          }}
        >
          <input
            {...AS_TYPED}
            type="search"
            className="gv-input"
            style={{ flex: 1, minWidth: 0 }}
            aria-label="Search for issues on Jira"
            placeholder="Words, ENG-12 or JQL"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button type="submit" className="gv-btn">Search</button>
        </form>
        <strong>{jql === MY_OPEN_JIRA_ISSUES ? 'Your Open Issues' : 'Issues Found'}{forgeListCount(issues)}</strong>
        {above?.jql === jql && above.note && <div className="gv-muted" role="status" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{above.note}</div>}
        {/* What helps without a sign-in is the form for it, which is open then. */}
        {issues.reading && <ReadingLine reading={issues.reading} what="The issues" onLoad={isSignInNeeded ? undefined : issues.goOn} />}
        <ForgeListRows list={{ ...issues, reading: undefined }} noun="issues" none={jql === MY_OPEN_JIRA_ISSUES ? 'No open issue is assigned to you.' : 'No issue fits.'}>
          {({ key, summary, status, url }) => (
            <button type="button" className="gv-nav-item" style={{ whiteSpace: 'normal' }} disabled={!url} onClick={() => { if (url) void openExternalUrl(url); }}>
              <span style={{ overflowWrap: 'anywhere' }}><strong>{key}</strong> {summary}</span>
              <span className="gv-pill">{status}</span>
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
          {typesReading && !isSignInNeeded && <ReadingLine reading={typesReading} what="The types of issues" onLoad={() => loadTypes({ isByPerson: true })} />}
          <div className="gv-row-wrap">
            <input
              {...AS_TYPED}
              className="gv-input"
              style={{ width: 130 }}
              aria-label="Key of the project, such as ENG"
              placeholder="Project, as ENG"
              list={suggestions}
              value={project}
              onChange={(event) => {
                setTypingProject(true);
                // Another project has other types and other issues.
                type(() => ({ project: event.target.value.trimStart(), type: undefined, parent: undefined }));
              }}
              onBlur={() => setTypingProject(false)}
            />
            <datalist id={suggestions}>{projects.map((key) => <option key={key} value={key} />)}</datalist>
            <select
              className="gv-select"
              style={{ maxWidth: '100%' }}
              aria-label="Type of the new issue"
              value={issueType?.id ?? ''}
              disabled={!types}
              onChange={(event) => {
                const isSubtask = types?.issueTypes.find(({ id }) => id === event.target.value)?.isSubtask;
                type(() => ({ type: event.target.value, ...(isSubtask ? {} : { parent: undefined }) }));
              }}
            >
              {types
                ? types.issueTypes.map(({ id, name }) => <option key={id} value={id}>{name}</option>)
                : <option value="">{chosenProject === '' || typesReading ? 'Type' : 'Loading…'}</option>}
            </select>
            {issueType?.isSubtask && (
              <input
                {...AS_TYPED}
                className="gv-input"
                style={{ width: 190 }}
                aria-label="Key of the issue it belongs to, such as ENG-12"
                placeholder="Belongs to, as ENG-12"
                value={parent}
                onChange={(event) => type(() => ({ parent: event.target.value }))}
              />
            )}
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
          {titleProblem && <div role="alert" style={WARNING}>{titleProblem}</div>}
        </form>
        <SignInDetails client={client} service="Jira" fields={JIRA_SIGN_IN} isNeeded={isSignInNeeded} toSave={jiraSignInOf} onSaved={loadAll} onNotify={onNotify} />
      </div>
    </div>
  );
}
