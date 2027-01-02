import { commitHooksLine, commitRunLine, nothingInView, type PathsOfFile } from '@goodvibes/client-runtime';
import { DATE_LANGUAGE, mayCall, type CommitRun, type CommitState, type LimitedRights } from '@goodvibes/contracts';
import type { SurfaceLayer } from '../cell-grid.ts';
import type { BookmarkRecord } from '../selection-clipboard.ts';
import { formatSemanticDiffChip, type SemanticDiffSummary } from '../semantic-diff.ts';
import { collapseHome } from '../splash.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawList,
  drawNarrowList,
  drawTabs,
  finishModal,
  firstLines,
  fitModalPresetHeight,
  inset,
  insetLines,
  NARROW_MODAL_BREAKPOINT,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  typedText,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { diffRows, maxDiffScroll } from './diff-pane.ts';
import { sanitizeModalInput } from './layout.ts';
import { failedNotice, narrowNoticeRows, noticeLine } from './notice.ts';

// ---------------------------------------------------------------------------
// 3. Two-Column Changes / Diff Review Modal
// ---------------------------------------------------------------------------

export type ChangesViewScope = 'session' | 'working' | 'staged' | 'head';

/** In the order in which the window shows them. */
export const CHANGES_VIEWS: readonly ChangesViewScope[] = ['working', 'staged', 'head', 'session'];

const VIEW_NAMES: Readonly<Record<ChangesViewScope, string>> = {
  working: 'Unstaged',
  staged: 'Staged',
  head: 'All',
  session: 'This Chat',
};

/** In place of the files. The column has no room for the longer sentence of the web app about a folder without changes. */
const emptyText = (scope: ChangesViewScope, isClean: boolean | undefined): string =>
  (isClean || scope === 'head' ? 'Nothing was changed.' : nothingInView(({ working: 'unstaged', staged: 'staged', session: 'chat' } as const)[scope], false));

/** Beside the title of a view without a file, while there are changes in others. */
const NOTHING_IN: Readonly<Record<ChangesViewScope, string>> = {
  working: 'nothing unstaged',
  staged: 'nothing staged',
  head: 'no changes',
  session: 'nothing from this chat',
};

export interface ChangedFileEntry extends Partial<PathsOfFile> {
  readonly path: string;
  /** Where a renamed file was before, in what is compared. */
  readonly oldPath?: string | undefined;
  readonly added: number;
  readonly removed: number;
  /** All of its changes are staged. */
  readonly staged?: boolean | undefined;
  readonly partlyStaged?: boolean | undefined;
  readonly reviewed?: boolean | undefined;
  /** What happened to it besides its lines, such as "new" or "renamed from a.txt". */
  readonly what?: string | undefined;
  readonly semanticDiff?: SemanticDiffSummary | undefined;
  /** Every changed line, and the unchanged ones around it. */
  readonly hunks?: readonly string[] | undefined;
  /** Said when there are no lines. */
  readonly noLines?: string | undefined;
  /** `hunks` do not hold all of it yet. */
  readonly isCut?: boolean | undefined;
  readonly firstHunkPatch?: string | undefined;
}

/** What `r` takes back: the first part, all changes, or a new file as a whole. */
export function takenBackOf(scope: ChangesViewScope, file: ChangedFileEntry): 'part' | 'file' | 'new file' {
  if (file.firstHunkPatch && scope !== 'staged') return 'part';
  return file.isNewSinceCommit ? 'new file' : 'file';
}

const REVIEW = 'Please address these diff review comments:';

/** Adds a comment on a file to what stands in the message. Comments that follow each other are one list. */
export function withReviewComment(message: string, path: string, comment: string): string {
  const before = message.trimEnd();
  const lines = before.slice(before.lastIndexOf(REVIEW) + REVIEW.length).split('\n').slice(1);
  const goesOn = before.includes(REVIEW) && lines.length > 0 && lines.every((line, i) => line.startsWith(`${i + 1}. `));
  const start = goesOn ? `${before}\n` : `${before}${before ? '\n\n' : ''}${REVIEW}\n`;
  return `${start}${goesOn ? lines.length + 1 : 1}. ${path} — ${comment}`;
}

