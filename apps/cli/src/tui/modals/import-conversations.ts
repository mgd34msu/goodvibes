/** Draws "Import conversations": the conversations of the other programs, in one list. */
import {
  additionalFoldersText,
  conversationTitle,
  lastUsedText,
  whyNotDone,
  type ConversationList,
  type ConversationListView,
  type ConversationRow,
} from '@goodvibes/client-runtime';
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  clipText,
  drawList,
  drawTabs,
  finishModal,
  fitModalPresetHeight,
  inset,
  insetLines,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  tailText,
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { getDisplayWidth } from '../width.ts';

/** The screen as it is open now. */
export interface ImportScreen {
  readonly kind: 'import';
  /** The project the screen was opened from; its folder can be shown alone. */
  readonly project: { readonly name: string; readonly path: string } | undefined;
  readonly list: ConversationList;
  view: ConversationListView;
  isAllFolders: boolean;
  /** The key of the only program shown. */
  program: string | undefined;
  query: string;
  /** The selection stays on its conversation while others come in above it. */
  selectedKey: string | undefined;
  picked: ReadonlyMap<string, ConversationRow>;
  importing: ReadonlySet<string>;
  failures: ReadonlyMap<string, string>;
  /** The conversation to delete, once that is confirmed. */
  deletingKey: string | undefined;
  notice: string | undefined;
  /** Counts what changed, so that it is drawn again. */
  revision: number;
}

/** A long account name must not take the place of the titles; the selected row says it whole. */
const FROM_WIDTH = 26;

type DrawnScreen = Omit<ImportScreen, 'kind' | 'list'>;

export function selectedConversation({ view, selectedKey }: Pick<ImportScreen, 'view' | 'selectedKey'>): number {
  return Math.max(0, view.rows.findIndex(({ key }) => key === selectedKey));
}

function hintsOf(screen: DrawnScreen, focused: ConversationRow | undefined): KitHint[] {
  if (screen.deletingKey) return [['y', 'delete'], ['esc', 'keep it']];
  const enter = screen.picked.size > 0 ? `import ${screen.picked.size}` : focused?.sessionId ? 'open' : 'import';
  return [
    ['↑↓', 'move'],
    ['⏎', enter],
    ['tab', 'select'],
    ['←→', 'program'],
    ...(screen.project ? [['ctrl+f', screen.isAllFolders ? 'this folder' : 'all folders'] as const] : []),
    ...(focused?.canDelete && !focused.sessionId ? [['ctrl+d', 'delete'] as const] : []),
    ...(screen.view.problem || screen.view.programs.some(({ problem }) => problem) ? [['ctrl+r', 'try again'] as const] : []),
    ['esc', 'close'],
  ];
}

function noteOf(screen: DrawnScreen, row: ConversationRow): string | undefined {
  const failure = screen.failures.get(row.key);
  if (failure) return whyNotDone('Not imported', failure);
  if (row.sessionId) return 'Already here';
  if (row.isFolderGone) return 'Its folder no longer exists';
  return row.isWithoutHistory ? 'What was said in it cannot be shown here' : undefined;
}

/** A folder that is too long keeps its end, which tells it apart from others. */
function folderText(cwd: string, width: number): string {
  const text = sanitizeDisplayText(cwd);
  return getDisplayWidth(text) <= width ? text : `…${tailText(text, width - 1)}`;
}

function emptyText({ view, query, isAllFolders }: DrawnScreen): string | undefined {
  if (view.isAsking) {
    const asked = view.programs.filter(({ isAsking }) => isAsking).map(({ name }) => name);
    return asked.length > 0 ? `Asking ${asked.join(', ')}…` : 'Asking the programs…';
  }
  if (!view.isAnswered) return undefined;
  if (query.trim()) return 'No conversation fits this search.';
  return isAllFolders ? 'No conversations.' : 'No conversations in this folder. Ctrl+F shows all folders.';
}

