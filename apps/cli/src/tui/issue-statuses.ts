/** What the status of an issue on Jira or Linear can be changed to, as a page of the terminal app. */
import { loadsByItself, NO_OTHER_STATUS, whyNotDone, type IssueStatusChoice } from '@goodvibes/client-runtime';
import type { View } from './pages.ts';
import { failureOf, warned, type Failure } from './service-list.ts';

export class IssueStatuses {
  private known: readonly IssueStatusChoice[] | undefined;
  private failure: Failure | undefined;

  constructor(
    /** What people call the issue by, such as ENG-12. */
    private readonly name: string,
    private readonly read: () => Promise<readonly IssueStatusChoice[]>,
    /** Changes what is shown and draws it. */
    private readonly change: (change: () => void) => void,
  ) {
    this.load();
  }

  private load(): void {
    this.failure = undefined;
    this.read().then(
      (known) => this.change(() => { this.known = known; }),
      (err: unknown) => this.change(() => { this.failure = failureOf(err); }),
    );
  }

  /** Once the service is back, what could not be loaded without it is loaded. */
  onServiceBack(): void {
    if (loadsByItself(this.failure?.problem ?? '')) this.load();
  }

  view(choose: (choice: IssueStatusChoice) => void): View<unknown> {
    const { known, failure } = this;
    return {
      title: `New status of ${this.name}`,
      lines: failure
        ? warned(whyNotDone('The statuses could not be loaded', failure.problem))
        : known === undefined ? [{ text: 'Loading…' }] : known.length === 0 ? [{ text: NO_OTHER_STATUS }] : [],
      rows: [
        ...(known ?? []).map((choice) => ({
          id: choice.id,
          label: choice.fields.length > 0 ? `${choice.label}…` : choice.label,
          run: () => choose(choice),
        })),
        ...(failure ? [{ id: 'again', label: 'Try again', run: () => this.change(() => this.load()) }] : []),
      ],
    };
  }
}