/** Whether the stage key stages what is not staged yet, or takes back what is. */
export function isUnstaging(scope: ChangesViewScope, file: ChangedFileEntry): boolean {
  if (!file.toUnstage || !file.toStage) return Boolean(file.staged);
  return file.toUnstage.length > 0 && (scope === 'staged' || file.toStage.length === 0);
}

/** What the window says about a commit and the Git hooks around it. */
export interface CommitView {
  /** The commit that is being made. */
  readonly run?: CommitRun | undefined;
  /** What the hooks have printed, or Git, in place of the lines of a file. */
  readonly report?: readonly string[] | undefined;
  /** What there is to know about the hooks before a commit. */
  readonly hooksNote?: string | undefined;
  /** There are hooks that run once the folder is trusted. */
  readonly canTrust?: boolean | undefined;
  /** This connection may look at the changes, and not stage, undo or commit them. */
  readonly isOnlyShown?: boolean | undefined;
}

export function commitViewOf(wm: {
  readonly commitRun?: CommitRun | undefined;
  readonly commitReport?: readonly string[] | undefined;
  readonly commitState?: CommitState | undefined;
}, rights: LimitedRights | undefined): CommitView {
  const { commitRun: run, commitReport: report, commitState: state } = wm;
  return {
    run,
    report,
    hooksNote: state ? commitHooksLine(state) : undefined,
    canTrust: rights === undefined && Boolean(state?.hooks.length) && !state?.isTrusted,
    isOnlyShown: !mayCall(rights, 'git.commit'),
  };
}

/** Whether there is a hook to stop. */
export const canStopCommit = (run: CommitRun | undefined): boolean => Boolean(run && (run.hook || run.isStopping));

/** The row above the files, which leads to the branches. It is `selectedIndex` -1, and the only row where no file is changed. */
export const isOnCompare = ({ files, selectedIndex, isLoading, problem }: {
  readonly files: readonly ChangedFileEntry[];
  readonly selectedIndex: number;
  readonly isLoading?: boolean | undefined;
  readonly problem?: string | undefined;
}): boolean => (files.length > 0 ? selectedIndex < 0 : !isLoading && problem === undefined);

/** Where a click opens the same. */
export const COMPARE_HIT = 'compare-branches';

/** The file that is selected. */
const fileAt = (files: readonly ChangedFileEntry[], selectedIndex: number): number => Math.min(files.length - 1, selectedIndex);

const changesHints = (scope: ChangesViewScope, focused: ChangedFileEntry | undefined, commit: CommitView | undefined, onCompare: boolean): readonly KitHint[] => [
  ...(canStopCommit(commit?.run) && !commit?.isOnlyShown ? [['x', commit?.run?.isStopping ? 'stop now' : 'stop hook'] as const] : []),
  ...(commit?.canTrust ? [['t', 'trust folder'] as const] : []),
  ...(onCompare ? [['⏎', 'compare']] satisfies KitHint[] : []),
  ['tab', 'view'],
  ...(commit?.isOnlyShown || onCompare ? [] : [['s', focused && isUnstaging(scope, focused) ? 'unstage' : 'stage'], ['r', focused && takenBackOf(scope, focused) === 'new file' ? 'delete' : 'revert']] satisfies KitHint[]),
  ...(onCompare ? [] : [['c', 'comment']] satisfies KitHint[]),
  ...(commit?.isOnlyShown ? [] : [['g', 'commit']] satisfies KitHint[]),
  ...(onCompare ? [] : [['m', 'reviewed']] satisfies KitHint[]),
  ...(onCompare && !commit?.report ? [] : [['←→', 'scroll'], ['shift+←→', 'page']] satisfies KitHint[]),
  ['esc', 'close'],
];

/** In a low window the changed lines need the row more than the last hints do. */
const changesSize = (rows: number): { readonly height: number; readonly center: true; readonly mostHintRows: number } => {
  const height = fitModalPresetHeight(rows, 'workspace');
  return { height, center: true, mostHintRows: height < 18 ? 2 : 3 };
};

