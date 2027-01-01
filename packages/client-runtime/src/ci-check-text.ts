import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';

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
export const WATCHED_BRANCH_WORDS: Readonly<Record<'pending' | 'passing' | 'failing' | 'waiting' | 'canceled' | 'unfinished', string>> = {
  pending: 'not finished', passing: 'passed', failing: 'failed', waiting: 'waits for you', canceled: 'canceled', unfinished: 'never finished',
};

/** Why a branch is no longer watched. Without a reason everything has passed. */
export type WatchEnd = 'gone' | 'no-checks' | 'stopped' | undefined;

const WATCH_ENDS: Readonly<Record<NonNullable<WatchEnd>, string>> = {
  gone: 'The branch is gone', 'no-checks': 'No checks showed up within a day', stopped: 'You stopped it',
};

export const watchEndText = (endedBy: WatchEnd): string => (endedBy ? WATCH_ENDS[endedBy] : 'Everything passed');

/** What a watch is for, before it begins. `project` is the one that is known to have the repository. */
export const whatWatchDoes = (project: string | undefined): string =>
  `When a check fails, you are told${project ? `, and an agent repairs it in ${project}` : '. An agent repairs it if one of your projects has the repository'}. The watch ends a day after everything has passed.`;

/** What a failure of a watched branch leads to. `project` is the one that the watch belongs to. */
export const whatFailureDoes = (project: string | undefined): string =>
  (project ? `When a check fails, you are told, and an agent repairs it in ${project}.` : 'When a check fails, you are only told, as none of your projects has this repository.');

/** GitHub or another one was asked too often. `why` has no full stop. */
export interface AskingPause {
  readonly why: string;
  readonly until: number;
}

const DAY_MS = 24 * 60 * 60_000;

export const askingPauseText = ({ why, until }: AskingPause, now = Date.now()): string => {
  const end = new Date(until);
  return `${why}. Nothing is asked there until ${until - now < DAY_MS ? end.toLocaleTimeString(DATE_LANGUAGE, { hour: 'numeric', minute: '2-digit' }) : end.toLocaleString(DATE_LANGUAGE)}.`;
};

export interface WatchedCheck {
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string | null | undefined;
  readonly detailsUrl?: string | undefined;
}

export const watchedCheckWords = ({ status, conclusion }: WatchedCheck): string =>
  (status !== 'completed' ? 'not finished' : conclusion ? checkWords(conclusion) : 'done');
