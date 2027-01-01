/** Issues on Linear, of all teams or of one, those with the words that are looked for, and a new one. */
import { useRef, useState } from 'react';
import {
  changeLinearStatus,
  createLinearIssue,
  LINEAR_SIGN_IN,
  linearTeamOf,
  readLinearIssues,
  readLinearStatuses,
  type GoodVibesClient,
  type LinearIssue,
  type LinearTeam,
} from '@goodvibes/client-runtime';
import { takenOut, useKeptForm, useSending } from '../lib/form-draft.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useForgeList } from '../lib/use-forge-list.ts';
import { useReturns } from '../lib/use-project-remotes.ts';
import { AS_TYPED } from './FormField.tsx';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { IssueRow } from './IssueRow.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SignInDetails } from './SignInDetails.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

const CHANGED: WhyRead = { isByPerson: true, isChanged: true };

const issueId = ({ id }: LinearIssue): string => id;

export function LinearIssues({ client, isConnected, hostId, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly onNotify: Notify;
}) {
  const [typed, type] = useKeptForm(hostId, 'linear');
  const [teams, setTeams] = useState<readonly LinearTeam[]>([]);
  /** The key of the team whose issues are shown, empty for all. */
  const [teamKey, setTeamKey] = usePlaceState('linear.team', '');
  const [search, setSearch] = useState('');
  /** What is shown; `presses` counts how often the person asked. */
  const [asked, setAsked] = useState({ words: '', presses: 0 });
  const answered = useRef(0);
  const { words, presses } = asked;
  const { readings: { teams: teamsReading }, read } = useReadings(client);
  const issues = useForgeList<LinearIssue>(issueId, client, `linear ${teamKey} ${words}`);
  const { tellError } = useClientCalls(client, onNotify, () => {
    setTeams([]);
    setTeamKey('');
  });
  const [isSending, send] = useSending(`${hostId}:linear`, onNotify);
  const loadTeams = (why: WhyRead): Promise<void> => read<{ readonly teams?: readonly LinearTeam[] }>('teams', 'linear.teams.list', {}, (answer) => setTeams(answer.teams ?? []), why);
  const loadIssues = (why: WhyRead): Promise<void> => (
    issues.load((from, cursor) => readLinearIssues((method, params) => from.call(method, params), { teamKey, words }, cursor), why)
  );
  const loadAll = (why: WhyRead): void => {
    void loadTeams(why);
    void loadIssues(why);
  };
  useReadingByItself(client, isConnected, undefined, (why) => void loadTeams(why));
  useReadingByItself(client, isConnected, undefined, (why) => {
    const isByPerson = answered.current !== presses;
    answered.current = presses;
    void loadIssues(isByPerson ? CHANGED : why);
  }, `${teamKey} ${presses} ${useReturns()}`);

  if (issues.reading?.isOff) {
    return (
      <ModuleOffNotice
        client={client}
        call={(method, params, options) => client?.call(method, params, options) ?? Promise.resolve()}
        moduleId="tracker-linear"
        onOn={() => loadAll(CHANGED)}
        onError={tellError}
      >
        Linear is switched off.
      </ModuleOffNotice>
    );
  }
  const team = linearTeamOf(teams, typed['team']);
  const title = typed['title'] ?? '';
  const isReady = team !== undefined && title.trim() !== '';
  const isSignInNeeded = issues.reading?.code === 'SIGN_IN_NEEDED';
  const create = (): void => {
    if (!client || !team || !isReady) return;
    const isOut = takenOut({ title });
    void send(async () => {
      const { identifier } = await createLinearIssue((method, params) => client.call(method, params), team, title);
      type(isOut);
      void loadIssues({ isChanged: true });
      return `Created the issue ${identifier}: ${title.trim()}`;
    });
  };
  return (
    <div className="gv-dest-grid">
      <div className="gv-card gv-dest-stack">
        <form
          className="gv-row"
          onSubmit={(event) => {
            event.preventDefault();
            setAsked({ words: search.trim(), presses: presses + 1 });
          }}
        >
          <input
            {...AS_TYPED}
            type="search"
            className="gv-input"
            style={{ flex: 1, minWidth: 0 }}
            aria-label="Search for issues on Linear"
            placeholder="Words or ENG-12"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button type="submit" className="gv-btn">Search</button>
        </form>
        <strong>{words === '' ? 'Issues on Linear' : 'Issues Found'}{forgeListCount(issues)}</strong>
        {teams.length > 1 && (
          <select className="gv-select" aria-label="Whose issues" value={teamKey} onChange={(event) => setTeamKey(event.target.value)}>
            <option value="">Of all teams</option>
            {teams.map(({ id, key, name }) => <option key={id} value={key}>Only of {name} ({key})</option>)}
          </select>
        )}
        {/* What helps without a sign-in is the form for it, which is open then. */}
        {issues.reading && <LoadStatusLine reading={issues.reading} what="The issues" onLoad={isSignInNeeded ? undefined : issues.goOn} />}
        <ForgeListRows list={{ ...issues, reading: undefined }} noun="issues" none={words === '' ? 'There are no issues.' : 'No issue fits.'}>
          {(issue) => (
            <IssueRow
              client={client}
              hostId={hostId}
              name={issue.identifier}
              title={issue.title}
              status={issue.state}
              url={issue.url}
              readStatuses={(call) => readLinearStatuses(call, issue)}
              changeStatus={(call, choice) => changeLinearStatus(call, issue, choice)}
              onChanged={(state) => issues.replace({ ...issue, state })}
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
          <strong>New Issue on Linear</strong>
          {!isSignInNeeded && <LoadStatusLine reading={teamsReading} what="The teams" onLoad={() => void loadTeams({ isByPerson: true })} />}
          {isUpToDate(teamsReading) && teams.length === 0 && <div className="gv-muted">Linear shows no team for this key.</div>}
          {teams.length > 1 && (
            <select className="gv-select" aria-label="Team of the new issue" value={team?.id ?? ''} onChange={(event) => type(() => ({ team: event.target.value }))}>
              <option value="">Choose the team of the new issue</option>
              {teams.map(({ id, key, name }) => <option key={id} value={id}>For {name} ({key})</option>)}
            </select>
          )}
          <div className="gv-row-wrap">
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
        <SignInDetails client={client} service="Linear" fields={LINEAR_SIGN_IN} isNeeded={isSignInNeeded} onSaved={() => loadAll(CHANGED)} onNotify={onNotify} />
      </div>
    </div>
  );
}
