import { stripAllAnsi } from '../ansi-sanitize.ts';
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
import { fitModalHeight, sanitizeModalInput } from './layout.ts';

// ---------------------------------------------------------------------------
// 3. Two-Column Changes / Diff Review Modal
// ---------------------------------------------------------------------------

export type ChangesViewScope = 'session' | 'working' | 'staged' | 'head';

export interface ChangedFileEntry {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly staged?: boolean | undefined;
  readonly reviewed?: boolean | undefined;
  readonly semanticDiff?: SemanticDiffSummary | undefined;
  readonly hunks?: readonly string[] | undefined;
  readonly firstHunkPatch?: string | undefined;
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

const CHANGES_MODAL_HINTS: readonly KitHint[] = [
  ['tab', 'scope'],
  ['s', 'stage'],
  ['r', 'revert'],
  ['c', 'comment'],
  ['g', 'commit'],
  ['m', 'reviewed'],
  ['←→', 'scroll diff'],
  ['esc', 'close'],
];

/** Measure exact maximum `diffScrollOffset` for the focused file in `buildChangesModal`. */
export function measureChangesDiffMaxScroll(input: {
  readonly files: readonly ChangedFileEntry[];
  readonly selectedIndex: number;
  readonly recentCommits?: readonly string[] | undefined;
  readonly commentDraft?: string | undefined;
  readonly commitDraft?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
}): number {
  const clamped = input.files.length > 0 ? Math.max(0, Math.min(input.files.length - 1, input.selectedIndex)) : 0;
  const focused = input.files[clamped];
  const hunks = focused?.hunks;
  if (!hunks || hunks.length <= 1) return 0;

  const maxFileHunks = input.files.reduce((max, f) => Math.max(max, f.hunks?.length ?? 0), 0);
  const commitCount = input.recentCommits?.length ?? 0;
  const desiredBody = Math.max(
    14,
    Math.max(input.files.length + 4, maxFileHunks > 0 ? Math.min(26, maxFileHunks + 8) : commitCount + 7) + 2,
  );
  const layout = computeModalFrameLayout(input.cols, input.rows, {
    hints: CHANGES_MODAL_HINTS,
    height: fitModalHeight(input.rows, desiredBody, 2),
    center: true,
  });
  const bodyTop = layout.top + 2;
  const draftCount = (input.commentDraft !== undefined ? 1 : 0) + (input.commitDraft !== undefined ? 1 : 0);
  const draftStartY = draftCount > 0 ? Math.max(layout.top, layout.bottom - draftCount + 1) : layout.bottom + 1;
  const listBottom = Math.min(layout.bottom, draftCount > 0 ? draftStartY - 1 : layout.bottom);
  if (bodyTop > listBottom) return Math.max(0, hunks.length - 1);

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
    const headerLines = 3 + (input.statusNotice ? 2 : 0) + 1; // path, meta, blank, optional notice, scroll-up indicator
    roomLines = Math.max(1, insetRoom - headerLines);
    wrapW = Math.max(1, insetW - 4);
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
      return 0;
    }
  }

  // Count how many trailing hunks fit inside `roomLines` accounting for wrapping
  let usedLines = 0;
  let tailHunks = 0;
  for (let i = hunks.length - 1; i >= 0; i -= 1) {
    const clean = stripAllAnsi(hunks[i]!);
    const lineCount = clean === '' ? 1 : wrapLines(clean, wrapW).length;
    if (tailHunks > 0 && usedLines + lineCount > roomLines) break;
    usedLines += lineCount;
    tailHunks += 1;
    if (usedLines >= roomLines) break;
  }
  return Math.max(0, hunks.length - Math.max(1, tailHunks));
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
  const maxFileHunks = input.files.reduce((max, f) => Math.max(max, f.hunks?.length ?? 0), 0);
  const commitCount = input.recentCommits?.length ?? 0;
  // Lock height across all files & draft toggles in this scope so Up/Down and c/g never jump the modal
  const desiredBody = Math.max(
    14,
    Math.max(input.files.length + 4, maxFileHunks > 0 ? Math.min(26, maxFileHunks + 8) : commitCount + 7) + 2,
  );
  const subLabel = input.files.length > 0
    ? `${input.files.length} file${input.files.length === 1 ? '' : 's'} · +${totalAdded}/-${totalRemoved}`
    : 'clean';
  const frame = beginModal(input.cols, input.rows, {
    title: 'Changes & Diff Review',
    sub: subLabel,
    hints: CHANGES_MODAL_HINTS,
    height: fitModalHeight(input.rows, desiredBody, 2),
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
    ? [{ label: 'Working tree clean in this scope.', muted: true }]
    : input.files.map((f, idx) => ({
        mark: f.reviewed ? '✓' : f.staged ? '●' : '○',
        markFg: f.reviewed || f.staged ? tokens.success : tokens.textFaint,
        label: f.path,
        right: `+${f.added}/-${f.removed}`,
        rightFg: tokens.textMuted,
        selected: idx === clamped,
        hitId: `file:${idx}`,
      }));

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
      if (input.statusNotice) {
        detail.push({ text: `✓ ${sanitizeModalInput(input.statusNotice)}`, style: { fg: tokens.success, bold: true } });
        detail.push({ text: '' });
      }
      if (focused) {
        detail.push({ text: focused.path, style: { fg: tokens.text, bold: true } });
        const sem = focused.semanticDiff ? formatSemanticDiffChip(focused.semanticDiff) : '';
        detail.push({
          text: `+${focused.added} / -${focused.removed} · ${focused.staged ? 'staged' : 'unstaged'}${focused.reviewed ? ' · reviewed' : ''}${sem ? ` · ${sem}` : ''}`,
          style: { fg: tokens.brand },
        });
        detail.push({ text: '' });
        if (focused.hunks && focused.hunks.length > 0) {
          const diffStart = Math.max(0, Math.min(Math.max(0, focused.hunks.length - 1), input.diffScrollOffset ?? 0));
          if (diffStart > 0) {
            detail.push({ text: `↑ ${diffStart} lines above (← to scroll up)`, style: { fg: tokens.textFaint } });
          }
          for (const h of focused.hunks.slice(diffStart, diffStart + 28)) {
            const clean = stripAllAnsi(h);
            const fg = clean.startsWith('+')
              ? tokens.success
              : clean.startsWith('-')
                ? tokens.error
                : clean.startsWith('@@')
                  ? tokens.info
                  : tokens.textMuted;
            detail.push({ text: clean, style: { fg } });
          }
        } else {
          detail.push({ text: 'No unified diff hunks available for this file.', style: { fg: tokens.textFaint } });
        }
      } else if (input.recentCommits && input.recentCommits.length > 0) {
        detail.push({ text: 'Recent commits', style: { fg: tokens.text, bold: true } });
        detail.push({ text: '' });
        for (const c of input.recentCommits.slice(0, 6)) detail.push({ text: c, style: { fg: tokens.textMuted } });
      } else {
        detail.push({ text: 'No changed files in this scope.', style: { fg: tokens.textFaint } });
      }
      insetLines(frame.canvas, p, p.l, p.top, detail);
    } else {
      let curTop = bodyTop;
      const innerW = Math.max(1, frame.r - frame.l + 1);
      if (input.statusNotice && curTop <= listBottom) {
        frame.canvas.put(frame.l, curTop, clipText(`✓ ${sanitizeModalInput(input.statusNotice)}`, innerW), { fg: tokens.success, bold: true });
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
          const detail: InsetLine[] = [
            { text: `${focused.path} (+${focused.added}/-${focused.removed})`, style: { fg: tokens.brand, bold: true } },
          ];
          if (focused.hunks && focused.hunks.length > 0) {
            const diffStart = Math.max(0, Math.min(Math.max(0, focused.hunks.length - 1), input.diffScrollOffset ?? 0));
            for (const h of focused.hunks.slice(diffStart, diffStart + Math.max(1, diffH - 2))) {
              const clean = stripAllAnsi(h);
              const fg = clean.startsWith('+')
                ? tokens.success
                : clean.startsWith('-')
                  ? tokens.error
                  : clean.startsWith('@@')
                    ? tokens.info
                    : tokens.textMuted;
              detail.push({ text: clean, style: { fg } });
            }
          } else {
            detail.push({ text: 'No unified diff hunks available for this file.', style: { fg: tokens.textFaint } });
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
    height: fitModalHeight(input.rows, Math.max(12, input.items.length + 4)),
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
