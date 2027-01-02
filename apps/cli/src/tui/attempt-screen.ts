/** One attempt of a work contract in the terminal app: all it said, why its result was refused, what it changed, and the same things to do with it as in the web app. */
import {
  aboutTaking,
  attemptMark,
  attemptState,
  comparableText,
  comparedLine,
  computeLineDiff,
  criteriaNotChecked,
  judgedWork,
  judgeLine,
  nameOfProgram,
  takeAttempt,
  whyNotTaken,
  type ContractAttemptState,
  type JudgeVerdict,
} from '@goodvibes/client-runtime';
import type { ContractChangeScreen } from './contract-change.ts';
import { readChangedFiles } from './git-changes.ts';
import type { ChangedFileEntry } from './modals/changes-diff.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionState } from './tui-state.ts';

type AttemptPage =
  | { readonly at: 'attempt' | 'take' | 'files' | 'others' }
  | { readonly at: 'file'; readonly path: string }
  | { readonly at: 'compared'; readonly id: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

interface Changes {
  readonly files: readonly ChangedFileEntry[];
  /** New files Git doesn't know yet: only their names are there. */
  readonly untracked: readonly string[];
}

const UNTRACKED = /^# Untracked files \(\d+\):$/m;
const changesRead = new WeakMap<ContractAttemptState, Changes>();

/** What an attempt changed. Read once, a diff can be long. */
function changesOf(attempt: ContractAttemptState): Changes {
  const known = changesRead.get(attempt);
  if (known) return known;
  const diff = attempt.unifiedDiff ?? '';
  const end = UNTRACKED.exec(diff)?.index ?? diff.length;
  const changes = {
    files: readChangedFiles(diff.slice(0, end), [], 'head'),
    untracked: diff.slice(end).split('\n').slice(1).map((line) => line.replace(/^# {0,3}/, '')).filter(Boolean),
  };
  changesRead.set(attempt, changes);
  return changes;
}

const textsShown = new WeakMap<ContractAttemptState, { readonly text: string }>();

/** Why its result was refused, and all it said at the end. */
function textOf(attempt: ContractAttemptState): { readonly text: string } {
  const known = textsShown.get(attempt);
  if (known) return known;
  const { failureReason, answer, summary } = attempt;
  const shown = { text: [failureReason ? `Why it failed: ${failureReason}` : '', answer ?? summary].filter((part) => part.trim()).join('\n\n') };
  textsShown.set(attempt, shown);
  return shown;
}

const GONE: View = { title: 'Attempt', lines: [{ text: 'This attempt is not in the contract any more.', isWarning: true }], rows: [] };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What the screen of the contract does for the page of an attempt. */
export interface AttemptSteps {
  /** Shows the contract again. */
  leave(): void;
  /** Goes to the chat an attempt works in, or has worked in. */
  openChat(sessionId: string): void;
  /** Reads the contract and its attempts again. */
  reload(): void;
  /** Says how something ended once the page is closed. */
  tellAfterLeaving(text: string, mark: (text: string) => string): void;
}

export class AttemptScreen extends PagesScreen<AttemptPage> {
  readonly name = 'Work Contract';
  private verdict: (JudgeVerdict & { readonly work: string }) | undefined;
  private isJudging = false;
  private isTaking = false;
  private compared: { readonly texts: readonly [string, string]; readonly lines: readonly string[] } | undefined;

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    /** It keeps the attempts up to date. */
    readonly from: ContractChangeScreen,
    private readonly attemptId: string,
    private readonly steps: AttemptSteps,
  ) {
    super(tui, renderNow, { at: 'attempt' });
  }

  protected leave(): void {
    this.steps.leave();
  }

  /** The attempts change with `change`. Each page keeps the row that is selected. */
  update(change: () => void): void {
    this.keepingRows(change);
  }

  protected view(page: AttemptPage): View {
    const attempt = this.from.attempts.find(({ id }) => id === this.attemptId);
    if (!attempt) return GONE;
    switch (page.at) {
      case 'attempt': return this.attemptView(attempt);
      case 'take': return this.takeView(attempt);
      case 'files': return this.filesView(attempt);
      case 'file': return this.fileView(attempt, page.path);
      case 'others': return this.othersView(attempt);
      case 'compared': return this.comparedView(attempt, page.id);
    }
  }

  private attemptView(attempt: ContractAttemptState): View {
    const { label, driverId, model, sessionId, verificationStatus } = attempt;
    const notChecked = criteriaNotChecked(attempt);
    const whyNot = this.whyNotTaken(attempt);
    const used = this.from.used.get(sessionId ?? '')?.text;
    const { files, untracked } = changesOf(attempt);
    const count = files.length + untracked.length;
    const verdict = this.verdict && this.verdict.work === this.workOf(attempt) ? this.verdict : undefined;
    const written = textOf(attempt);
    // It can have been deleted.
    const isChatThere = sessionId !== this.tui.activeSessionId && this.client.getState().sessions.some(({ id }) => id === sessionId);
    return {
      title: label,
      lines: [
        { text: [nameOfProgram(driverId), model, attemptState(attempt), used].filter(Boolean).join(' · '), isWarning: attemptMark(attempt) === 'bad' },
        ...(notChecked === undefined ? [] : [{ text: notChecked, isWarning: true }]),
        ...(verdict ? [{ text: judgeLine(label, verdict), isWarning: !verdict.satisfied }] : []),
        ...(whyNot !== undefined && verificationStatus === 'pending' ? [{ text: whyNot }] : []),
        ...(written.text ? [] : [{ text: verificationStatus === 'pending' ? 'It has said nothing yet.' : 'It has said nothing.' }]),
      ],
      rows: [
        ...(count > 0 ? [{ id: 'files', label: 'What it changed', right: `${count} ${count === 1 ? 'file' : 'files'}`, run: () => this.open({ at: 'files' }) }] : []),
        ...(this.from.attempts.length > 1 ? [{ id: 'others', label: 'Compare it with another attempt', run: () => this.open({ at: 'others' }) }] : []),
        { id: 'judge', label: this.isJudging ? 'Judging…' : 'Ask the Judge', isMuted: this.isJudging, run: () => this.judge(attempt) },
        ...(whyNot !== undefined ? [] : [{
          id: 'take',
          label: this.isTaking ? 'Taking it…' : `Take ${label}…`,
          isMuted: this.isTaking,
          run: () => { if (!this.isTaking) this.open({ at: 'take' }); },
        }]),
        ...(sessionId !== undefined && isChatThere ? [{ id: 'chat', label: 'Open its chat', run: () => this.steps.openChat(sessionId) }] : []),
      ],
      ...(written.text ? { written } : {}),
    };
  }

  private whyNotTaken(attempt: ContractAttemptState): string | undefined {
    const { attempts, contract } = this.from;
    return whyNotTaken(attempt, attempts, contract?.status);
  }

  private takeView(attempt: ContractAttemptState): View {
    const title = `Take ${attempt.label}?`;
    const why = this.whyNotTaken(attempt);
    if (why) return { title, lines: [{ text: why }], rows: [] };
    return {
      title,
      lines: [{ text: aboutTaking(attempt, this.from.attempts) }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        { id: 'take', label: 'Take It', decides: true, run: () => this.take(attempt) },
      ],
    };
  }

  private filesView(attempt: ContractAttemptState): View {
    const { files, untracked } = changesOf(attempt);
    const count = files.length + untracked.length;
    return {
      title: `What ${attempt.label} changed`,
      lines: count === 0 ? [{ text: 'It changed nothing.' }] : [],
      rows: [
        ...files.map((file): Row => ({
          id: `file:${file.path}`,
          label: file.path,
          detail: file.what,
          right: `+${file.added} -${file.removed}`,
          run: () => this.open({ at: 'file', path: file.path }),
        })),
        ...untracked.map((path, idx): Row => ({ id: `new:${path}`, ...(idx === 0 ? { heading: 'New files' } : {}), label: path })),
      ],
    };
  }

  private fileView(attempt: ContractAttemptState, path: string): View {
    const file = changesOf(attempt).files.find((one) => one.path === path);
    return {
      title: path,
      lines: file
        ? [{ text: [file.what, `+${file.added} -${file.removed}`].filter(Boolean).join(' · ') }, ...(file.noLines ? [{ text: file.noLines }] : [])]
        : [{ text: 'It is not changed any more.' }],
      rows: [],
      ...(file?.hunks ? { diff: file.hunks } : {}),
    };
  }

  private othersView(attempt: ContractAttemptState): View {
    return {
      title: `Compare ${attempt.label} with`,
      lines: [],
      rows: this.from.attempts.filter(({ id }) => id !== attempt.id).map((other): Row => ({
        id: other.id,
        label: `${other.label} (${nameOfProgram(other.driverId)})`,
        detail: other.summary.replace(/\s+/g, ' ').trim(),
        right: attemptState(other),
        run: () => this.open({ at: 'compared', id: other.id }),
      })),
    };
  }

  private comparedView(left: ContractAttemptState, id: string): View {
    const right = this.from.attempts.find((one) => one.id === id);
    if (!right) return GONE;
    const texts = [comparableText(left), comparableText(right)] as const;
    if (this.compared?.texts[0] !== texts[0] || this.compared.texts[1] !== texts[1]) {
      this.compared = {
        texts,
        lines: computeLineDiff(...texts).rows.map(({ kind, text }) => `${kind === 'add' ? '+' : kind === 'del' ? '-' : ' '} ${text}`),
      };
    }
    const { lines } = this.compared;
    const isSame = lines.every((line) => line.startsWith(' '));
    return {
      title: `${left.label} and ${right.label}`,
      lines: [{ text: comparedLine(left.label, right.label, isSame) }],
      rows: [],
      ...(lines.length > 0 ? { diff: lines } : {}),
    };
  }

  private workOf(attempt: ContractAttemptState): string {
    return judgedWork(attempt, this.from.contract?.structuredCriteria);
  }

  private judge(attempt: ContractAttemptState): void {
    if (this.isJudging) return;
    this.isJudging = true;
    const { id, label } = attempt;
    const work = this.workOf(attempt);
    void this.client.call<JudgeVerdict>('contracts.judgeDeliverable', { contractId: this.from.contractId, attemptId: id }).then((verdict) => {
      this.isJudging = false;
      if (verdict.modelFailed) {
        this.tell(judgeLine(label, verdict), failedNotice);
        return;
      }
      this.verdict = { ...verdict, work };
      // On the page of the attempt it stands by itself.
      if (this.isOver() || this.page.at !== 'attempt') this.tell(judgeLine(label, verdict));
      else this.say(undefined);
    }, (err: unknown) => {
      this.isJudging = false;
      this.tell(messageOf(err), failedNotice);
    });
  }

  private take(attempt: ContractAttemptState): void {
    if (this.isTaking) return;
    this.isTaking = true;
    this.back();
    void takeAttempt(this.client, this.from.contractId, attempt).then((said) => {
      this.isTaking = false;
      this.tell(said, doneNotice);
      this.steps.reload();
    }, (err: unknown) => {
      this.isTaking = false;
      this.tell(messageOf(err), failedNotice);
    });
  }

  private tell(text: string, mark = (said: string): string => said): void {
    if (this.isOver()) this.steps.tellAfterLeaving(text, mark);
    else this.say(mark(text));
  }
}