const linesMissing = (file: ChangedFileEntry): string => (file.isCut ? 'Loading…' : file.noLines ?? 'No lines to show.');

/** The line that says what was done, what went wrong, or what is being done. */
const noticeOf = (input: { readonly statusNotice?: string | undefined; readonly commit?: CommitView | undefined }): string | undefined =>
  (input.commit?.run ? `• ${commitRunLine(input.commit.run)}` : input.statusNotice);

const rowsOf = (text: string, width: number, most: number): string[] => firstLines(sanitizeModalInput(text), width, most);

/** What stands above the changed lines of a file, as rows. */
function headOfFile(focused: ChangedFileEntry | undefined, notice: string | undefined, width: number): { text: string; kind: 'notice' | 'path' | 'meta' }[] {
  const head = notice ? [...rowsOf(notice, width, 3), ''].map((text) => ({ text, kind: 'notice' as const })) : [];
  if (!focused) return head;
  const sem = focused.semanticDiff ? formatSemanticDiffChip(focused.semanticDiff) : '';
  const state = focused.staged ? 'staged' : focused.partlyStaged ? 'partly staged' : 'unstaged';
  const meta = [`+${focused.added} / -${focused.removed}`, state, focused.what, focused.reviewed ? 'reviewed' : '', sem].filter(Boolean).join(' · ');
  return [
    ...head,
    ...rowsOf(focused.path, width, 2).map((text) => ({ text, kind: 'path' as const })),
    ...[...rowsOf(meta, width, 3), ''].map((text) => ({ text, kind: 'meta' as const })),
  ];
}

/** What is being typed, at the bottom of the window. */
function draftRows(
  input: {
    readonly commentDraft?: string | undefined; readonly commitDraft?: string | undefined; readonly commit?: CommitView | undefined;
    /** Where the cursor stands in what is typed. */
    readonly cursor?: number | undefined;
  },
  width: number,
): { text: string; isNote: boolean }[] {
  const { commentDraft, commitDraft, commit, cursor } = input;
  const typed = (name: string, text: string): { text: string; isNote: boolean } =>
    ({ text: `${name}: ${typedText(text, width - name.length - 2, cursor, '▏')}`, isNote: false });
  return [
    ...(commentDraft !== undefined ? [typed('Comment', commentDraft)] : []),
    ...(commitDraft !== undefined && commit?.hooksNote
      ? rowsOf(commit.hooksNote, width, 3).map((text) => ({ text, isNote: true }))
      : []),
    ...(commitDraft !== undefined ? [typed('Commit message', commitDraft)] : []),
  ];
}

