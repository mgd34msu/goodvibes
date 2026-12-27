/** What a check of a pull request or a watched branch has come to, by the names that GitHub, GitLab and others have for it. */
const CHECK_STATES: Readonly<Record<string, string>> = {
  success: 'passed',
  failure: 'failed',
  error: 'failed',
  startup_failure: 'failed',
  timed_out: 'took too long',
  cancelled: 'canceled',
  neutral: 'no result',
  stale: 'never finished',
  in_progress: 'running',
  queued: 'waiting',
  requested: 'waiting',
  created: 'waiting',
  preparing: 'waiting',
  pending: 'waiting',
  waiting_for_resource: 'waiting',
  action_required: 'waits for you',
  manual: 'waits for you',
};

export const checkWords = (state: string): string => CHECK_STATES[state] ?? state.replaceAll('_', ' ');

/** How all checks of a watched branch stand together. */
export const WATCHED_BRANCH_WORDS: Readonly<Record<'pending' | 'passing' | 'failing', string>> = {
  pending: 'not finished', passing: 'passed', failing: 'failed',
};

export interface WatchedCheck {
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string | null | undefined;
  readonly detailsUrl?: string | undefined;
}

export const watchedCheckWords = ({ status, conclusion }: WatchedCheck): string =>
  (status !== 'completed' ? 'not finished' : conclusion ? checkWords(conclusion) : 'done');
