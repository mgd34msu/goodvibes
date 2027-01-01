/** How the service does, as pages of the terminal app: what doesn't work as it should, and the errors GoodVibes went on after. */
import { whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { failedModuleText } from '@goodvibes/contracts/module-start-failures';
import { UNEXPECTED_ERRORS as WORDS, unexpectedErrorTimes, type UnexpectedError } from '@goodvibes/contracts/unexpected-errors';
import { oneLine } from './modals/mail.ts';
import { PagesScreen, type ChangeKind, type View as PagesView } from './pages.ts';
import { clipText } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

interface ServiceStatus {
  readonly version: string;
  readonly managedPolicy: { readonly withoutEffect?: string | undefined } | null;
  readonly vaultKeyStorage: { readonly storage: 'keychain' | 'file'; readonly backend?: string | undefined };
  readonly dbDiagnostics: { readonly integrityWarning: string | null };
  readonly unexpectedErrors: readonly UnexpectedError[];
}

type Page = { readonly at: 'start' } | { readonly at: 'error'; readonly error: UnexpectedError };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const MESSAGE_CHARS = 200;

/** It stays the same when the error comes again. */
const idOf = ({ firstAt, message, trace }: UnexpectedError): string => `${firstAt} ${message} ${trace}`;

class DiagnosticsScreen extends PagesScreen<Page> {
  readonly name = 'Diagnostics';
  private status: ServiceStatus | undefined;
  private problem: string | undefined;
  /** Counts the readings; the newest is shown. */
  private turn = 0;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'diagnostics') void this.load();
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    try {
      const status = await this.call('daemon.status', {}) as ServiceStatus;
      if (turn !== this.turn) return;
      this.keepingRows(() => {
        this.status = status;
        this.problem = undefined;
      });
    } catch (err) {
      if (turn === this.turn) this.keepingRows(() => { this.problem = whyNotLoaded(err); });
    }
  }

  protected view(page: Page): View {
    return page.at === 'start' ? this.startView() : this.errorView(page.error);
  }

  private startView(): View {
    const { status, problem } = this;
    const errors = status?.unexpectedErrors ?? [];
    return {
      title: '',
      lines: [
        ...(problem ? [{ text: whyNotDone('The state of the service could not be loaded', problem), isWarning: true }] : status ? [] : [{ text: 'Loading…' }]),
        ...(status ? this.stateLines(status) : []),
        ...(status ? [{ text: `${WORDS.title}: ${errors.length === 0 ? WORDS.none : WORDS.about}` }] : []),
      ],
      rows: [
        ...(problem ? [{ id: 'again', label: 'Try again', run: () => void this.load() }] : []),
        ...errors.map((error) => ({
          id: idOf(error),
          label: clipText(oneLine(error.message), MESSAGE_CHARS),
          ...(error.count === 1 ? {} : { right: `${error.count} times` }),
          run: () => this.open({ at: 'error', error }),
        })),
      ],
    };
  }

  private stateLines({ version, managedPolicy, vaultKeyStorage: { storage, backend }, dbDiagnostics: { integrityWarning } }: ServiceStatus): View['lines'] {
    return [
      ...(managedPolicy?.withoutEffect ? [{ text: managedPolicy.withoutEffect, isWarning: true }] : []),
      ...(integrityWarning ? [{ text: `The database is damaged: ${integrityWarning}`, isWarning: true }] : []),
      ...(this.client.getState().failedModules ?? []).map((failed) => ({ text: failedModuleText(failed), isWarning: true })),
      { text: `GoodVibes ${version}. What unlocks your stored keys is kept ${storage === 'keychain' ? `in the keychain of the system${backend ? ` (${backend})` : ''}` : 'in a file that only your account can read'}.` },
    ];
  }

  private errorView(opened: UnexpectedError): View {
    const error = this.status?.unexpectedErrors.find((now) => idOf(now) === idOf(opened)) ?? opened;
    return {
      title: 'Unexpected error',
      lines: [...error.message.split('\n').map((text) => ({ text, isWarning: true })), { text: unexpectedErrorTimes(error) }],
      rows: [],
      ...(error.trace === undefined ? {} : { written: { text: `${WORDS.trace}:\n${error.trace}` } }),
    };
  }
}

export function openDiagnosticsScreen(tui: TuiSessionState, actions: Actions): void {
  new DiagnosticsScreen(tui, actions).begin();
}
