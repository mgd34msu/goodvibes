/** Issues on Linear, of all teams or of one, and a new one. */
import { useState } from 'react';
import type { AccessField, GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { takenOut, useKeptForm, useSending } from '../lib/kept-form.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useForgeList } from '../lib/use-forge-list.ts';
import { useReturns } from '../lib/use-project-remotes.ts';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SignInDetails } from './SignInDetails.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

interface LinearIssue {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

interface Team {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

const SIGN_IN: readonly AccessField[] = [
  { key: 'LINEAR_API_KEY', label: 'API key', isSecret: true, help: 'You make one in Linear, in the settings under Security & access.' },
];
const CHANGED: WhyRead = { isByPerson: true, isChanged: true };

const issueId = ({ id }: LinearIssue): string => id;

export function LinearIssues({ client, isConnected, hostId, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly onNotify: Notify;
}) {
  const [typed, type] = useKeptForm(hostId, 'linear');
  const [teams, setTeams] = useState<readonly Team[]>([]);
  /** The key of the team whose issues are shown, empty for all. */
  const [teamKey, setTeamKey] = usePlaceState('linear.team', '');
  const { readings: { teams: teamsReading }, read } = useReadings(client);
  const issues = useForgeList<LinearIssue>(issueId, client, `linear ${teamKey}`);
  const { tellError } = useClientCalls(client, onNotify, () => {
    setTeams([]);
    setTeamKey('');
  });
  const [isSending, send] = useSending(`${hostId}:linear`, onNotify);
  const loadTeams = (why: WhyRead): Promise<void> => read<{ readonly teams?: readonly Team[] }>('teams', 'linear.teams.list', {}, (answer) => setTeams(answer.teams ?? []), why);
  const loadIssues = (why: WhyRead): Promise<void> => issues.load(async (from, cursor) => {
    const { issues: items, nextCursor } = await from.call<{ readonly issues: readonly LinearIssue[]; readonly nextCursor?: string }>('linear.issues.list', { ...(teamKey ? { teamKey } : {}), cursor });
    return { items, nextCursor };
  }, why);
  const loadAll = (why: WhyRead): void => {
    void loadTeams(why);
    void loadIssues(why);
  };
  useReadingByItself(client, isConnected, undefined, (why) => void loadTeams(why));
  useReadingByItself(client, isConnected, undefined, (why) => void loadIssues(why), `${teamKey} ${useReturns()}`);

  if (issues.reading?.isOff) {
    return (
      <SwitchedOff
        client={client}
        call={(method, params, options) => client?.call(method, params, options) ?? Promise.resolve()}
        moduleId="tracker-linear"
        onOn={() => loadAll(CHANGED)}
        onError={tellError}
      >
        Linear is switched off.
      </SwitchedOff>
    );
  }
  const team = (teams.length === 1 ? teams[0] : teams.find(({ id }) => id === typed['team']))?.id ?? '';
  const title = typed['title'] ?? '';
  const isReady = team !== '' && title.trim() !== '';
  const isSignInNeeded = issues.reading?.code === 'SIGN_IN_NEEDED';
  const create = (): void => {
    if (!client || !isReady) return;
    const isOut = takenOut({ title });
    void send(async () => {
      const { identifier } = await client.call<LinearIssue>('linear.issues.create', { teamId: team, title: title.trim() });
      type(isOut);
      void loadIssues({ isChanged: true });
      return `Created the issue ${identifier}: ${title.trim()}`;
    });
  };
  return (
    <div className="gv-dest-grid">
      <div className="gv-card gv-dest-stack">
        <strong>Issues on Linear{forgeListCount(issues)}</strong>
        {teams.length > 1 && (
          <select className="gv-select" aria-label="Whose issues" value={teamKey} onChange={(event) => setTeamKey(event.target.value)}>
            <option value="">Of all teams</option>
            {teams.map(({ id, key, name }) => <option key={id} value={key}>Only of {name} ({key})</option>)}
          </select>
        )}
        {/* What helps without a sign-in is the form for it, which is open then. */}
        {issues.reading && <ReadingLine reading={issues.reading} what="The issues" onLoad={isSignInNeeded ? undefined : issues.goOn} />}
        <ForgeListRows list={{ ...issues, reading: undefined }} noun="issues" none="There are no issues.">
          {({ identifier, title: name, state, url }) => (
            <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(url)}>
              <span style={{ overflowWrap: 'anywhere' }}><strong>{identifier}</strong> {name}</span>
              <span className="gv-pill">{state}</span>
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
          <strong>New Issue on Linear</strong>
          {!isSignInNeeded && <ReadingLine reading={teamsReading} what="The teams" onLoad={() => void loadTeams({ isByPerson: true })} />}
          {isUpToDate(teamsReading) && teams.length === 0 && <div className="gv-muted">Linear shows no team for this key.</div>}
          {teams.length > 1 && (
            <select className="gv-select" aria-label="Team of the new issue" value={team} onChange={(event) => type(() => ({ team: event.target.value }))}>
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
        <SignInDetails client={client} service="Linear" fields={SIGN_IN} isNeeded={isSignInNeeded} onSaved={() => loadAll(CHANGED)} onNotify={onNotify} />
      </div>
    </div>
  );
}
