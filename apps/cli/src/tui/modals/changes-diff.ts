import type { SurfaceLayer } from '../cell-grid.ts';
import type { BookmarkRecord } from '../selection-clipboard.ts';
import { formatSemanticDiffChip, type SemanticDiffSummary } from '../semantic-diff.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawList,
  drawTabs,
  finishModal,
  fitModalPresetHeight,
  inset,
  insetLines,
  NARROW_MODAL_BREAKPOINT,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { diffRows, maxDiffScroll } from './diff-pane.ts';
import { sanitizeModalInput } from './layout.ts';

// ---------------------------------------------------------------------------
// 3. Two-Column Changes / Diff Review Modal
// ---------------------------------------------------------------------------

export type ChangesViewScope = 'session' | 'working' | 'staged' | 'head';

export interface ChangedFileEntry {
  readonly path: string;
  /** Where a renamed file was before. */
  readonly oldPath?: string | undefined;
  readonly added: number;
  readonly removed: number;
  /** All of its changes are staged. */
  readonly staged?: boolean | undefined;
  readonly partlyStaged?: boolean | undefined;
  /** What `git add` and `git reset` have to be told for it: a renamed file is two paths. */
  readonly toStage?: readonly string[] | undefined;
  readonly toUnstage?: readonly string[] | undefined;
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
  /** A new file: nothing could bring it back. */
  readonly isUnknownToGit?: boolean | undefined;
}

export function buildSteerMessageFromReviewComments(
  comments: ReadonlyArray<{ readonly path: string; readonly line?: number | undefined; readonly comment: string }>,
): string {
  if (comments.length === 0) return '';
  return [
    'Please address these diff review comments:',
    ...comments.map((c, i) => `${i + 1}. ${c.path}${c.line ? `:${c.line}` : ''} — ${c.comment}`),
  ].join('\n');
}

/** Whether the stage key stages what is not staged yet, or takes back what is. */
export function isUnstaging(scope: ChangesViewScope, file: ChangedFileEntry): boolean {
  if (!file.toUnstage || !file.toStage) return Boolean(file.staged);
  return file.toUnstage.length > 0 && (scope === 'staged' || file.toStage.length === 0);
}

const changesHints = (scope: ChangesViewScope, focused: ChangedFileEntry | undefined): readonly KitHint[] => [
  ['tab', 'scope'],
  ['s', focused && isUnstaging(scope, focused) ? 'unstage' : 'stage'],
  ['r', 'revert'],
  ['c', 'comment'],
  ['g', 'commit'],
  ['m', 'reviewed'],
  ['←→', 'scroll'],
  ['shift+←→', 'page'],
  ['esc', 'close'],
];

const linesMissing = (file: ChangedFileEntry): string => (file.isCut ? 'Loading…' : file.noLines ?? 'No lines to show.');

interface StatusLine {
  readonly statusNotice?: string | undefined;
  readonly statusFailed?: boolean | undefined;
}

/** What became of the last key press, marked as done or failed. */
const statusText = ({ statusNotice, statusFailed }: StatusLine): string | undefined =>
  statusNotice ? `${statusFailed ? '✕' : '✓'} ${sanitizeModalInput(statusNotice)}` : undefined;

