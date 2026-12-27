/** GitHub counts a request for so many branches as one. It gives up on one that takes it longer than ten seconds. */
export const BRANCHES_AT_ONCE = 25;

/** What of a commit changes when anything about its checks does. */
const CHECKS_OF_COMMIT = `fragment checks on Commit {
  oid
  statusCheckRollup { state contexts { checkRunCountsByState { state count } statusContextCountsByState { state count } } }
  status { contexts { createdAt } }
  checkSuites(last: 100) { totalCount nodes { updatedAt } }
}`;

/** The question for the commits that these branches are at, and what their checks look like. */
export function questionForMarks(owner: string, repo: string, branches: readonly string[]): string {
  const names = branches.map((_, at) => `$b${at}: String!`).join(', ');
  const asked = branches.map((_, at) => `b${at}: object(expression: $b${at}) { ...checks }`).join('\n');
  return JSON.stringify({
    query: `query($owner: String!, $repo: String!, ${names}) { repository(owner: $owner, name: $repo) {\n${asked}\n} }\n${CHECKS_OF_COMMIT}`,
    variables: { owner, repo, ...Object.fromEntries(branches.map((branch, at) => [`b${at}`, `refs/heads/${branch}`])) },
  });
}

export interface AnswerForMarks {
  readonly data?: { readonly repository?: Readonly<Record<string, unknown>> | null } | null;
  readonly errors?: ReadonlyArray<{ readonly type?: string; readonly message?: string; readonly extensions?: { readonly code?: string } }>;
}

/** For questions like this one GitHub counts points, and says with the usual status that they are spent. */
export const isOverPoints = ({ errors = [] }: AnswerForMarks): boolean =>
  errors.some(({ type, message }) => type === 'RATE_LIMITED' || /\brate limit\b/i.test(message ?? ''));

/** The token has no right to this, or the server is too old to know it. */
const STAYS: ReadonlySet<string | undefined> = new Set(['FORBIDDEN', 'INSUFFICIENT_SCOPES', 'NOT_FOUND', 'undefinedField']);

/** Whether asking again gets no other answer. When GitHub is too slow just now, it does. */
export const isNeverAnswered = ({ errors = [] }: AnswerForMarks): boolean =>
  errors.some(({ type, extensions }) => STAYS.has(type) || STAYS.has(extensions?.code));

/** The mark of each branch, undefined for one that isn't there. */
export function marksIn({ data, errors = [] }: AnswerForMarks, branches: readonly string[]): Array<readonly [string, string | undefined]> {
  const found = data?.repository;
  if (!found || errors.length > 0) return [];
  return branches.map((branch, at) => {
    const commit = found[`b${at}`];
    return [branch, commit ? Bun.hash(JSON.stringify(commit)).toString(36) : undefined] as const;
  });
}