export function buildImportModal(input: {
  readonly screen: DrawnScreen;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const { screen } = input;
  const { view, project } = screen;
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const at = selectedConversation(screen);
  const focused = view.rows[at];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Import conversations',
    hints: hintsOf(screen, focused),
    height: fitModalPresetHeight(input.rows, 'tall'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  const innerWidth = frame.r - frame.l + 1;
  const isWide = !frame.canvas.compact && innerWidth >= 72;
  const listRight = isWide ? frame.l + Math.floor(innerWidth * 0.6) : frame.r;

  const missing = view.programs.filter(({ isNotInstalled }) => isNotInstalled).map(({ name }) => name);
  const empty = view.rows.length === 0 ? emptyText(screen) : undefined;
  const said = (text: string): string[] => wrapLines(sanitizeDisplayText(text), listRight - frame.l - 3);
  const rows: KitRow[] = [
    ...[view.problem, ...view.programs.map(({ problem }) => problem)].flatMap((problem): KitRow[] =>
      (problem ? said(problem).map((label, idx) => ({ mark: idx === 0 ? '!' : undefined, markFg: tokens.warning, label, labelFg: tokens.warning })) : [])),
    ...[missing.length > 0 ? `Not installed: ${missing.join(', ')}` : undefined, empty].flatMap((text): KitRow[] =>
      (text ? said(text).map((label) => ({ label, muted: true })) : [])),
    ...view.rows.map((row, idx): KitRow => {
      const isFailed = screen.failures.has(row.key);
      return {
        mark: screen.picked.has(row.key) ? '✓' : isFailed ? '✗' : row.sessionId ? '●' : undefined,
        markFg: isFailed ? tokens.warning : row.sessionId ? tokens.success : tokens.brand,
        label: sanitizeDisplayText(conversationTitle(row)),
        right: screen.importing.has(row.key)
          ? 'importing…'
          : sanitizeDisplayText([clipText(row.from, FROM_WIDTH), lastUsedText(row.lastUsedAt)].filter(Boolean).join(' · ')),
        muted: row.isFolderGone === true && !row.sessionId,
        selected: idx === at,
        hitId: `import:${row.key}`,
        of: row.key,
      };
    }),
  ];

  const count = `${view.rows.length}${view.hasMore ? '+' : ''} conversation${view.rows.length === 1 && !view.hasMore ? '' : 's'}`;
  searchRow(frame, frame.top, screen.query, 'Search titles and folders', view.isAsking && view.rows.length > 0 ? `${count}, asking…` : count);
  const folders = [
    ...(project ? [{ id: 'import-folder', label: sanitizeDisplayText(project.name), active: !screen.isAllFolders }] : []),
    { id: 'import-all', label: 'All folders', active: screen.isAllFolders },
  ];
  const program = view.programs.find(({ key }) => key === screen.program);
  const afterFolders = drawTabs(frame.canvas, frame.l, frame.top + 1, folders, frame.r);
  drawTabs(frame.canvas, afterFolders + 2, frame.top + 1, [
    { id: 'import-program', label: sanitizeDisplayText(program?.name ?? 'All programs'), active: screen.program !== undefined },
  ], frame.r);

  const deleting = view.rows.find(({ key }) => key === screen.deletingKey);
  const notice = deleting
    ? `${deleting.from} deletes "${conversationTitle(deleting)}" for good. Press y to delete it.`
    : screen.notice;
  if (notice) {
    frame.canvas.put(frame.l, frame.top + 2, clipText(sanitizeDisplayText(notice), innerWidth), { fg: deleting ? tokens.warning : tokens.accent });
  }

  const bodyTop = frame.top + 3;
  const note = focused ? noteOf(screen, focused) : undefined;
  if (isWide) {
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listRight });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listRight + 3, bodyTop, frame.r - (listRight + 3) + 1, Math.max(4, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = focused
      ? [
          { text: sanitizeDisplayText(conversationTitle(focused)), style: { fg: tokens.text, bold: true } },
          { text: sanitizeDisplayText(focused.from), style: { fg: tokens.brand } },
          ...(focused.lastUsedAt === undefined ? [] : [{ text: `Last used ${new Date(focused.lastUsedAt).toLocaleString()}`, style: { fg: tokens.textMuted } }]),
          ...[focused.cwd, ...(focused.additionalFolders ?? [])].flatMap((folder, idx) => [
            ...(idx === 1 ? [{ text: 'Also works in', style: { fg: tokens.textFaint } }] : []),
            { text: folderText(folder, p.r - p.l + 1), style: { fg: tokens.textMuted } },
          ]),
          ...(note ? [{ text: '' }, { text: sanitizeDisplayText(note), style: { fg: screen.failures.has(focused.key) ? tokens.warning : tokens.textFaint } }] : []),
        ]
      : [];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const isRoomBelow = focused !== undefined && frame.bottom - bodyTop >= 4;
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: isRoomBelow ? frame.bottom - 2 : frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    if (focused && isRoomBelow) {
      frame.canvas.put(frame.l, frame.bottom - 1, folderText(focused.cwd, innerWidth), { fg: tokens.textMuted });
      const below = [note, additionalFoldersText(focused)].filter(Boolean).join(' · ');
      if (below) frame.canvas.put(frame.l, frame.bottom, clipText(sanitizeDisplayText(below), innerWidth), { fg: tokens.textFaint });
    }
  }
  return finishModal(frame);
}