/** What stands above the changed lines of a file, as rows. */
function headOfFile(focused: ChangedFileEntry, status: StatusLine, width: number): { text: string; kind: 'notice' | 'path' | 'meta' }[] {
  const notice = statusText(status);
  const sem = focused.semanticDiff ? formatSemanticDiffChip(focused.semanticDiff) : '';
  const state = focused.staged ? 'staged' : focused.partlyStaged ? 'partly staged' : 'unstaged';
  const meta = [`+${focused.added} / -${focused.removed}`, state, focused.what, focused.reviewed ? 'reviewed' : '', sem].filter(Boolean).join(' · ');
  const rows = (text: string, most: number): string[] => wrapLines(sanitizeModalInput(text), width).slice(0, most);
  return [
    ...(notice ? [...rows(notice, 3), ''].map((text) => ({ text, kind: 'notice' as const })) : []),
    ...rows(focused.path, 2).map((text) => ({ text, kind: 'path' as const })),
    ...[...rows(meta, 3), ''].map((text) => ({ text, kind: 'meta' as const })),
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
  readonly cols: number;
  readonly rows: number;
}): { readonly max: number; readonly page: number } {
  const clamped = input.files.length > 0 ? Math.max(0, Math.min(input.files.length - 1, input.selectedIndex)) : 0;
  const focused = input.files[clamped];
  const hunks = focused?.hunks;
  if (!focused || !hunks || hunks.length <= 1) return { max: 0, page: 1 };

  const layout = computeModalFrameLayout(input.cols, input.rows, {
    hints: changesHints(input.scope, focused),
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
  });
  const bodyTop = layout.top + 2;
  const draftCount = (input.commentDraft !== undefined ? 1 : 0) + (input.commitDraft !== undefined ? 1 : 0);
  const draftStartY = draftCount > 0 ? Math.max(layout.top, layout.bottom - draftCount + 1) : layout.bottom + 1;
  const listBottom = Math.min(layout.bottom, draftCount > 0 ? draftStartY - 1 : layout.bottom);
  if (bodyTop > listBottom) return { max: 0, page: 1 };

  const innerW = layout.r - layout.l + 1;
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
    roomLines = Math.max(1, insetRoom - headOfFile(focused, input, wrapW).length);
  } else {
    let curTop = bodyTop;
    if (input.statusNotice && curTop <= listBottom) curTop += 1;
    const availH = Math.max(0, listBottom - curTop + 1);
    if (availH >= 7) {
      const fileCount = Math.max(1, input.files.length);
      const listH = Math.max(3, Math.min(Math.max(3, fileCount), Math.floor(availH * 0.4)));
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
  readonly recentCommits?: readonly string[] | undefined;
  readonly commentDraft?: string | undefined;
  readonly commitDraft?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly statusFailed?: boolean | undefined;
  /** Why the changes could not be read. */
  readonly problem?: string | undefined;
  readonly isLoading?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.files.length > 0 ? Math.max(0, Math.min(input.files.length - 1, input.selectedIndex)) : 0;
  const focused = input.files[clamped];
  const totalAdded = input.files.reduce((sum, f) => sum + f.added, 0);
  const totalRemoved = input.files.reduce((sum, f) => sum + f.removed, 0);
  const subLabel = input.files.length > 0
    ? `${input.files.length} file${input.files.length === 1 ? '' : 's'} · +${totalAdded}/-${totalRemoved}`
    : input.problem || input.isLoading ? '' : 'clean';
  const frame = beginModal(input.cols, input.rows, {
    title: 'Changes & Diff Review',
    sub: subLabel,
    hints: changesHints(input.scope, focused),
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const scopes: readonly ChangesViewScope[] = ['working', 'staged', 'head', 'session'];
  if (frame.top <= frame.bottom) {
    drawTabs(
      frame.canvas,
      frame.l,
      frame.top,
      scopes.map((s) => ({ id: s, label: s, active: s === input.scope })),
      frame.r,
    );
  }

  const bodyTop = frame.top + 2;

  const draftLines: string[] = [];
  if (input.commentDraft !== undefined) draftLines.push(`Comment draft: ${sanitizeModalInput(input.commentDraft)}▏`);
  if (input.commitDraft !== undefined) draftLines.push(`Commit message: ${sanitizeModalInput(input.commitDraft)}▏`);
  const draftStartY = draftLines.length > 0 ? Math.max(frame.top, frame.bottom - draftLines.length + 1) : frame.bottom + 1;
  const listBottom = Math.min(frame.bottom, draftLines.length > 0 ? draftStartY - 1 : frame.bottom);

  const fileRows: KitRow[] = input.files.length === 0
    ? [{ label: input.isLoading ? 'Loading…' : input.problem ? 'No changes to show.' : 'Working tree clean in this scope.', muted: true }]
    : input.files.map((f, idx) => ({
        mark: f.reviewed ? '✓' : f.staged ? '●' : f.partlyStaged ? '◐' : '○',
        markFg: f.reviewed || f.staged || f.partlyStaged ? tokens.success : tokens.textFaint,
        label: f.path,
        right: `+${f.added}/-${f.removed}`,
        rightFg: tokens.textMuted,
        selected: idx === clamped,
        hitId: `file:${idx}`,
      }));

  const status = statusText(input);
  const statusStyle = { fg: input.statusFailed ? tokens.error : tokens.success, bold: true };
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
      if (!focused && status) detail.push({ text: status, style: statusStyle }, { text: '' });
      if (focused) {
        const width = Math.max(1, p.r - p.l + 1);
        const styles = { notice: statusStyle, path: { fg: tokens.text, bold: true }, meta: { fg: tokens.brand } };
        for (const { text, kind } of headOfFile(focused, input, width)) detail.push({ text, style: styles[kind] });
        if (focused.hunks && focused.hunks.length > 0) {
          const room = Math.max(1, p.bottom - p.top + 1 - detail.length);
          detail.push(...diffRows(focused.hunks, input.diffScrollOffset ?? 0, width, room, tokens));
        } else {
          detail.push({ text: linesMissing(focused), style: { fg: tokens.textFaint } });
        }
      } else if (input.problem) {
        detail.push({ text: sanitizeModalInput(input.problem), style: { fg: tokens.error } });
      } else if (input.recentCommits && input.recentCommits.length > 0) {
        detail.push({ text: 'Recent commits', style: { fg: tokens.text, bold: true } });
        detail.push({ text: '' });
        for (const c of input.recentCommits.slice(0, 6)) detail.push({ text: c, style: { fg: tokens.textMuted } });
      } else if (!input.isLoading) {
        detail.push({ text: 'No changed files in this scope.', style: { fg: tokens.textFaint } });
      }
      insetLines(frame.canvas, p, p.l, p.top, detail);
    } else {
      let curTop = bodyTop;
      const innerW = Math.max(1, frame.r - frame.l + 1);
      if (status && curTop <= listBottom) {
        frame.canvas.put(frame.l, curTop, clipText(status, innerW), statusStyle);
        curTop += 1;
      }
      const availH = Math.max(0, listBottom - curTop + 1);
      if (focused && availH >= 7) {
        const listH = Math.max(3, Math.min(Math.max(3, fileRows.length), Math.floor(availH * 0.4)));
        const narrowListBottom = Math.min(listBottom, curTop + listH - 1);
        const res = drawList(frame.canvas, { rows: fileRows, top: curTop, bottom: narrowListBottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
        const diffTop = narrowListBottom + 1;
        const diffH = listBottom - diffTop + 1;
        if (diffH >= 3) {
          const p = inset(frame.canvas, frame.l, diffTop, innerW, diffH);
          const width = Math.max(1, p.r - p.l + 1);
          const detail: InsetLine[] = [
            { text: clipText(`${focused.path} (+${focused.added}/-${focused.removed}${focused.what ? ` · ${focused.what}` : ''})`, width), style: { fg: tokens.brand, bold: true } },
          ];
          if (focused.hunks && focused.hunks.length > 0) {
            detail.push(...diffRows(focused.hunks, input.diffScrollOffset ?? 0, width, Math.max(1, p.bottom - p.top), tokens));
          } else {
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
      frame.canvas.put(frame.l, dy, clipText(line, Math.max(1, frame.r - frame.l + 1)), { fg: tokens.warning, bold: true });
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
    const key = b.key.toLowerCase();
    if (key === q || lbl === q) return 100;
    if (lbl.startsWith(q) || key.startsWith(q)) return 80;
    if (lbl.includes(q)) return 60;
    if (key.includes(q)) return 50;
    return 0;
  };
  return items
    .map((b) => ({ b, s: score(b) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.b);
}

export function buildBookmarksModal(input: {
  readonly items: readonly BookmarkRecord[];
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
    title: 'Bookmarks & Saved Blocks',
    hints: [['↑↓', 'move'], ['⏎', 'copy'], ['ctrl+d', 'remove'], ['ctrl+u', 'clear'], ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Filter bookmarks by label or key', `${filtered.length} saved`);

  const bodyTop = frame.top + 2;
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: 'No bookmarks yet. Press b on a Work Tree block or use Block Actions.', muted: true }]
    : filtered.map((b, idx) => ({
        label: b.label,
        right: b.key,
        selected: idx === clamped,
        hitId: `bookmark:${idx}`,
      }));

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = focused
      ? [
          { text: focused.label, style: { fg: tokens.text, bold: true } },
          { text: focused.key, style: { fg: tokens.brand } },
          { text: '' },
          ...(focused.savedPath ? [{ text: `Saved file: ${focused.savedPath}`, style: { fg: tokens.textMuted } }] : []),
          { text: `Saved: ${new Date(focused.createdAt).toLocaleString()}`, style: { fg: tokens.textFaint } },
        ]
      : [{ text: 'Select a bookmark to inspect its saved path and key.', style: { fg: tokens.textFaint } }];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}