/** Measure exact maximum `diffScrollOffset` for the focused file in `buildChangesModal`, and the rows a page has. */
export function measureChangesDiffMaxScroll(input: {
  readonly scope: ChangesViewScope;
  readonly files: readonly ChangedFileEntry[];
  readonly selectedIndex: number;
  readonly recentCommits?: readonly string[] | undefined;
  readonly commentDraft?: string | undefined;
  readonly commitDraft?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly commit?: CommitView | undefined;
  readonly problem?: string | undefined;
  readonly isLoading?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
}): { readonly max: number; readonly page: number } {
  const selected = input.files[fileAt(input.files, input.selectedIndex)];
  const report = input.commit?.report;
  const focused = report ? undefined : selected;
  const hunks = report ?? focused?.hunks;
  if (!hunks || hunks.length <= 1) return { max: 0, page: 1 };

  const layout = computeModalFrameLayout(input.cols, input.rows, {
    hints: changesHints(input.scope, selected, input.commit, isOnCompare(input)),
    ...changesSize(input.rows),
  });
  const bodyTop = layout.top + 2;
  const innerW = layout.r - layout.l + 1;
  const draftCount = draftRows(input, innerW).length;
  const draftStartY = draftCount > 0 ? Math.max(layout.top, layout.bottom - draftCount + 1) : layout.bottom + 1;
  const listBottom = Math.min(layout.bottom, draftCount > 0 ? draftStartY - 1 : layout.bottom);
  if (bodyTop > listBottom) return { max: 0, page: 1 };

  const notice = noticeOf(input);
  const twoCol = input.cols >= NARROW_MODAL_BREAKPOINT && innerW >= 72;
  let roomLines = 1;
  let wrapW = Math.max(1, innerW - 4);
  if (twoCol) {
    const listW = Math.max(26, Math.floor(innerW * 0.42));
    const listX1 = layout.l + listW - 1;
    const insetW = layout.r - (listX1 + 3) + 1;
    const insetH = Math.max(0, listBottom - bodyTop + 1);
    const insetRoom = Math.max(0, insetH - 2);
    wrapW = Math.max(1, insetW - 4);
    roomLines = Math.max(1, insetRoom - headOfFile(focused, notice, wrapW).length);
  } else {
    const curTop = bodyTop + (notice ? narrowNoticeRows(notice, innerW, listBottom - bodyTop + 1).length : 0);
    const availH = Math.max(0, listBottom - curTop + 1);
    if (availH >= 7) {
      const rowCount = input.files.length + 1;
      const listH = Math.max(3, Math.min(Math.max(3, rowCount), Math.floor(availH * 0.4)));
      const narrowListBottom = Math.min(listBottom, curTop + listH - 1);
      const diffTop = narrowListBottom + 1;
      const diffH = listBottom - diffTop + 1;
      const insetRoom = Math.max(0, diffH - 2);
      roomLines = Math.max(1, insetRoom - 1); // 1 header line in compact diff pane
      wrapW = Math.max(1, innerW - 4);
    } else {
      return { max: 0, page: 1 };
    }
  }
  return { max: maxDiffScroll(hunks, wrapW, roomLines), page: Math.max(1, roomLines - 3) };
}

