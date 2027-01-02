import { nameOfProgram, SECRET_WANTED, secretPromptIn, stateWords } from '@goodvibes/client-runtime';
import { DATE_LANGUAGE, firstChars, type OneUseSecretPromptRecord } from '@goodvibes/contracts';
import { ASSISTANT_NAME } from '@goodvibes/contracts/assistant-calls';
import { START_AGAIN } from '@goodvibes/contracts/module-start-failures';
import { foldSearchText } from '@goodvibes/contracts/search-text';
import type { SurfaceLayer } from '../cell-grid.ts';
import type { PickerItem } from '../palette.ts';
import {
  beginModal,
  drawList,
  drawNarrowList,
  drawTabs,
  finishModal,
  fitModalPresetHeight,
  inset,
  insetLines,
  readableOn,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';
import { NOT_LOADED, noticeLine, putNarrowNotice } from './notice.ts';

// ---------------------------------------------------------------------------
// 0. Two-Column Command Palette (`Ctrl+K` / `/menu`)
// ---------------------------------------------------------------------------

const DO_THIS = 'Press Enter to do this.';

/** More than a row can show. A prompt from before is listed too, and can be megabytes long. */
const MAX_LABEL_CHARS = 1_000;

export function buildCommandPaletteModal(input: {
  readonly title: string;
  readonly placeholder?: string | undefined;
  readonly query: string;
  readonly items: readonly PickerItem[];
  readonly totalItemCount?: number | undefined;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.items.length > 0 ? Math.max(0, Math.min(input.items.length - 1, input.selectedIndex)) : 0;
  const focused = input.items[clamped];

  // Build grouped KitRow list with `✦ section` headers first so modal height fits content tightly
  const rows: KitRow[] = [];
  let lastCat: string | undefined;
  input.items.forEach((item, idx) => {
    const cat = item.category ?? 'actions';
    if (cat !== lastCat) {
      rows.push({ header: cat });
      lastCat = cat;
    }
    const label = firstChars(item.label, MAX_LABEL_CHARS);
    const slashMatch = /\(\/([a-z0-9-]+)\)$/.exec(label);
    const cleanLabel = slashMatch ? label.slice(0, slashMatch.index).trim() : label;
    const rightText = slashMatch
      ? `/${slashMatch[1]}`
      : label.startsWith('/')
        ? undefined
        : item.id.startsWith('cmd:')
          ? `/${item.id.slice(4)}`
          : undefined;
    rows.push({
      label: cleanLabel,
      right: rightText,
      selected: idx === clamped,
      hitId: `picker:${idx}`,
    });
  });
  if (rows.length === 0) {
    rows.push({ label: `Nothing matches "${sanitizeModalInput(input.query)}".`, muted: true });
  }

  const frame = beginModal(input.cols, input.rows, {
    title: input.title,
    hints: [['↑↓', 'move'], ['⏎', 'run'], ['tab', 'into the message'], ['ctrl+u', 'clear'], ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  const totalCount = `${input.items.length} item${input.items.length === 1 ? '' : 's'}`;
  searchRow(frame, frame.top, input.query, input.placeholder ?? 'Search the actions and settings', totalCount);

  const bodyTop = frame.top + 2;

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const innerW = frame.r - frame.l + 1;
    const detailW = Math.max(28, Math.floor(innerW * 0.38));
    const listX1 = frame.r - detailW - 3;
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);

    const label = firstChars(focused?.label ?? '', MAX_LABEL_CHARS);
    const slashMatch = /\(\/([a-z0-9-]+)\)$/.exec(label);
    const cleanTitle = slashMatch ? label.slice(0, slashMatch.index).trim() : label;
    const cmdChip = slashMatch ? `/${slashMatch[1]}` : focused?.id.startsWith('cmd:') ? `/${focused.id.slice(4)}` : label.startsWith('/') ? label : '';
    const detailLines: InsetLine[] = focused
      ? [
          { text: cleanTitle, style: { fg: tokens.text, bold: true } },
          { text: [focused.category, cmdChip].filter(Boolean).join(' · '), style: { fg: tokens.brand } },
          { text: '' },
          { text: focused.detail ?? DO_THIS, style: { fg: tokens.textMuted } },
        ]
      : [{ text: 'Type to search the actions, windows and settings.', style: { fg: tokens.textMuted } }];
    const cardH = Math.min(Math.max(3, frame.bottom - bodyTop + 1), Math.max(7, detailLines.length + 4));
    const p = inset(frame.canvas, listX1 + 3, bodyTop, detailW, cardH);
    insetLines(frame.canvas, p, p.l, p.top, detailLines);
  } else {
    drawNarrowList(frame, rows, bodyTop, focused && { text: focused.detail ?? DO_THIS, style: { fg: tokens.textMuted } });
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 11. Two-Column Interactive Session Picker Modal (`/sessions`)
// ---------------------------------------------------------------------------

export interface SessionModalEntry {
  readonly id: string;
  readonly title: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly status: string;
  readonly branchName?: string | undefined;
  readonly pinned?: boolean | undefined;
  readonly archived?: boolean | undefined;
  /** It was forked from another chat, or another one from it. */
  readonly hasBranches?: boolean | undefined;
  readonly messageCount?: number | undefined;
  readonly updatedAt?: number | undefined;
  /** How often its messages hold the words of the search, and the text around the best place. */
  readonly matches?: string | undefined;
  readonly excerpt?: string | undefined;
}

export function filterSessionModalEntries(
  items: readonly SessionModalEntry[],
  query: string,
): SessionModalEntry[] {
  const q = foldSearchText(query.trim());
  if (!q) return [...items];
  const score = (s: SessionModalEntry): number => {
    const title = foldSearchText(s.title);
    const branch = foldSearchText(s.branchName ?? '');
    const model = (s.model ?? '').toLowerCase();
    const driver = s.driverId.toLowerCase();
    const id = s.id.toLowerCase();
    if (title === q || id === q) return 100;
    if (title.startsWith(q)) return 90;
    if (title.includes(q)) return 80;
    if (branch.includes(q)) return 70;
    if (model.includes(q) || driver.includes(q)) return 60;
    if (id.includes(q)) return 40;
    return 0;
  };
  return items
    .map((item) => ({ item, s: score(item) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.item);
}

/** So many rows, with the line to search with, the list itself needs before there is room for others above it. */
const LEAST_ROWS_OF_LIST = 5;

/** The assistant, whose one chat stands above all others. */
export interface ListedAssistant {
  readonly name: string;
  readonly color: string | undefined;
  /** What was written last, or what is to be known first. */
  readonly text: string;
  readonly needsUser: boolean;
  readonly unread: number;
  /** What it does right now, and the same where there is less room. */
  readonly does: string;
  readonly doesShort: string;
  readonly isSetUp: boolean;
  /** Its chat is the one that is open. */
  readonly isOpen: boolean;
  readonly problem?: string | undefined;
}

/** The screens about chats that rows above the list lead to. */
const ABOUT_CHAT_SCREENS = {
  assistant: {
    label: ASSISTANT_NAME,
    about: 'One lasting chat with an agent that also works between your messages.',
  },
  'chat-handover': {
    label: 'Move, save or take in a chat…',
    about: 'Move a chat to GoodVibes on another computer, save it as a file, or take in one from a file.',
  },
  rooms: {
    label: 'Rooms…',
    about: 'Ask several agents in one conversation. Each answers in a chat of its own.',
  },
} as const;
export type ChatScreen = keyof typeof ABOUT_CHAT_SCREENS;
export const CHAT_SCREENS = Object.keys(ABOUT_CHAT_SCREENS) as readonly ChatScreen[];

/** Its name in its color, the first words of the last message, and how many no screen has shown yet. */
const assistantRow = ({ name, color, text, needsUser, unread, isOpen }: ListedAssistant, tokens: TuiThemeTokens): KitRow => ({
  ...(isOpen ? { mark: '●', markFg: tokens.success } : {}),
  spans: [
    { text: name, bold: true, ...(color ? { fg: readableOn(tokens.backgroundPanel, color) } : {}) },
    ...(text ? [{ text: `  ${text}`, fg: needsUser ? tokens.warning : tokens.textMuted }] : []),
  ],
  ...(unread > 0 ? { right: `${unread} unread`, rightFg: tokens.brand } : {}),
});

const aboutAssistant = ({ name, color, text, needsUser, does, problem }: ListedAssistant, tokens: TuiThemeTokens): InsetLine[] => [
  { text: name, style: { fg: color ? readableOn(tokens.backgroundPanel, color) : tokens.text, bold: true } },
  ...(does ? [{ text: does, style: { fg: tokens.textMuted } }] : []),
  ...(problem ? [{ text: problem, style: { fg: tokens.warning } }] : []),
  { text: '' },
  { text, style: { fg: needsUser ? tokens.warning : tokens.textMuted } },
];

export function buildSessionPickerModal(input: {
  /** Only those that fit the search. */
  readonly sessions: readonly SessionModalEntry[];
  /** What the rows above them lead to. These are the first ones to select. */
  readonly screens?: readonly ChatScreen[] | undefined;
  /** What the row of the assistant says. */
  readonly assistant?: ListedAssistant | undefined;
  /** False on a connection where conversations of other programs can't be taken in. */
  readonly canImport?: boolean | undefined;
  /** How many archived ones there are, when they can be shown instead of the others. */
  readonly archivedCount?: number | undefined;
  readonly isArchive?: boolean | undefined;
  /** How many there are, or how the search is doing. */
  readonly count: string;
  readonly isSearching?: boolean | undefined;
  /** The search in the messages failed. */
  readonly isNotSearched?: boolean | undefined;
  /** The secrets agents wait for now. */
  readonly secretPrompts?: readonly OneUseSecretPromptRecord[] | undefined;
  readonly activeSessionId: string;
  readonly query: string;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = input.sessions;
  const { screens = [], assistant } = input;
  const firstChat = screens.length;
  const clamped = Math.max(0, Math.min(firstChat + filtered.length - 1, input.selectedIndex));
  const screen = screens[clamped];
  const focused = filtered[clamped - firstChat];
  const waitsForSecret = (s: SessionModalEntry): boolean => secretPromptIn(input.secretPrompts ?? [], s.id) !== undefined;

  const frame = beginModal(input.cols, input.rows, {
    title: 'Chats',
    hints: [
      ['↑↓', 'move'],
      ['⏎', screen ? 'choose' : 'switch'],
      ...(screen === 'assistant' && assistant?.isSetUp ? [['→', 'its list, customize']] satisfies KitHint[] : []),
      ...(focused ? [['→', focused.hasBranches ? 'rename, compare, delete' : 'rename, delete'], ['ctrl+p', focused.pinned ? 'unpin' : 'pin'], ['ctrl+a', focused.archived ? 'unarchive' : 'archive']] satisfies KitHint[] : []),
      ...(input.archivedCount === undefined ? [] : [['tab', input.isArchive ? 'chats' : 'archived']] satisfies KitHint[]),
      ['ctrl+n', 'new chat'],
      ...(input.canImport === false ? [] : [['ctrl+o', 'import']] satisfies KitHint[]),
      ['esc', 'close'],
    ],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Search by title, model or message', input.count);
  if (input.archivedCount !== undefined) {
    drawTabs(frame.canvas, frame.l, frame.top + 1, [
      { id: 'chats', label: 'Chats', active: !input.isArchive },
      { id: 'archived', label: `Archived (${input.archivedCount})`, active: input.isArchive === true },
    ], frame.r);
  }

  const screenRows = screens.map((kind, idx): KitRow => ({
    ...(kind === 'assistant' && assistant ? assistantRow(assistant, tokens) : { label: ABOUT_CHAT_SCREENS[kind].label }),
    selected: idx === clamped,
    hitId: `session:${idx}`,
    of: kind,
  }));
  // They stay in sight however far the chats are scrolled, except in a window with hardly any room for them.
  const isAbove = screenRows.length > 0 && frame.bottom - frame.top + 1 >= LEAST_ROWS_OF_LIST + screenRows.length;
  const bodyTop = frame.top + 2 + (isAbove ? screenRows.length : 0);
  const chats: readonly KitRow[] = filtered.length === 0
    ? [{
        label: input.isSearching ? 'Searching…'
          : input.isNotSearched ? 'Press ↓ to search again.'
            : input.isArchive ? 'There are no archived chats.' : 'There is no such chat. Ctrl+N begins a new one.',
        muted: true,
      }]
    : filtered.map((s, idx) => ({
        mark: s.id === input.activeSessionId ? '●' : s.pinned ? '▴' : undefined,
        markFg: s.id === input.activeSessionId ? tokens.success : tokens.brand,
        label: s.title,
        ...(waitsForSecret(s)
          ? { right: SECRET_WANTED, rightFg: tokens.warning }
          : { right: [s.archived && !input.isArchive ? 'archived' : undefined, s.matches ?? s.model ?? nameOfProgram(s.driverId)].filter(Boolean).join(' · ') }),
        selected: idx + firstChat === clamped,
        current: s.id === input.activeSessionId,
        hitId: `session:${idx + firstChat}`,
        of: s.id,
      }));
  const rows = isAbove ? chats : [...screenRows, ...chats];

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  const listX1 = twoCol ? frame.l + Math.floor((frame.r - frame.l + 1) * 0.56) : frame.r;
  if (isAbove) drawList(frame.canvas, { rows: screenRows, top: frame.top + 2, bottom: bodyTop - 1, x0: frame.l, x1: listX1 });
  if (twoCol) {
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const aboutTop = frame.top + 2;
    const p = inset(frame.canvas, listX1 + 3, aboutTop, frame.r - (listX1 + 3) + 1, Math.max(4, frame.bottom - aboutTop + 1));
    const lines: InsetLine[] = focused
      ? [
          { text: focused.title, style: { fg: tokens.text, bold: true } },
          { text: focused.id, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: `Program: ${nameOfProgram(focused.driverId)}`, style: { fg: tokens.brand } },
          { text: `Model: ${focused.model ?? 'default'}`, style: { fg: tokens.textMuted } },
          ...(focused.branchName ? [{ text: `Branch: ${focused.branchName}`, style: { fg: tokens.textMuted } }] : []),
          ...(typeof focused.messageCount === 'number' ? [{ text: `Messages: ${focused.messageCount}`, style: { fg: tokens.textMuted } }] : []),
          { text: `Status: ${stateWords(focused.status)}`, style: { fg: focused.status === 'running' ? tokens.success : tokens.textMuted } },
          ...(focused.pinned || focused.archived
            ? [{ text: [focused.pinned ? 'Pinned' : '', focused.archived ? 'Archived' : ''].filter(Boolean).join(', '), style: { fg: tokens.textMuted } }]
            : []),
          ...(waitsForSecret(focused) ? [{ text: SECRET_WANTED, style: { fg: tokens.warning } }] : []),
          ...(focused.updatedAt ? [{ text: `Updated: ${new Date(focused.updatedAt).toLocaleString(DATE_LANGUAGE)}`, style: { fg: tokens.textFaint } }] : []),
          ...(focused.matches ? [{ text: '' }, { text: `${focused.matches} in messages`, style: { fg: tokens.brand } }] : []),
          ...(focused.excerpt ? [{ text: focused.excerpt, style: { fg: tokens.textMuted } }] : []),
        ]
      : screen === 'assistant' && assistant?.isSetUp ? aboutAssistant(assistant, tokens)
        : [{ text: screen ? ABOUT_CHAT_SCREENS[screen].about : 'Choose a chat to go to it, or press Ctrl+N for a new one.', style: { fg: tokens.textFaint } }];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const about = focused?.excerpt ?? (focused && [
      nameOfProgram(focused.driverId), focused.model, focused.branchName, stateWords(focused.status), focused.updatedAt && new Date(focused.updatedAt).toLocaleString(DATE_LANGUAGE),
    ].filter(Boolean).join(' · '));
    const aboutScreen = screen === 'assistant' && assistant?.isSetUp ? [assistant.does, assistant.text].filter(Boolean).join(' · ') : screen && ABOUT_CHAT_SCREENS[screen].about;
    drawNarrowList(frame, rows, bodyTop, { text: about ?? aboutScreen ?? '', style: { fg: tokens.textMuted } });
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 12. Two-Column Interactive Modules Modal (`/modules`)
// ---------------------------------------------------------------------------

export interface ModuleModalEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  /** Why it did not start, although it is on. */
  readonly bootError?: string | undefined;
}

export function filterModuleModalEntries(
  items: readonly ModuleModalEntry[],
  query: string,
): ModuleModalEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const score = (m: ModuleModalEntry): number => {
    const id = m.id.toLowerCase();
    const name = m.name.toLowerCase();
    if (id === q || name === q) return 100;
    if (id.startsWith(q) || name.startsWith(q)) return 85;
    if (id.includes(q) || name.includes(q)) return 70;
    return m.description.toLowerCase().includes(q) ? 30 : 0;
  };
  return items
    .map((m) => ({ m, s: score(m) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.m);
}

export function buildModulesModal(input: {
  readonly modules: readonly ModuleModalEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly statusNotice?: string | undefined;
  /** The list could not be loaded, and the notice says why. */
  readonly isNotLoaded?: boolean | undefined;
  /** The connection can't switch them. */
  readonly isLimited?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterModuleModalEntries(input.modules, input.query);
  const enabledCount = input.modules.filter((m) => m.enabled).length;
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Modules',
    ...(input.isNotLoaded ? {} : { sub: `${enabledCount} of ${input.modules.length} are on` }),
    hints: [['↑↓', 'move'], ...(input.isLimited ? [] : [[input.query.length > 0 ? '⏎' : 'space/⏎', 'turn on or off'] as const]), ['ctrl+u', 'clear'], ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'tall'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Search the modules', `${filtered.length} module${filtered.length === 1 ? '' : 's'}`);

  const bodyTop = frame.top + 2;
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: input.isNotLoaded ? NOT_LOADED : 'No module like that.', muted: true }]
    : filtered.map((m, idx) => {
        const color = m.bootError !== undefined ? tokens.error : m.enabled ? tokens.success : tokens.textFaint;
        return {
          mark: m.enabled ? '●' : '○',
          markFg: color,
          label: m.name,
          desc: m.bootError !== undefined ? `Does not start: ${m.bootError}` : m.id,
          right: m.enabled ? 'on' : 'off',
          rightFg: color,
          selected: idx === clamped,
          hitId: `module:${idx}`,
        };
      });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.58);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(4, frame.bottom - bodyTop + 1));
    const noticeLines: InsetLine[] = input.statusNotice ? [noticeLine(input.statusNotice, tokens), { text: '' }] : [];
    const lines: InsetLine[] = [
      ...noticeLines,
      ...(focused
        ? [
            { text: focused.name, style: { fg: tokens.text, bold: true } },
            { text: focused.id, style: { fg: tokens.brand } },
            { text: '' },
            ...(focused.bootError !== undefined
              ? [{ text: `Does not start: ${focused.bootError}`, style: { fg: tokens.error } }, { text: START_AGAIN }]
              : [{ text: focused.enabled ? 'On' : 'Off. Nothing of it runs.', style: { fg: focused.enabled ? tokens.success : tokens.textFaint } }]),
            { text: '' },
            { text: focused.description, style: { fg: tokens.textMuted } },
          ]
        : [{ text: 'A module adds something to GoodVibes. While it is off, nothing of it runs.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const listTop = input.statusNotice ? putNarrowNotice(frame, bodyTop, noticeLine(input.statusNotice, tokens)) : bodyTop;
    drawNarrowList(frame, rows, listTop, focused && (focused.bootError !== undefined
      ? { text: `Does not start: ${focused.bootError} ${START_AGAIN}`, style: { fg: tokens.error } }
      : { text: focused.description, style: { fg: tokens.textMuted } }));
  }
  return finishModal(frame);
}
