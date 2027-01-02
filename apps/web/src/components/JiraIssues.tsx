/** Issues on Jira: first the open ones of the user, then what they look for, and a new one. */
import { useEffect, useId, useRef, useState } from 'react';
import {
  changeJiraStatus,
  createJiraIssue,
  JIRA_SIGN_IN,
  jiraFieldsMissing,
  jiraFieldsOf,
  jiraProjectsOf,
  jiraSearchFor,
  jiraSignInOf,
  jiraStatusWithAllFields,
  jiraTitleProblem,
  jiraTypeOf,
  MY_OPEN_JIRA_ISSUES,
  readJiraIssues,
  readJiraStatuses,
  type GoodVibesClient,
  type JiraFieldValues,
  type JiraIssue,
  type JiraIssueFields,
  type JiraIssueTypes,
} from '@goodvibes/client-runtime';
import { takenOut, useKeptForm, useSending } from '../lib/form-draft.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useForgeList } from '../lib/use-forge-list.ts';
import { useReturns } from '../lib/use-project-remotes.ts';
import { AS_TYPED, WARNING } from './FormField.tsx';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { IssueRow } from './IssueRow.tsx';
import { JiraFields } from './JiraFields.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SignInDetails } from './SignInDetails.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

const CHANGED: WhyRead = { isByPerson: true, isChanged: true };

const issueId = ({ id }: JiraIssue): string => id;

/** What the names of the fields of Jira begin with in the form. */
const FIELD = 'field:';
/** The same values under the names they have in the form, or all of them empty. */
const inForm = (values: JiraFieldValues, isEmptied = false): JiraFieldValues =>
  Object.fromEntries(Object.entries(values).map(([id, value]) => [`${FIELD}${id}`, isEmptied ? undefined : value]));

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
  /** What an issue of one type can hold, by the project and the type. */
  const [fieldsOf, setFieldsOf] = useState<Readonly<Record<string, JiraIssueFields | undefined>>>({});
  /** The IDs of the fields the person took into the form. */
  const [added, setAdded] = useState<readonly string[]>([]);
  const values: JiraFieldValues = Object.fromEntries(Object.entries(typed).filter(([name]) => name.startsWith(FIELD)).map(([name, value]) => [name.slice(FIELD.length), value]));
  const [isTypingProject, setTypingProject] = useState(false);
  const { readings, read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify, () => {
    setTypesOf({});
    setFieldsOf({});
  });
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
  const isBegun = Boolean(typed['title']?.trim() || typed['type'] || Object.values(values).some(Boolean));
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
  const types = typesOf[projectKey];
  const issueType = types && jiraTypeOf(types, typed['type']);
  /** The type whose fields are read, which are other ones in each project. */
  const typeKey = chosenProject !== '' && issueType ? `${chosenProject} ${issueType.id}` : '';
  const loadFields = (why: WhyRead): void => {
    if (!issueType || typeKey === '') return;
    const asked = { projectKey: chosenProject, issueTypeId: issueType.id };
    void read<JiraIssueFields>(typeKey, 'jira.issueFields.list', asked, (listed) => setFieldsOf((all) => ({ ...all, [typeKey]: listed })), why);
  };
  useReadingByItself(client, isConnected, undefined, loadFields, typeKey);
  const loadAll = (): void => {
    void load(CHANGED);
    loadTypes(CHANGED);
    loadFields(CHANGED);
  };

  if (issues.reading?.isOff) {
    return (
      <ModuleOffNotice
        client={client}
        call={(method, params, options) => client?.call(method, params, options) ?? Promise.resolve()}
        moduleId="tracker-jira"
        onOn={loadAll}
        onError={tellError}
      >
        Jira is switched off.
      </ModuleOffNotice>
    );
  }
  const typesReading = readings[chosenProject];
  const parent = typed['parent'] ?? '';
  const title = typed['title'] ?? '';
  const titleProblem = jiraTitleProblem(title);
  const listed = fieldsOf[typeKey];
  const fields = listed && issueType ? jiraFieldsOf(listed, issueType) : [];
  const isReady = projectKey !== '' && title.trim() !== '' && titleProblem === undefined && (!issueType?.isSubtask || parent.trim() !== '')
    && jiraFieldsMissing(fields, values).length === 0;
  const isSignInNeeded = issues.reading?.code === 'SIGN_IN_NEEDED';
  const create = (): void => {
    if (!client || !isReady) return;
    const isOut = takenOut({ title, ...inForm(values) });
    void send(async () => {
      const { key } = await createJiraIssue((method, params) => client.call(method, params), { project, title, type: typed['type'], parent, values }, types, fields);
      type(isOut);
      setAdded([]);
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
        {issues.reading && <LoadStatusLine reading={issues.reading} what="The issues" onLoad={isSignInNeeded ? undefined : issues.goOn} />}
        <ForgeListRows list={{ ...issues, reading: undefined }} noun="issues" none={jql === MY_OPEN_JIRA_ISSUES ? 'No open issue is assigned to you.' : 'No issue fits.'}>
          {(issue) => (
            <IssueRow
              client={client}
              hostId={hostId}
              name={issue.key}
              title={issue.summary}
              status={issue.status}
              url={issue.url}
              readStatuses={(call) => readJiraStatuses(call, issue)}
              changeStatus={(call, choice, given) => changeJiraStatus(call, issue, choice, given)}
              withMore={(call, choice, refusal) => jiraStatusWithAllFields(call, issue, choice, refusal)}
              onChanged={(status) => issues.replace({ ...issue, status })}
              onNotify={onNotify}
            />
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
          {typesReading && !isSignInNeeded && <LoadStatusLine reading={typesReading} what="The types of issues" onLoad={() => loadTypes({ isByPerson: true })} />}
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
                // Another project has other types, other issues and other fields.
                type(() => ({ project: event.target.value.trimStart(), type: undefined, parent: undefined, ...inForm(values, true) }));
                setAdded([]);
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
          </div>
          {titleProblem && <div role="alert" style={WARNING}>{titleProblem}</div>}
          {readings[typeKey] && !isSignInNeeded && <LoadStatusLine reading={readings[typeKey]} what="The other fields" onLoad={() => loadFields({ isByPerson: true })} />}
          <JiraFields
            fields={fields}
            values={values}
            added={added}
            onValue={(id, value) => type(() => ({ [`${FIELD}${id}`]: value }))}
            onAdd={(id) => setAdded((ids) => [...ids, id])}
          />
          <button type="submit" className="gv-btn gv-btn-accent" style={{ alignSelf: 'flex-start' }} disabled={!client || isSending || !isReady}>{isSending ? 'Creating…' : 'Create Issue'}</button>
        </form>
        <SignInDetails client={client} service="Jira" fields={JIRA_SIGN_IN} isNeeded={isSignInNeeded} toSave={jiraSignInOf} onSaved={loadAll} onNotify={onNotify} />
      </div>
    </div>
  );
}
