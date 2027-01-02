/** What the last row of a list in the terminal app makes: what is asked for it first, and the call behind it. */
import { describeKept, parseContractCriteria, StoppedWaitingError, type KeptAnswer } from '@goodvibes/client-runtime';
import { isBranchName, toBranchName, type CheckpointRecord } from '@goodvibes/contracts';
import type { ResourceInspectorModalKind } from '../../commands.ts';
import { describeChangesError } from '../git-changes.ts';
import { CHECKPOINTS_OVER_SSH, WORKTREES_OVER_SSH } from '../settings-toggles.ts';
import { sessionFolder, type TuiSessionState } from '../tui-state.ts';
import { callAutoEnableRpc, projectFolder } from './loaders.ts';

/** One thing that is asked. */
export interface EntryPart {
  readonly id: string;
  readonly label: string;
  readonly help?: string | undefined;
  /** It can have several lines. */
  readonly isLong?: boolean | undefined;
  /** What stands there while it is empty, when it may be. */
  readonly whenEmpty?: string | undefined;
  readonly problemOf?: ((text: string) => string | undefined) | undefined;
}

/** What was typed, by the part it belongs to. An empty one is left out. */
export type FilledIn = Readonly<Record<string, string>>;

export interface NewEntry {
  /** The row in the list. */
  readonly row: string;
  readonly about: string;
  /** Without any, Enter on the row makes it at once. */
  readonly parts: readonly EntryPart[];
  readonly title: string;
  /** The row that makes it, and what stands there meanwhile. */
  readonly make: string;
  readonly making: string;
  readonly overSsh?: string | undefined;
  run(tui: TuiSessionState, filled: FilledIn): Promise<{ readonly id: string; readonly said: string }>;
}

const TITLE: EntryPart = { id: 'title', label: 'Title' };

const inPlainWords = (err: unknown): never => {
  throw err instanceof StoppedWaitingError ? err : new Error(describeChangesError(err));
};

const BROWSER_HISTORY: NewEntry = {
  row: 'Read in the browser history',
  title: 'Browser history',
  about: 'Makes an entry for each site in the history and the bookmarks of the browsers on the computer GoodVibes runs on. The agent finds them when it needs them.',
  parts: [],
  make: 'Read it in',
  making: 'Reading the browser history…',
  async run(tui) {
    const { profilesScanned, ingestedDomains, ingestedEntries, nodeIds, notRead } = await callAutoEnableRpc<{
      profilesScanned: number; ingestedDomains: number; ingestedEntries: number; nodeIds: string[]; notRead: ReadonlyArray<{ reason: string }>;
    }>(tui, 'mod-knowledge', 'knowledge.browserHistory.ingest', {});
    if (profilesScanned === 0) throw new Error(notRead[0]?.reason ?? 'There is no browser with a history on that computer.');
    return { id: nodeIds[0] ?? '', said: `Read ${ingestedEntries} pages of ${ingestedDomains} sites${notRead.length > 0 ? `. ${notRead.length} could not be read: ${notRead[0]!.reason}` : ''}` };
  },
};

/** What the last rows of a list make, by their ids. */
export function newEntriesOf(kind: ResourceInspectorModalKind): Readonly<Record<string, NewEntry>> {
  const entry = NEW_ENTRIES[kind];
  return { ...(entry ? { new: entry } : {}), ...(kind === 'knowledge' ? { history: BROWSER_HISTORY } : {}) };
}

