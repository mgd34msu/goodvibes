/** Has GoodVibes watch the checks of a branch: the one of the open project, until another is typed. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { whatWatchDoes } from '@goodvibes/client-runtime/ci-check-text';
import { branchToWatch, WATCHED_FORGES } from '@goodvibes/client-runtime/watched-branch-form';
import { takenOut, useKeptForm, useSending } from '../lib/form-draft.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useProjectRemotes } from '../lib/use-project-remotes.ts';
import { ForgeServerMismatch } from './ForgeServerMismatch.tsx';
import { AS_TYPED } from './FormField.tsx';

export function WatchChecksForm({ client, isConnected, hostId, cwd, from, isPart = false, onAdded, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly cwd: string;
  /** The open project. Failures are repaired there if it has the repository. */
  readonly from: Readonly<Record<string, unknown>>;
  /** It stands below what it belongs to, which names it and has the card. */
  readonly isPart?: boolean | undefined;
  readonly onAdded: () => void;
  readonly onNotify: Notify;
}) {
  const { remotes } = useProjectRemotes(client, isConnected, cwd);
  const [typed, type] = useKeptForm(hostId, `checks:${cwd}`);
  const [isSending, send] = useSending(`${hostId}:checks:${cwd}`, onNotify);
  const { forge, repository, branch, otherServer, isOfOpenProject, complete } = branchToWatch(remotes, typed);
  const watch = (): void => {
    if (!client || !complete) return;
    const isOut = takenOut({ forge: typed['forge'], repository: typed['repository'], branch: typed['branch'] });
    void send(async () => {
      await client.call('ci.watch.add', { ...from, ...complete });
      type(isOut);
      onAdded();
      return `Watching the checks of ${complete.owner}/${complete.repo} now.`;
    });
  };
  const field = (name: 'repository' | 'branch', label: string, placeholder: string, value: string) => (
    <input
      {...AS_TYPED}
      className="gv-input"
      aria-label={label}
      placeholder={placeholder}
      value={value}
      onChange={(event) => type(() => ({ [name]: event.target.value }))}
      onBlur={() => { if (!typed[name]?.trim()) type(() => ({ [name]: undefined })); }}
    />
  );
  return (
    <form
      className={isPart ? 'gv-dest-stack' : 'gv-card'}
      onSubmit={(event) => {
        event.preventDefault();
        watch();
      }}
    >
      {!isPart && <strong>Watch the Checks of a Branch</strong>}
      {otherServer !== undefined && <ForgeServerMismatch server={otherServer} forge={forge.name} />}
      <select className="gv-select" aria-label="Where the repository is" value={forge.id} onChange={(event) => type(() => ({ forge: event.target.value }))}>
        {WATCHED_FORGES.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>
      {field('repository', `Repository at ${forge.name}, as ${forge.writtenAs}`, forge.writtenAs, repository)}
      {field('branch', 'Branch or commit', 'Branch or commit, or else the main branch', branch)}
      <div className="gv-muted">{whatWatchDoes(isOfOpenProject ? 'the open project' : undefined)}</div>
      <button type="submit" className="gv-btn gv-btn-accent" disabled={!client || isSending || !complete}>Watch</button>
    </form>
  );
}
