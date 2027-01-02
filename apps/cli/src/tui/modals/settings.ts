import { isNotInstalled, levelCountsFor, nameOfProgram, programCalled, programInList } from '@goodvibes/client-runtime';
import { AUTONOMY_LEVEL_SPECS, type AutonomyLevel, type ProgramSwitch, type ReasoningEffort } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawList,
  drawMeter,
  drawTabs,
  finishModal,
  firstLines,
  fitModalPresetHeight,
  gradientAt,
  inset,
  INSET_PAD_X,
  insetLines,
  NARROW_MODAL_BREAKPOINT,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  wrapLines,
  type InsetLine,
  type KitRow,
} from '../surface-kit.ts';
import { getThemeTokens, type TuiThemePalette, type TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';
import { noticeLine } from './notice.ts';

function drawAutonomyBar(
  canvas: ReturnType<typeof beginModal>['canvas'],
  x: number,
  y: number,
  maxWidth: number,
  clamped: number,
  tick: number,
  tokens: TuiThemeTokens,
  bg?: string,
  showLabels = false,
): number {
  const stopColors = [tokens.info, tokens.primary, tokens.accent, tokens.warning, '#f5a97a', tokens.error];
  const shortLabels = ['off', 'low', 'med', 'high', 'max', 'YOLO!'];
  const isYolo = clamped === AUTONOMY_LEVEL_SPECS.length - 1;
  const segW = Math.max(3, Math.min(11, Math.floor((maxWidth - 8) / 5)));
  const dotPositions: number[] = [];
  let sx = x;
  AUTONOMY_LEVEL_SPECS.forEach((_spec, idx) => {
    const filled = idx <= clamped;
    const segColor = isYolo
      ? ((idx + tick) % 2 === 0 ? tokens.error : '#ff4fd8')
      : (stopColors[idx] ?? tokens.primary);
    if (idx > 0) {
      for (let k = 0; k < segW; k += 1) {
        const barFg = filled
          ? (isYolo ? segColor : gradientAt(stopColors[idx - 1] ?? tokens.primary, segColor, k, segW))
          : tokens.borderActive;
        sx = canvas.put(sx, y, filled ? '━' : '┄', { fg: barFg, bold: filled && isYolo, ...(bg ? { bg } : {}) });
      }
    }
    dotPositions.push(sx);
    const dotChar = idx === clamped ? '◉' : filled ? '●' : '○';
    sx = canvas.put(sx, y, dotChar, { fg: filled ? segColor : tokens.borderActive, bold: idx === clamped, ...(bg ? { bg } : {}) });
  });
  if (showLabels) {
    let lastEnd = x - 1;
    dotPositions.forEach((dx, idx) => {
      const lbl = shortLabels[idx] ?? '';
      const start = Math.max(lastEnd + 1, Math.max(x, dx - Math.floor(lbl.length / 2)));
      if (start + lbl.length <= x + maxWidth) {
        const active = idx === clamped;
        const lblColor = active
          ? (isYolo ? ((tick % 2 === 0) ? tokens.error : '#ff4fd8') : (stopColors[idx] ?? tokens.brand))
          : tokens.textFaint;
        lastEnd = canvas.put(start, y + 1, lbl, { fg: lblColor, bold: active, ...(bg ? { bg } : {}) });
      }
    });
    return 2;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// 7. Two-Column Onboarding Wizard (`/setup`)
// ---------------------------------------------------------------------------

export const ONBOARDING_TOPICS = [
  'model', 'sign-in', 'chat-apps', 'cloudflare', 'safety',
  'memory', 'telemetry', 'automation', 'devices-voice', 'provider-behaviour', 'advanced',
] as const;

export type OnboardingTopic = (typeof ONBOARDING_TOPICS)[number];

const TOPIC_NAMES: Readonly<Record<OnboardingTopic, string>> = {
  model: 'Model',
  'sign-in': 'Sign-in',
  'chat-apps': 'Channels',
  cloudflare: 'Cloudflare',
  safety: 'Autonomy',
  memory: 'Memory',
  telemetry: 'Measurements',
  automation: 'Schedules',
  'devices-voice': 'Devices and voice',
  'provider-behaviour': 'Reasoning',
  advanced: 'More',
};

export type OnboardingFieldKind =
  | 'checklist' | 'radio' | 'action' | 'text' | 'masked' | 'modelPicker' | 'acknowledgement' | 'status';

export interface OnboardingField {
  readonly id: string;
  readonly label: string;
  readonly kind: OnboardingFieldKind;
  readonly description: string;
  readonly value: string | boolean;
  readonly dirty?: boolean | undefined;
  readonly validationError?: string | undefined;
}

type ProgramsFound = Parameters<typeof programInList>[0];

/** Whether a field is one to type in. */
export const isTypedField = ({ kind }: OnboardingField): boolean => kind === 'text' || kind === 'masked' || kind === 'modelPicker';

export function buildOnboardingWizardModal(input: {
  readonly topic: OnboardingTopic;
  /** Where the cursor stands in the text of the selected field. */
  readonly cursor?: number | undefined;
  readonly fields: readonly OnboardingField[];
  readonly selectedIndex: number;
  /** How the programs that can answer stand. */
  readonly programs?: ProgramsFound | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const topicIdx = Math.max(0, ONBOARDING_TOPICS.indexOf(input.topic));
  const clamped = input.fields.length > 0 ? Math.max(0, Math.min(input.fields.length - 1, input.selectedIndex)) : 0;
  const focused = input.fields[clamped];
  const program = focused?.id === 'driver' ? programCalled(String(focused.value)) : undefined;
  const programLine = program && isNotInstalled(input.programs ?? [], program)
    ? [{ text: `${nameOfProgram(program)} is not installed on the computer of GoodVibes.`, style: { fg: tokens.warning } }] : [];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Setup',
    crumbs: [TOPIC_NAMES[input.topic]],
    sub: `${topicIdx + 1}/${ONBOARDING_TOPICS.length}`,
    hints: [['↑↓', 'field'], ['←→', 'topic'], ['⏎', 'edit'], ['ctrl+s', 'save'], ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const fieldRows: KitRow[] = input.fields.map((f, idx) => {
    let displayVal: string;
    if (f.kind === 'checklist' || f.kind === 'acknowledgement') displayVal = f.value ? '● on' : '○ off';
    else if (f.kind === 'radio') displayVal = f.value ? '◉' : '○';
    else if (f.kind === 'action') displayVal = '▶';
    else if (f.kind === 'masked') displayVal = f.value ? '••••••••' : 'none';
    else displayVal = sanitizeModalInput(String(f.value || 'none'));
    const value = String(f.value);
    return {
      ...(idx === clamped && f.value && isTypedField(f)
        ? { typed: { text: f.kind === 'masked' ? '•'.repeat(value.length) : value, cursor: input.cursor ?? value.length } } : {}),
      mark: f.dirty ? '◇' : undefined,
      markFg: tokens.warning,
      label: f.label,
      right: displayVal,
      selected: idx === clamped,
      hitId: `setup-field:${idx}`,
    };
  });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const railW = 22;
    const railX1 = frame.l + railW - 1;
    const topicRows: KitRow[] = ONBOARDING_TOPICS.map((t, idx) => ({
      label: TOPIC_NAMES[t],
      current: idx === topicIdx,
      mark: idx === topicIdx ? '▸' : undefined,
      markFg: tokens.brand,
      hitId: `setup-topic:${idx}`,
    }));
    drawList(frame.canvas, { rows: topicRows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: railX1 });

    const rightX0 = railX1 + 4;
    const rightW = Math.max(20, frame.r - rightX0 + 1);
    const maxListBottom = Math.max(frame.top, frame.bottom - (focused ? (focused.validationError ? 6 : 5) + programLine.length : 0));
    const res = drawList(frame.canvas, { rows: fieldRows, top: frame.top, bottom: maxListBottom, x0: rightX0, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    if (focused) {
      const cardTop = Math.min(maxListBottom + 1, frame.top + Math.max(1, res.rendered) + 1);
      const cardH = Math.max(4, frame.bottom - cardTop + 1);
      if (cardTop + 3 <= frame.bottom) {
        const p = inset(frame.canvas, rightX0 - 1, cardTop, Math.min(rightW + 1, frame.r - (rightX0 - 1) + 1), cardH);
        insetLines(frame.canvas, p, p.l, p.top, [
          ...(focused.validationError ? [{ text: `Error: ${focused.validationError}`, style: { fg: tokens.error, bold: true } }] : []),
          { text: focused.label, style: { fg: tokens.text, bold: true } },
          ...programLine,
          { text: focused.description, style: { fg: tokens.textMuted } },
        ]);
      }
    }
  } else {
    const footerReserve = focused ? (focused.validationError ? 5 : 4) + programLine.length : 0;
    const narrowListBottom = Math.max(frame.top, frame.bottom - footerReserve);
    const res = drawList(frame.canvas, { rows: fieldRows, top: frame.top, bottom: narrowListBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    if (focused) {
      const cardTop = Math.min(narrowListBottom + 1, frame.top + Math.max(1, res.rendered) + 1);
      const cardH = frame.bottom - cardTop + 1;
      if (cardH >= 3) {
        const p = inset(frame.canvas, frame.l, cardTop, Math.max(1, frame.r - frame.l + 1), cardH);
        insetLines(frame.canvas, p, p.l, p.top, [
          ...(focused.validationError ? [{ text: `Error: ${focused.validationError}`, style: { fg: tokens.error, bold: true } }] : []),
          { text: focused.label, style: { fg: tokens.text, bold: true } },
          ...programLine,
          { text: focused.description, style: { fg: tokens.textMuted } },
        ]);
      } else if (focused.validationError && frame.bottom >= frame.top) {
        frame.canvas.put(frame.l, frame.bottom, clipText(`Error: ${focused.validationError}`, Math.max(1, frame.r - frame.l + 1)), { fg: tokens.error, bold: true });
      }
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 8. Two-Column Interactive Settings Screen (`/settings`)
//    Content-fitted layout with live in-pane visual widgets & zero empty voids
// ---------------------------------------------------------------------------

export const SETTINGS_TOPICS = [
  'Autonomy',
  'Models',
  'Appearance',
  'Context',
  'Workspace',
  'Extensions',
  'Automation',
  'System',
] as const;

export type SettingsTopic = (typeof SETTINGS_TOPICS)[number];

export type SettingsEntryKind = 'toggle' | 'cycle' | 'action' | 'info';

export interface SettingsModalEntry {
  readonly id: string;
  readonly category: string;
  readonly label: string;
  readonly description: string;
  readonly kind: SettingsEntryKind;
  readonly value: string;
  readonly settingKey?: string | undefined;
  /** What a switch stores, when that isn't just true or false. */
  readonly values?: ProgramSwitch['values'];
  readonly choices?: readonly string[] | undefined;
  /** What is stored could not be read; Enter reads it again. */
  readonly isNotRead?: boolean | undefined;
}

/** What the service says of the decision model along with the level. */
export interface DecisionModelState {
  readonly decisionModelAvailable?: boolean | undefined;
  /** One is set and does not answer. */
  readonly decisionModelFails?: boolean | undefined;
  /** The level that counts acts like another one meanwhile, which is worth saying. */
  readonly fallbackActive?: boolean | undefined;
  /** The level that counts meanwhile. */
  readonly effectiveLevel?: AutonomyLevel | undefined;
  /** Why there is none, and what Medium and High do then. */
  readonly fallbackReason?: string | undefined;
}

/** What stands beside the levels about it; nothing until the service has said it. */
function decisionModelLine(
  { decisionModelAvailable, decisionModelFails, fallbackReason }: DecisionModelState, tokens: TuiThemeTokens,
): { readonly text: string; readonly fg: string; readonly bold: boolean } | undefined {
  if (decisionModelAvailable) return { text: '● The decision model decides at Medium and High.', fg: tokens.success, bold: false };
  if (!fallbackReason) return undefined;
  return decisionModelFails
    ? { text: `⚠ ${fallbackReason}`, fg: tokens.warning, bold: true }
    : { text: `○ ${fallbackReason}`, fg: tokens.textMuted, bold: false };
}

export interface SettingsLiveContext {
  readonly autonomyLevel?: AutonomyLevel | undefined;
  /** The levels of the open chat, when it has its own. */
  readonly chatAutonomyLevel?: AutonomyLevel | undefined;
  readonly chatReasoningEffort?: ReasoningEffort | undefined;
  readonly decisionModel?: DecisionModelState | undefined;
  readonly spinnerTick?: number | undefined;
  readonly providers?: ReadonlyArray<{ readonly id: string; readonly configured: boolean }> | undefined;
  readonly activeTheme?: TuiThemePalette | undefined;
  readonly contextUsedTokens?: number | undefined;
  readonly contextWindow?: number | undefined;
  readonly gitBranch?: string | undefined;
  readonly gitDirty?: boolean | undefined;
  readonly sessionCount?: number | undefined;
  readonly mcpServerCount?: number | undefined;
  readonly modulesEnabled?: number | undefined;
  readonly modulesTotal?: number | undefined;
  readonly version?: string | undefined;
  readonly connectionLabel?: string | undefined;
}

export function filterSettingsEntries(
  items: readonly SettingsModalEntry[],
  query: string,
  topic?: string | undefined,
): SettingsModalEntry[] {
  const q = query.trim().toLowerCase();
  if (q) {
    const score = (item: SettingsModalEntry): number => {
      const lbl = item.label.toLowerCase();
      const key = (item.settingKey ?? '').toLowerCase();
      const cat = item.category.toLowerCase();
      const val = item.value.toLowerCase();
      const desc = item.description.toLowerCase();
      if (lbl === q || key === q) return 100;
      if (lbl.startsWith(q)) return 90;
      if (lbl.includes(q)) return 80;
      if (key.includes(q)) return 70;
      if (cat.startsWith(q)) return 65;
      if (cat.includes(q)) return 55;
      if (val.includes(q)) return 45;
      if (desc.includes(q)) return 30;
      return 0;
    };
    return items
      .map((item) => ({ item, s: score(item) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.item);
  }
  if (topic) {
    const byTopic = items.filter((item) => item.category.toLowerCase() === topic.toLowerCase());
    if (byTopic.length > 0) return byTopic;
  }
  return [...items];
}

export function isSettingsSidebarVisible(cols: number, topicCount: number, searching: boolean): boolean {
  if (searching || cols < NARROW_MODAL_BREAKPOINT || topicCount <= 1) return false;
  const layout = computeModalFrameLayout(cols, 40, { center: true });
  return layout.innerWidth >= 72;
}

export function buildSettingsModal(input: {
  readonly entries: readonly SettingsModalEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly topicIndex?: number | undefined;
  readonly focusRegion?: 'topics' | 'rows' | undefined;
  readonly statusNotice?: string | undefined;
  readonly liveContext?: SettingsLiveContext | undefined;
  /** How the programs that can answer stand. */
  readonly programs?: ProgramsFound | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const searching = input.query.trim().length > 0;
  const focusRegion = searching ? 'rows' : (input.focusRegion ?? 'rows');

  // Derive active topics from entries while preserving SETTINGS_TOPICS order
  const presentCats = new Set(input.entries.map((e) => e.category));
  const topics = SETTINGS_TOPICS.filter((t) => presentCats.has(t));
  for (const cat of presentCats) {
    if (!topics.includes(cat as SettingsTopic)) {
      (topics as string[]).push(cat);
    }
  }
  const safeTopicIdx = topics.length > 0 ? Math.max(0, Math.min(topics.length - 1, input.topicIndex ?? 0)) : 0;
  const activeTopic = topics[safeTopicIdx];
  const filtered = filterSettingsEntries(input.entries, input.query, searching ? undefined : activeTopic);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  const needsTallCard = !searching && (
    focused?.id === 'cycle:autonomy'
    || focused?.id === 'cycle:theme'
    || focused?.id === 'cycle:compact'
    || focused?.id === 'open:context'
  );
  const showSidebarHint = isSettingsSidebarVisible(input.cols, topics.length, searching);
  const frame = beginModal(input.cols, input.rows, {
    title: 'Settings',
    crumbs: searching ? ['Search'] : activeTopic ? [activeTopic] : undefined,
    hints: searching
      ? [['↑↓', 'move'], ['⏎', 'change'], ['←→', 'other value'], ['esc', 'clear']]
      : [['tab', showSidebarHint ? 'topics' : 'next topic'], ['↑↓', 'move'], ['⏎/space', 'change'], ['←→', 'other value'], ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'tall'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const countLabel = searching
    ? `${filtered.length} result${filtered.length === 1 ? '' : 's'}`
    : `${input.entries.length} settings`;
  searchRow(frame, frame.top, input.query, 'Search by name, key or what it does', countLabel);

  const live = input.liveContext;
  const showSidebar = !searching && !frame.canvas.compact && topics.length > 1 && (frame.r - frame.l + 1) >= 72;
  const effectiveFocusRegion = showSidebar ? focusRegion : 'rows';
  const bodyTop = frame.top + 2;
  const rowItems: KitRow[] = filtered.length === 0
    ? [{ label: 'No setting has these words.', muted: true }]
    : filtered.map((entry, idx) => {
        const isOn = entry.value === 'on' || entry.value === 'enabled';
        const isOff = entry.value === 'off' || entry.value === 'disabled';
        const rightFg = isOn
          ? tokens.success
          : isOff
            ? tokens.textFaint
            : entry.kind === 'action'
              ? tokens.brand
              : entry.kind === 'info'
                ? tokens.textMuted
                : tokens.accent;
        const rightDisplay = entry.kind === 'toggle'
          ? (isOn ? '● on' : '○ off')
          : entry.kind === 'cycle'
            ? `◀ ${entry.id === 'cycle:driver' ? programInList(input.programs ?? [], entry.value) : entry.value} ▶`
            : entry.kind === 'action'
              ? `▶ ${entry.value}`
              : entry.value;
        return {
          label: entry.label,
          desc: searching ? `[${entry.category}]` : undefined,
          right: rightDisplay,
          rightFg,
          selected: effectiveFocusRegion === 'rows' && idx === clamped,
          current: effectiveFocusRegion === 'topics' && idx === clamped,
          hitId: `setting:${entry.id}`,
        };
      });

  if (showSidebar) {
    const railW = 18;
    const railX1 = frame.l + railW - 1;
    const topicRows: KitRow[] = topics.map((t, idx) => ({
      label: t,
      selected: focusRegion === 'topics' && idx === safeTopicIdx,
      current: focusRegion === 'rows' && idx === safeTopicIdx,
      mark: idx === safeTopicIdx ? '▸' : undefined,
      markFg: tokens.brand,
      hitId: `topic:${idx}`,
    }));
    drawList(frame.canvas, { rows: topicRows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: railX1 });

    // Draw rows directly on the clean modal surface, then tuck the elevated detail/live widget card RIGHT beneath!
    const rightX0 = railX1 + 4;
    const rightW = Math.max(24, frame.r - rightX0 + 1);
    const totalRightH = Math.max(4, frame.bottom - bodyTop + 1);
    const minCardH = needsTallCard ? 7 : 5;
    const maxListRows = Math.max(1, totalRightH - minCardH - 1);
    const listBottom = Math.min(frame.bottom, bodyTop + Math.min(rowItems.length, maxListRows) - 1);
    const res = drawList(frame.canvas, { rows: rowItems, top: bodyTop, bottom: listBottom, x0: rightX0, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);

    const cardTop = listBottom + 2;
    const availCardH = frame.bottom - cardTop + 1;
    if (availCardH >= 3) {
      const cardX = rightX0 - 1;
      const cardW = Math.min(rightW + 1, frame.r - cardX + 1);
      if (focused?.id === 'cycle:theme' && live?.activeTheme && availCardH >= 6) {
        // Live mini-TUI preview card in the active theme's OWN colors (ONLY when Terminal Theme is focused!)
        const pt = getThemeTokens(live.activeTheme);
        const p = inset(frame.canvas, cardX, cardTop, cardW, Math.min(availCardH, 8), pt.backgroundPanel);
        let y = p.top;
        frame.canvas.gradFg(p.l, y, 'GoodVibes', pt.brand, pt.brandEnd, { bold: true, bg: pt.backgroundPanel });
        frame.canvas.put(p.l + 11, y, live.activeTheme.name, { fg: pt.textMuted, bg: pt.backgroundPanel });
        y += 1;
        if (y <= p.bottom) {
          const cardInner = Math.max(8, p.r - p.l);
          frame.canvas.fill(p.l + 1, y, cardInner, 1, pt.backgroundElement);
          frame.canvas.put(p.l, y, '┃', { fg: pt.secondary, bg: pt.backgroundPanel });
          frame.canvas.put(p.l + 3, y, clipText('Audit src/rate-limit.ts', cardInner - 3), { fg: pt.text, bg: pt.backgroundElement });
          y += 1;
        }
        if (y <= p.bottom) {
          frame.canvas.put(p.l, y, '✓', { fg: pt.success, bg: pt.backgroundPanel });
          frame.canvas.put(p.l + 2, y, clipText('const limit = 100;', p.r - p.l - 2), { fg: pt.primary, bg: pt.backgroundPanel });
          y += 1;
        }
        if (y <= p.bottom) {
          let sx = p.l;
          for (const [hex, name] of [
            [pt.brand, 'brand'], [pt.accent, 'accent'], [pt.success, 'ok'], [pt.warning, 'warn'], [pt.error, 'err'],
          ] as const) {
            if (sx + name.length + 4 > p.r) break;
            sx = frame.canvas.put(sx, y, '●', { fg: hex, bg: pt.backgroundPanel });
            sx = frame.canvas.put(sx + 1, y, name, { fg: pt.textFaint, bg: pt.backgroundPanel }) + 2;
          }
          y += 1;
        }
        if (input.statusNotice && y <= p.bottom) {
          const notice = noticeLine(input.statusNotice, pt);
          firstLines(notice.text, p.r - p.l + 1, p.bottom - y + 1)
            .forEach((line, at) => frame.canvas.put(p.l, y + at, line, { ...notice.style, bg: pt.backgroundPanel }));
        }
      } else {
        const p = inset(frame.canvas, cardX, cardTop, cardW, Math.min(availCardH, 9));
        let y = p.top;
        if (input.statusNotice && y <= p.bottom) {
          const notice = noticeLine(input.statusNotice, tokens);
          for (const line of firstLines(notice.text, p.r - p.l + 1, Math.ceil((p.bottom - y + 1) / 2))) {
            frame.canvas.put(p.l, y, line, { ...notice.style, bg: p.bg });
            y += 1;
          }
        }
        let showedWidget = false;
        if (focused?.id === 'cycle:autonomy' && live?.autonomyLevel && y + 2 <= p.bottom) {
          showedWidget = true;
          const idx = Math.max(0, AUTONOMY_LEVEL_SPECS.findIndex((s) => s.level === live.autonomyLevel));
          const used = drawAutonomyBar(frame.canvas, p.l, y, p.r - p.l + 1, idx, live.spinnerTick ?? 0, tokens, p.bg, true);
          y += used + 1;
          const line = live.decisionModel && decisionModelLine(live.decisionModel, tokens);
          for (const text of line ? firstLines(line.text, p.r - p.l + 1, Math.ceil((p.bottom - y + 1) / 2)) : []) {
            frame.canvas.put(p.l, y, text, { fg: line?.fg, bold: line?.bold, bg: p.bg });
            y += 1;
          }
        } else if ((focused?.id === 'cycle:compact' || focused?.id === 'open:context') && typeof live?.contextWindow === 'number' && y + 1 <= p.bottom) {
          showedWidget = true;
          const usedTok = live.contextUsedTokens ?? 0;
          const frac = live.contextWindow > 0 ? usedTok / live.contextWindow : 0;
          const mw = Math.min(24, Math.max(10, Math.floor((p.r - p.l + 1) * 0.4)));
          drawMeter(frame.canvas, p.l, y, mw, frac, { fillColor: frac >= 0.8 ? tokens.warning : tokens.brand, gradient: frac < 0.8 });
          frame.canvas.put(
            p.l + mw + 2,
            y,
            clipText(`${usedTok.toLocaleString()} / ${live.contextWindow.toLocaleString()} tokens (${Math.round(frac * 100)}%)`, Math.max(1, p.r - (p.l + mw + 2) + 1)),
            { fg: tokens.text, bold: true, bg: p.bg },
          );
          y += 2;
        } else if ((focused?.id === 'open:model' || focused?.id === 'cycle:authProvider') && live?.providers && live.providers.length > 0 && y <= p.bottom) {
          showedWidget = true;
          let px = p.l;
          px = frame.canvas.put(px, y, 'Providers:', { fg: tokens.textFaint, bg: p.bg }) + 2;
          for (const pr of live.providers.slice(0, 5)) {
            if (px + pr.id.length + 4 > p.r) break;
            px = frame.canvas.put(px, y, pr.configured ? '●' : '○', { fg: pr.configured ? tokens.success : tokens.textFaint, bg: p.bg });
            px = frame.canvas.put(px + 1, y, pr.id, { fg: pr.configured ? tokens.text : tokens.textFaint, bg: p.bg }) + 2;
          }
          y += 2;
        } else if (focused?.id === 'open:changes' && live && y <= p.bottom) {
          showedWidget = true;
          const summary = live.gitBranch
            ? `Branch ${live.gitBranch}, ${live.gitDirty ? 'with changes that are not committed' : 'everything committed'}`
            : 'This folder is not in a Git repository.';
          frame.canvas.put(p.l, y, clipText(summary, p.r - p.l + 1), { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:sessions' && typeof live?.sessionCount === 'number' && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `${live.sessionCount} chat${live.sessionCount === 1 ? '' : 's'}`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:mcp' && live?.mcpServerCount !== undefined && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `${live.mcpServerCount} MCP server${live.mcpServerCount === 1 ? '' : 's'}`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:modules' && live?.modulesTotal !== undefined && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `${live.modulesEnabled ?? 0} of ${live.modulesTotal} modules are on`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:setup' && live && y <= p.bottom) {
          const summary = [live.version ? `GoodVibes ${live.version}` : '', live.connectionLabel ?? ''].filter(Boolean).join(' · ');
          if (summary) {
            showedWidget = true;
            frame.canvas.put(p.l, y, clipText(summary, p.r - p.l + 1), { fg: tokens.brand, bg: p.bg });
            y += 2;
          }
        }
        if (focused && y <= p.bottom) {
          const focusedDesc = focused.id === 'cycle:autonomy' && live?.autonomyLevel
            ? (AUTONOMY_LEVEL_SPECS.find((s) => s.level === live.autonomyLevel)?.description ?? focused.description)
            : focused.description;
          const ownLevel = focused.id === 'cycle:autonomy' ? live?.chatAutonomyLevel
            : focused.id === 'cycle:effort' ? live?.chatReasoningEffort : undefined;
          insetLines(frame.canvas, p, p.l, y, [
            ...(!showedWidget && !input.statusNotice ? [{ text: focused.label, style: { fg: tokens.text, bold: true } }] : []),
            ...(ownLevel ? [{ text: `The open chat keeps its own level: ${ownLevel}.`, style: { fg: tokens.textMuted } }] : []),
            { text: focusedDesc, style: { fg: tokens.textMuted } },
            ...(focused.settingKey ? [{ text: `Its key: ${focused.settingKey}`, style: { fg: tokens.textFaint } }] : []),
          ]);
        }
      }
    }
  } else {
    // A low window has no room for empty rows between its parts.
    const isLow = frame.geometry.h < 18;
    let listTop = bodyTop;
    if (!searching && topics.length > 1 && bodyTop <= frame.bottom) {
      const tabTop = isLow ? bodyTop - 1 : bodyTop;
      drawTabs(frame.canvas, frame.l, tabTop, topics.map((label, idx) => ({ id: `topic:${idx}`, label, active: idx === safeTopicIdx })), frame.r);
      listTop = Math.min(frame.bottom, tabTop + (isLow ? 1 : 2));
    }
    const about: readonly InsetLine[] = [
      ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens)] : []),
      ...(focused ? [{ text: focused.description, style: { fg: tokens.textMuted } }] : []),
    ];
    const aboutW = Math.max(1, frame.r - frame.l + 1 - 2 * INSET_PAD_X);
    const needed = about.reduce((count, { text }) => count + wrapLines(text, aboutW).length, 0) + 2;
    const room = frame.bottom - listTop + 1;
    // Half of it, and what a short list leaves. In a low window all but the row that is chosen.
    const docH = about.length > 0 ? Math.max(4, Math.min(needed, Math.max(Math.floor(room / 2), room - rowItems.length - 1, isLow ? room - 1 : 0))) : 0;
    const listBottom = Math.max(listTop, frame.bottom - (docH > 0 ? docH + (isLow ? 0 : 1) : 0));
    const res = drawList(frame.canvas, { rows: rowItems, top: listTop, bottom: listBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    const cardTop = Math.min(listBottom + 1, listTop + Math.max(1, res.rendered) + 1);
    if (about.length > 0 && cardTop + 2 <= frame.bottom) {
      const p = inset(frame.canvas, frame.l, cardTop, frame.r - frame.l + 1, Math.min(docH, frame.bottom - cardTop + 1));
      insetLines(frame.canvas, p, p.l, p.top, about);
    }
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 9. Compact Centered Two-Column Autonomy Slider Modal (`/autonomy`)
// ---------------------------------------------------------------------------

export function buildAutonomyModal(input: {
  readonly currentLevel: AutonomyLevel;
  readonly selectedIndex: number;
  /** Whether it is the level of the open chat, and not the one for all. */
  readonly isOfChat?: boolean | undefined;
  readonly confirmingYolo?: boolean | undefined;
  readonly decisionModel?: DecisionModelState | undefined;
  readonly spinnerTick?: number | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const tick = input.spinnerTick ?? 0;
  const clamped = Math.max(0, Math.min(AUTONOMY_LEVEL_SPECS.length - 1, input.selectedIndex));
  const focused = AUTONOMY_LEVEL_SPECS[clamped]!;
  const stopColors = [tokens.info, tokens.primary, tokens.accent, tokens.warning, '#f5a97a', tokens.error];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Autonomy Slider',
    sub: focused.label,
    cap: focused.level === 'yolo' ? 'danger' : focused.level === 'high' || focused.level === 'max' ? 'warning' : 'brand',
    hints: input.confirmingYolo
      ? [['⏎', 'confirm YOLO!'], ['esc', 'cancel']]
      : [['←→/↑↓', 'slide'], ['⏎', 'apply'], ['esc', 'close']],
    width: Math.min(90, Math.max(46, input.cols - 4)),
    height: fitModalPresetHeight(input.rows, input.rows < 30 ? 'workspace' : 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  // Progressive full-width slider bar + aligned stop labels across top of modal
  const innerW = frame.r - frame.l + 1;
  const barRows = drawAutonomyBar(frame.canvas, frame.l + 1, frame.top, innerW - 2, clamped, tick, tokens, undefined, true);

  const bodyTop = frame.top + barRows + 1;
  const rows: KitRow[] = AUTONOMY_LEVEL_SPECS.map((spec, idx) => ({
    label: spec.label,
    right: spec.level === input.currentLevel
      ? 'in use'
      : (spec.level === 'medium' || spec.level === 'high')
        ? 'decision model'
        : undefined,
    rightFg: spec.level === input.currentLevel ? tokens.success : tokens.textFaint,
    selected: idx === clamped,
    current: spec.level === input.currentLevel,
    danger: spec.level === 'yolo' && input.confirmingYolo === true,
    hitId: `autonomy:${idx}`,
  }));

  const modelLine = input.decisionModel && decisionModelLine(input.decisionModel, tokens);
  const countsFor = levelCountsFor(input.isOfChat === true);
  const confirmation: InsetLine = {
    text: '▲ Press Enter again to confirm YOLO!, or Esc to leave it. Then you are only asked about purchases. Commands that never run stay refused.',
    style: { fg: tokens.error, bold: true },
  };
  const twoCol = !frame.canvas.compact && innerW >= 68;
  if (twoCol) {
    const listX1 = frame.l + Math.floor(innerW * 0.42);
    drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(5, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      { text: focused.label, style: { fg: stopColors[clamped] ?? tokens.brand, bold: true } },
      ...(input.confirmingYolo
        ? [confirmation]
        : []),
      { text: focused.description, style: { fg: tokens.text } },
      { text: '' },
      { text: countsFor, style: { fg: tokens.textMuted } },
      ...(modelLine ? [{ text: '' }, { text: modelLine.text, style: { fg: modelLine.fg, bold: modelLine.bold } }] : []),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const texts: readonly InsetLine[] = input.confirmingYolo ? [confirmation] : [
      { text: `${focused.description} ${countsFor}`, style: { fg: tokens.textMuted } },
      ...(modelLine ? [{ text: modelLine.text, style: { fg: modelLine.fg, bold: modelLine.bold } }] : []),
    ];
    // The bar shows every level, so in a low window the list gives way to the texts.
    const room = Math.max(2, frame.bottom - bodyTop - 1);
    let left = room;
    const lines = texts.flatMap(({ text, style }, at): InsetLine[] => {
      const shown = firstLines(text, innerW, left - (texts.length - 1 - at));
      left -= shown.length;
      return shown.map((line) => ({ text: line, style }));
    });
    // As many rows for every level, so that the list stays where it is
    const most = Math.max(...AUTONOMY_LEVEL_SPECS.map(({ description }) => wrapLines(`${description} ${countsFor}`, innerW).length))
      + (modelLine ? wrapLines(modelLine.text, innerW).length : 0);
    const textTop = Math.max(bodyTop + 1, frame.bottom - Math.max(lines.length, Math.min(most, room)) + 1);
    drawList(frame.canvas, { rows, top: bodyTop, bottom: textTop - 1, x0: frame.l, x1: frame.r });
    lines.forEach(({ text, style }, at) => { if (textTop + at <= frame.bottom) frame.canvas.put(frame.l, textTop + at, text, style); });
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 10. Two-Column Interactive Theme Picker Modal (`/theme`) with Live Preview Card
// ---------------------------------------------------------------------------

export function buildThemePickerModal(input: {
  readonly themes: readonly TuiThemePalette[];
  readonly activeThemeId: string;
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.themes.length > 0 ? Math.max(0, Math.min(input.themes.length - 1, input.selectedIndex)) : 0;
  const focused = input.themes[clamped];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Themes',
    sub: `${input.themes.length} themes`,
    hints: [['↑↓', 'preview'], ['⏎', 'apply'], ['esc', 'revert']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const rows: KitRow[] = input.themes.map((t, idx) => {
    const tt = getThemeTokens(t);
    return {
      spans: [
        { text: '●', fg: tt.brand },
        { text: ' ' },
        { text: '●', fg: tt.brandEnd },
        { text: ' ' },
        { text: '●', fg: tt.accent },
        { text: '  ' },
        { text: t.name },
      ],
      right: t.id === input.activeThemeId ? 'in use' : t.id,
      rightFg: t.id === input.activeThemeId ? tokens.success : tokens.textFaint,
      selected: idx === clamped,
      current: t.id === input.activeThemeId,
      hitId: `theme:${idx}`,
    };
  });

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72 && focused;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.52);
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);

    // Live mini-TUI preview painted in the focused theme's OWN colors!
    const pt = getThemeTokens(focused);
    const p = inset(frame.canvas, listX1 + 3, frame.top, frame.r - (listX1 + 3) + 1, Math.max(8, frame.bottom - frame.top + 1), pt.backgroundPanel);
    let y = p.top;
    frame.canvas.gradFg(p.l, y, 'GoodVibes', pt.brand, pt.brandEnd, { bold: true, bg: pt.backgroundPanel });
    frame.canvas.put(p.l + 10, y, GOODVIBES_VERSION, { fg: pt.textFaint, bg: pt.backgroundPanel });
    y += 2;
    if (y <= p.bottom) {
      const cardW = Math.max(8, p.r - p.l);
      frame.canvas.fill(p.l + 1, y, cardW, 1, pt.backgroundElement);
      frame.canvas.put(p.l, y, '┃', { fg: pt.secondary, bg: pt.backgroundPanel });
      frame.canvas.put(p.l + 3, y, clipText('Audit src/rate-limit.ts', cardW - 3), { fg: pt.text, bg: pt.backgroundElement });
      y += 2;
    }
    if (y <= p.bottom) {
      frame.canvas.put(p.l, y, '✓', { fg: pt.success, bg: pt.backgroundPanel });
      frame.canvas.put(p.l + 2, y, clipText('Reading src/rate-limit.ts', p.r - p.l - 2), { fg: pt.textMuted, bg: pt.backgroundPanel });
      y += 2;
    }
    if (y <= p.bottom) {
      frame.canvas.put(p.l, y, clipText('const limit = 100;', p.r - p.l + 1), { fg: pt.primary, bg: pt.backgroundPanel });
      y += 2;
    }
    if (y <= p.bottom) {
      let sx = p.l;
      for (const [hex, name] of [
        [pt.brand, 'brand'], [pt.accent, 'accent'], [pt.success, 'ok'], [pt.warning, 'warn'], [pt.error, 'err'],
      ] as const) {
        if (sx + name.length + 4 > p.r) break;
        sx = frame.canvas.put(sx, y, '●', { fg: hex, bg: pt.backgroundPanel });
        sx = frame.canvas.put(sx + 1, y, name, { fg: pt.textFaint, bg: pt.backgroundPanel }) + 2;
      }
      y += 2;
    }
    if (y <= p.bottom) {
      frame.canvas.put(p.l, y, clipText(`Palette: ${focused.name} (${focused.id})`, p.r - p.l + 1), { fg: pt.textFaint, bg: pt.backgroundPanel });
    }
  } else {
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}