const NEW_ENTRIES: Partial<Record<ResourceInspectorModalKind, NewEntry>> = {
  memory: {
    row: 'New memory…',
    title: 'New memory',
    about: 'What GoodVibes should remember in every chat.',
    parts: [TITLE, { id: 'content', label: 'What to remember', isLong: true }],
    make: 'Save it',
    making: 'Saving…',
    async run(tui, { title = '', content = '' }) {
      const { id } = await callAutoEnableRpc<{ id: string }>(tui, 'mod-memory', 'memory.save', { title, content });
      return { id, said: `Saved "${title}"` };
    },
  },
  knowledge: {
    row: 'New entry…',
    title: 'New entry',
    about: 'The agent finds it when it needs it. With the title of an entry you have, this replaces its text.',
    parts: [TITLE, { id: 'body', label: 'Text', isLong: true }],
    make: 'Save it',
    making: 'Saving…',
    async run(tui, { title = '', body = '' }) {
      const { id } = await callAutoEnableRpc<{ id: string }>(tui, 'mod-knowledge', 'knowledge.upsertNode', { title, body });
      return { id, said: `Saved "${title}"` };
    },
  },
  browser: {
    row: 'Open a page…',
    title: 'Open a page',
    about: 'It opens in the browser of the agent, which can then read it and click in it.',
    parts: [{ id: 'url', label: 'Address', help: 'Such as example.com' }],
    make: 'Open it',
    making: 'Opening…',
    async run(tui, { url = '' }) {
      const page = await callAutoEnableRpc<{ pageId: string; title: string; url: string }>(
        tui, 'mod-browser', 'browser.open', { url, sessionId: tui.activeSessionId },
      );
      return { id: page.pageId, said: `Opened "${page.title || page.url}"` };
    },
  },
  work: {
    row: 'New contract…',
    title: 'New contract',
    about: 'A goal with criteria that the work of each attempt is checked against.',
    parts: [
      TITLE,
      { id: 'goal', label: 'What is to be reached', isLong: true },
      { id: 'criteria', label: 'What must be true when it is done', help: 'One per line.', isLong: true, whenEmpty: 'the goal' },
    ],
    make: 'Create it',
    making: 'Creating…',
    async run(tui, { title = '', goal = '', criteria }) {
      const projectId = tui.client.getState().sessions.find(({ id }) => id === tui.activeSessionId)?.projectId;
      const { id } = await callAutoEnableRpc<{ id: string }>(
        tui, 'mod-contracts', 'contracts.create', { projectId, title, goal, criteria: parseContractCriteria(goal, criteria) },
      );
      return { id, said: `Created "${title}"` };
    },
  },
  worktrees: {
    row: 'New worktree…',
    title: 'New worktree',
    about: 'Another folder of this project with a branch of its own. Work there doesn’t touch this one.',
    parts: [{
      id: 'branch',
      label: 'Name of its branch',
      help: 'Such as feature/search',
      problemOf: (text) => (text.trim() && !isBranchName(toBranchName(text)) ? 'Git takes no branch of this name.' : undefined),
    }],
    make: 'Make it',
    making: 'Making it…',
    overSsh: WORKTREES_OVER_SSH,
    async run(tui, { branch = '' }) {
      const branchName = toBranchName(branch);
      const { path } = await tui.client.call<{ path: string }>('git.worktree.create', { repoRoot: projectFolder(tui), branchName }).catch(inPlainWords);
      return { id: path, said: `Made "${branchName}"` };
    },
  },
  checkpoints: {
    row: 'Keep a checkpoint now',
    title: 'New checkpoint',
    about: 'Keeps the files of this chat as they are now, so that you can put them back later. It stays as long as the chat.',
    parts: [],
    make: 'Keep it',
    making: 'Keeping it…',
    overSsh: CHECKPOINTS_OVER_SSH,
    async run(tui) {
      const sessionId = tui.activeSessionId;
      const kept = tui.client.getState().checkpointsBySession[sessionId] ?? [];
      const made = await tui.client.call<CheckpointRecord & KeptAnswer>('git.checkpoint.create', { cwd: sessionFolder(tui), sessionId, turnNumber: kept.length + 1 }).catch(inPlainWords);
      return { id: made.id, said: ['The checkpoint is kept', describeKept(made)].filter(Boolean).join('. ') };
    },
  },
};