export function buildChangesModal(input: {
  readonly mode?: 'review' | 'workspace' | undefined;
  readonly scope: ChangesViewScope;
  readonly files: readonly ChangedFileEntry[];
  readonly selectedIndex: number;
  readonly diffScrollOffset?: number | undefined;
  /** Undefined until they are known. */
  readonly recentCommits?: readonly string[] | undefined;
  readonly commentDraft?: string | undefined;
  readonly commitDraft?: string | undefined;
  readonly cursor?: number | undefined;
  readonly statusNotice?: string | undefined;
  readonly commit?: CommitView | undefined;
  /** Why the changes could not be read. */
  readonly problem?: string | undefined;
  readonly isLoading?: boolean | undefined;
  /** Nothing was changed in the folder at all, whatever the view. */
  readonly isClean?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const at = fileAt(input.files, input.selectedIndex);
  const selected = input.files[at];
  const onCompare = isOnCompare(input);
  const report = input.commit?.report;
  const focused = report ? undefined : selected;
  const notice = noticeOf(input);
  const totalAdded = input.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = input.files.reduce((sum, f) => sum + f.removed, 0);
  const subLabel = input.files.length > 0
    ? `${input.files.length} file${input.files.length === 1 ? '' : 's'} · +${totalAdded}/-${totalRemoved}`
    : input.problem || input.isLoading ? '' : input.isClean ? 'clean' : NOTHING_IN[input.scope];
  const frame = beginModal(input.cols, input.rows, {
    title: 'Changes',
    sub: subLabel,
    hints: changesHints(input.scope, selected, input.commit, onCompare),
    ...changesSize(input.rows),
    tokens,
    isLight: input.isLight,
  });

  if (frame.top <= frame.bottom) {
    drawTabs(
      frame.canvas,
      frame.l,
      frame.top,
      CHANGES_VIEWS.map((s) => ({ id: s, label: VIEW_NAMES[s], active: s === input.scope })),
      frame.r,
    );
  }

  const bodyTop = frame.top + 2;

  const draftLines = draftRows(input, frame.r - frame.l + 1);
  const draftStartY = draftLines.length > 0 ? Math.max(frame.top, frame.bottom - draftLines.length + 1) : frame.bottom + 1;
  const listBottom = Math.min(frame.bottom, draftLines.length > 0 ? draftStartY - 1 : frame.bottom);

  const compareRow: KitRow = { label: 'Compare Git branches…', selected: onCompare, hitId: COMPARE_HIT };
  const fileRows: KitRow[] = input.files.length === 0
    ? [
        ...(onCompare ? [compareRow] : []),
        { label: input.isLoading ? 'Loading…' : input.problem ? 'No changes to show.' : emptyText(input.scope, input.isClean), muted: true },
      ]
    : [compareRow, ...input.files.map((f, idx): KitRow => ({
        mark: f.reviewed ? '✓' : f.staged ? '●' : f.partlyStaged ? '◐' : '○',
        markFg: f.reviewed || f.staged || f.partlyStaged ? tokens.success : tokens.textFaint,
        label: f.path,
        right: `+${f.added}/-${f.removed}`,
        rightFg: tokens.textMuted,
        selected: idx === at,
        hitId: `file:${idx}`,
      }))];

  const noticeStyle = input.commit?.run ? { fg: tokens.info, bold: true } : noticeLine(notice ?? '', tokens).style;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (bodyTop <= listBottom) {
    if (twoCol) {
      const innerW = frame.r - frame.l + 1;
      const listW = Math.max(26, Math.floor(innerW * 0.42));
      const listX1 = frame.l + listW - 1;
      const res = drawList(frame.canvas, { rows: fileRows, top: bodyTop, bottom: listBottom, x0: frame.l, x1: listX1 });
      frame.hintRight = scrollCountText(res.above, res.below);

      const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(0, listBottom - bodyTop + 1));
      const detail: InsetLine[] = [];
      const width = Math.max(1, p.r - p.l + 1);
      const styles = { notice: noticeStyle, path: { fg: tokens.text, bold: true }, meta: { fg: tokens.brand } };
      for (const { text, kind } of headOfFile(focused, notice, width)) detail.push({ text, style: styles[kind] });
      const lines = report ?? focused?.hunks;
      if (lines && lines.length > 0) {
        const room = Math.max(1, p.bottom - p.top + 1 - detail.length);
        detail.push(...diffRows(lines, input.diffScrollOffset ?? 0, width, room, tokens, Boolean(report)));
      } else if (focused) {
        detail.push({ text: linesMissing(focused), style: { fg: tokens.textFaint } });
      } else if (input.problem) {
        detail.push({ text: sanitizeModalInput(input.problem), style: { fg: tokens.error } });
      } else if (input.recentCommits && input.recentCommits.length > 0) {
        detail.push({ text: 'Recent commits', style: { fg: tokens.text, bold: true } });
        detail.push({ text: '' });
        for (const c of input.recentCommits.slice(0, 6)) detail.push({ text: c, style: { fg: tokens.textMuted } });
      } else if (input.recentCommits && !input.isLoading) {
        detail.push({ text: 'There are no commits yet.', style: { fg: tokens.textFaint } });
      }
      insetLines(frame.canvas, p, p.l, p.top, detail);
    } else {
      let curTop = bodyTop;
      const innerW = Math.max(1, frame.r - frame.l + 1);
      const said = notice ?? (input.files.length === 0 ? input.problem : undefined);
      for (const row of said ? narrowNoticeRows(said, innerW, listBottom - bodyTop + 1) : []) {
        frame.canvas.put(frame.l, curTop, row, notice ? noticeStyle : { fg: tokens.error });
        curTop += 1;
      }
      const availH = Math.max(0, listBottom - curTop + 1);
      if ((focused || report) && availH >= 7) {
        const listH = Math.max(3, Math.min(Math.max(3, fileRows.length), Math.floor(availH * 0.4)));
        const narrowListBottom = Math.min(listBottom, curTop + listH - 1);
        const res = drawList(frame.canvas, { rows: fileRows, top: curTop, bottom: narrowListBottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
        const diffTop = narrowListBottom + 1;
        const diffH = listBottom - diffTop + 1;
        if (diffH >= 3) {
          const p = inset(frame.canvas, frame.l, diffTop, innerW, diffH);
          const width = Math.max(1, p.r - p.l + 1);
          const title = focused ? `${focused.path} (+${focused.added}/-${focused.removed}${focused.what ? ` · ${focused.what}` : ''})` : 'Output of the commit';
          const detail: InsetLine[] = [{ text: clipText(title, width), style: { fg: tokens.brand, bold: true } }];
          const lines = report ?? focused?.hunks;
          if (lines && lines.length > 0) {
            detail.push(...diffRows(lines, input.diffScrollOffset ?? 0, width, Math.max(1, p.bottom - p.top), tokens, Boolean(report)));
          } else if (focused) {
            detail.push({ text: linesMissing(focused), style: { fg: tokens.textFaint } });
          }
          insetLines(frame.canvas, p, p.l, p.top, detail);
        }
      } else {
        const res = drawList(frame.canvas, { rows: fileRows, top: curTop, bottom: listBottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
      }
    }
  }

  draftLines.forEach((line, idx) => {
    const dy = draftStartY + idx;
    if (dy > 0 && dy <= frame.bottom && dy < frame.canvas.height - 1) {
      frame.canvas.put(frame.l, dy, clipText(line.text, Math.max(1, frame.r - frame.l + 1)), line.isNote ? { fg: tokens.textMuted } : { fg: tokens.warning, bold: true });
    }
  });
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 4. Two-Column Bookmarks Modal
// ---------------------------------------------------------------------------

export function filterBookmarks(items: readonly BookmarkRecord[], query: string): BookmarkRecord[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const score = (b: BookmarkRecord): number => {
    const lbl = b.label.toLowerCase();
    if (lbl === q) return 100;
    if (lbl.startsWith(q)) return 80;
    return lbl.includes(q) ? 60 : 0;
  };
  return items
    .map((b) => ({ b, s: score(b) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.b);
}

export function buildBookmarksModal(input: {
  readonly items: readonly BookmarkRecord[];
  /** Said when they can't be read. */
  readonly problem?: string | undefined;
  readonly query: string;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterBookmarks(input.items, input.query);
  const frame = beginModal(input.cols, input.rows, {
    title: 'Bookmarks',
    hints: [['↑↓', 'move'], ['⏎', 'copy'], ['ctrl+d', 'remove'], ['ctrl+u', 'clear'], ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Search the bookmarks', filtered.length < input.items.length ? `${filtered.length} of ${input.items.length}` : `${filtered.length} saved`);

  const bodyTop = frame.top + 2;
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: input.items.length > 0 ? 'No bookmark fits this search.' : 'No bookmarks yet. "Copy, Save or Bookmark" in the menu makes one of a reply.', muted: true }]
    : filtered.map((b, idx) => ({
        label: b.label,
        right: new Date(b.createdAt).toLocaleDateString(DATE_LANGUAGE),
        selected: idx === clamped,
        hitId: `bookmark:${idx}`,
        of: b.key,
      }));
  if (input.problem !== undefined) {
    const p = inset(frame.canvas, frame.l, bodyTop, frame.r - frame.l + 1, Math.max(3, frame.bottom - bodyTop + 1));
    insetLines(frame.canvas, p, p.l, p.top, [noticeLine(failedNotice(input.problem), tokens)]);
    return finishModal(frame);
  }

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = focused
      ? [
          { text: focused.label, style: { fg: tokens.text, bold: true } },
          { text: '' },
          ...(focused.savedPath ? [{ text: `Saved file: ${collapseHome(focused.savedPath)}`, style: { fg: tokens.textMuted } }] : []),
          { text: `Saved: ${new Date(focused.createdAt).toLocaleString(DATE_LANGUAGE)}`, style: { fg: tokens.textFaint } },
        ]
      : [{ text: 'What a bookmark is about stands here.', style: { fg: tokens.textFaint } }];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    drawNarrowList(frame, rows, bodyTop, focused && {
      text: focused.savedPath ? `${focused.label} · Saved file: ${collapseHome(focused.savedPath)}` : focused.label,
      style: { fg: tokens.textMuted },
    });
  }
  return finishModal(frame);
}
