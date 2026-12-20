import { AUTONOMY_LEVEL_SPECS, type AutonomyLevel } from '@goodvibes/contracts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawList,
  drawMeter,
  drawTabs,
  finishModal,
  gradientAt,
  inset,
  insetLines,
  NARROW_MODAL_BREAKPOINT,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  type InsetLine,
  type KitRow,
} from '../surface-kit.ts';
import { getThemeTokens, type TuiThemePalette, type TuiThemeTokens } from '../themes.ts';
import { getDisplayWidth } from '../width.ts';
import { fitModalHeight, sanitizeModalInput } from './layout.ts';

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

export function buildOnboardingWizardModal(input: {
  readonly topic: OnboardingTopic;
  readonly fields: readonly OnboardingField[];
  readonly selectedIndex: number;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const topicIdx = Math.max(0, ONBOARDING_TOPICS.indexOf(input.topic));
  const clamped = input.fields.length > 0 ? Math.max(0, Math.min(input.fields.length - 1, input.selectedIndex)) : 0;
  const focused = input.fields[clamped];

  // Lock height across all 11 onboarding topics so Left/Right topic navigation never jumps the modal
  const frame = beginModal(input.cols, input.rows, {
    title: 'GoodVibes Onboarding & Setup',
    crumbs: [input.topic],
    sub: `${topicIdx + 1}/${ONBOARDING_TOPICS.length}`,
    hints: [['↑↓', 'field'], ['←→', 'topic'], ['⏎', 'edit'], ['ctrl+s', 'save'], ['esc', 'close']],
    height: fitModalHeight(input.rows, Math.max(ONBOARDING_TOPICS.length + 3, 14)),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const fieldRows: KitRow[] = input.fields.map((f, idx) => {
    let displayVal: string;
    if (f.kind === 'checklist' || f.kind === 'acknowledgement') displayVal = f.value ? '● on' : '○ off';
    else if (f.kind === 'radio') displayVal = f.value ? '◉' : '○';
    else if (f.kind === 'action') displayVal = '▶';
    else if (f.kind === 'masked') displayVal = f.value ? '••••••••' : '(unset)';
    else displayVal = sanitizeModalInput(String(f.value || '(unset)'));
    return {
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
      label: t,
      current: idx === topicIdx,
      mark: idx === topicIdx ? '▸' : undefined,
      markFg: tokens.brand,
      hitId: `setup-topic:${idx}`,
    }));
    drawList(frame.canvas, { rows: topicRows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: railX1 });

    const rightX0 = railX1 + 4;
    const rightW = Math.max(20, frame.r - rightX0 + 1);
    const maxListBottom = Math.max(frame.top, frame.bottom - (focused ? (focused.validationError ? 6 : 5) : 0));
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
          { text: focused.description, style: { fg: tokens.textMuted } },
        ]);
      }
    }
  } else {
    const footerReserve = focused ? (focused.validationError ? 5 : 4) : 0;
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
  readonly choices?: readonly string[] | undefined;
}

export interface SettingsLiveContext {
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly fallbackActive?: boolean | undefined;
  readonly decisionModelAvailable?: boolean | undefined;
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

  // Compute fixed max height across ALL topics & entries so navigating topics, rows, or search NEVER jumps the modal!
  const countByTopic = new Map<string, number>();
  for (const e of input.entries) {
    countByTopic.set(e.category, (countByTopic.get(e.category) ?? 0) + 1);
  }
  const maxTopicRows = Math.max(1, ...countByTopic.values());
  const hasTallWidget = input.entries.some((e) =>
    e.id === 'cycle:autonomy' || e.id === 'cycle:theme' || e.id === 'cycle:compact' || e.id === 'open:context',
  );
  const stableBody = Math.max(
    topics.length + 4,
    Math.min(19, maxTopicRows + (hasTallWidget ? 9 : 6) + 3),
  );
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
      ? [['↑↓', 'move'], ['⏎', 'change'], ['←→', 'cycle'], ['esc', 'clear']]
      : [['tab', showSidebarHint ? 'pane' : 'topic'], ['↑↓', 'move'], ['⏎/space', 'change'], ['←→', 'cycle'], ['esc', 'close']],
    height: fitModalHeight(input.rows, stableBody),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const countLabel = searching
    ? `${filtered.length} result${filtered.length === 1 ? '' : 's'}`
    : `${input.entries.length} settings`;
  searchRow(frame, frame.top, input.query, 'Search settings by name, key or what they do', countLabel);

  const live = input.liveContext;
  const showSidebar = !searching && !frame.canvas.compact && topics.length > 1 && (frame.r - frame.l + 1) >= 72;
  const effectiveFocusRegion = showSidebar ? focusRegion : 'rows';
  const bodyTop = frame.top + 2;
  const rowItems: KitRow[] = filtered.length === 0
    ? [{ label: 'No settings match this query.', muted: true }]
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
            ? `◀ ${entry.value} ▶`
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
          frame.canvas.put(p.l, y, clipText(`✓ ${sanitizeModalInput(input.statusNotice)}`, p.r - p.l + 1), { fg: pt.success, bold: true, bg: pt.backgroundPanel });
        }
      } else {
        const p = inset(frame.canvas, cardX, cardTop, cardW, Math.min(availCardH, 9));
        let y = p.top;
        if (input.statusNotice && y <= p.bottom) {
          frame.canvas.put(p.l, y, clipText(`✓ ${sanitizeModalInput(input.statusNotice)}`, p.r - p.l + 1), { fg: tokens.success, bold: true, bg: p.bg });
          y += 1;
        }
        let showedWidget = false;
        if (focused?.id === 'cycle:autonomy' && live?.autonomyLevel && y + 2 <= p.bottom) {
          showedWidget = true;
          const idx = Math.max(0, AUTONOMY_LEVEL_SPECS.findIndex((s) => s.level === live.autonomyLevel));
          const used = drawAutonomyBar(frame.canvas, p.l, y, p.r - p.l + 1, idx, live.spinnerTick ?? 0, tokens, p.bg, true);
          y += used + 1;
          if (y <= p.bottom && (live.fallbackActive || typeof live.decisionModelAvailable === 'boolean')) {
            const posture = live.fallbackActive
              ? '⚠ Decision model unavailable — falling back to low (HITL)'
              : live.decisionModelAvailable === true
                ? '● System One decision model ready for medium & high'
                : '○ System One not configured yet (medium/high fall back to low)';
            frame.canvas.put(p.l, y, clipText(posture, p.r - p.l + 1), {
              fg: live.fallbackActive ? tokens.warning : live.decisionModelAvailable === true ? tokens.success : tokens.textFaint,
              bg: p.bg,
            });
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
            clipText(`${usedTok.toLocaleString()} / ${live.contextWindow.toLocaleString()} tok (${Math.round(frac * 100)}%)`, Math.max(1, p.r - (p.l + mw + 2) + 1)),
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
            ? `branch ${live.gitBranch}${live.gitDirty ? ' (modified)' : ' (clean)'}`
            : 'no git repository detected';
          frame.canvas.put(p.l, y, clipText(summary, p.r - p.l + 1), { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:sessions' && typeof live?.sessionCount === 'number' && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `${live.sessionCount} active session${live.sessionCount === 1 ? '' : 's'} in daemon`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:mcp' && live && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `Configured MCP servers: ${live.mcpServerCount ?? 0}`, { fg: tokens.brand, bg: p.bg });
          y += 2;
        } else if (focused?.id === 'open:modules' && live && y <= p.bottom) {
          showedWidget = true;
          frame.canvas.put(p.l, y, `Opt-in modules: ${live.modulesEnabled ?? 0}/${live.modulesTotal ?? 0} enabled`, { fg: tokens.brand, bg: p.bg });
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
          insetLines(frame.canvas, p, p.l, y, [
            ...(!showedWidget && !input.statusNotice ? [{ text: focused.label, style: { fg: tokens.text, bold: true } }] : []),
            { text: focusedDesc, style: { fg: tokens.textMuted } },
            ...(focused.settingKey ? [{ text: `Key: ${focused.settingKey} · Current: ${focused.value}`, style: { fg: tokens.textFaint } }] : []),
          ]);
        }
      }
    }
  } else {
    let listTop = bodyTop;
    if (!searching && topics.length > 1 && bodyTop <= frame.bottom) {
      const availW = Math.max(10, frame.r - frame.l + 1);
      // Compute a sliding tab window that ALWAYS includes `safeTopicIdx` within the compact width
      let startIdx = 0;
      const tabWidth = (label: string): number => getDisplayWidth(` ${label} `) + 1;
      let spanToActive = 0;
      for (let i = safeTopicIdx; i >= 0; i -= 1) {
        const w = tabWidth(topics[i]!);
        if (i < safeTopicIdx && spanToActive + w > availW) {
          startIdx = i + 1;
          break;
        }
        spanToActive += w;
        startIdx = i;
      }
      const visibleTabs = topics.slice(startIdx).map((t, offset) => {
        const idx = startIdx + offset;
        return {
          id: `topic:${idx}`,
          label: t,
          active: idx === safeTopicIdx,
        };
      });
      drawTabs(frame.canvas, frame.l, bodyTop, visibleTabs, frame.r);
      listTop = Math.min(frame.bottom, bodyTop + 2);
    }
    const docH = focused || input.statusNotice ? 4 : 0;
    const listBottom = Math.max(listTop, frame.bottom - (docH > 0 ? docH + 1 : 0));
    const res = drawList(frame.canvas, { rows: rowItems, top: listTop, bottom: listBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
    const cardTop = Math.min(listBottom + 1, listTop + Math.max(1, res.rendered) + 1);
    if ((focused || input.statusNotice) && cardTop + 2 <= frame.bottom) {
      const p = inset(frame.canvas, frame.l, cardTop, frame.r - frame.l + 1, Math.min(4, frame.bottom - cardTop + 1));
      insetLines(frame.canvas, p, p.l, p.top, [
        ...(input.statusNotice ? [{ text: `✓ ${sanitizeModalInput(input.statusNotice)}`, style: { fg: tokens.success, bold: true } }] : []),
        ...(focused ? [{ text: focused.description, style: { fg: tokens.textMuted } }] : []),
      ]);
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
  readonly confirmingYolo?: boolean | undefined;
  readonly decisionModelAvailable?: boolean | undefined;
  readonly fallbackActive?: boolean | undefined;
  readonly fallbackReason?: string | undefined;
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
    height: fitModalHeight(input.rows, 15),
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
      ? 'active'
      : (spec.level === 'medium' || spec.level === 'high')
        ? 'System One'
        : undefined,
    rightFg: spec.level === input.currentLevel ? tokens.success : tokens.textFaint,
    selected: idx === clamped,
    current: spec.level === input.currentLevel,
    danger: spec.level === 'yolo' && input.confirmingYolo === true,
    hitId: `autonomy:${idx}`,
  }));

  const twoCol = !frame.canvas.compact && innerW >= 68;
  if (twoCol) {
    const listX1 = frame.l + Math.floor(innerW * 0.42);
    drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(5, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      { text: focused.label, style: { fg: stopColors[clamped] ?? tokens.brand, bold: true } },
      ...(input.confirmingYolo
        ? [{ text: '▲ Confirm YOLO! Press Enter again to auto-approve all actions (hard floor still enforced), or Esc to cancel.', style: { fg: tokens.error, bold: true } }]
        : []),
      { text: focused.description, style: { fg: tokens.text } },
      ...(input.fallbackActive
        ? [{ text: '' }, { text: `⚠ Decision model unavailable — falling back to low (HITL). ${input.fallbackReason ?? ''}`, style: { fg: tokens.warning, bold: true } }]
        : input.decisionModelAvailable === true
          ? [{ text: '' }, { text: '● System One decision model ready for Medium and High autonomy.', style: { fg: tokens.success } }]
          : input.decisionModelAvailable === false
            ? [{ text: '' }, { text: '○ No System One model configured yet. Medium and High fall back to Low (HITL) until configured.', style: { fg: tokens.textMuted } }]
            : []),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const listBottom = Math.max(bodyTop, frame.bottom - 2);
    drawList(frame.canvas, { rows, top: bodyTop, bottom: listBottom, x0: frame.l, x1: frame.r });
    const postureLine: { readonly text: string; readonly fg: string; readonly bold: boolean } | null = input.fallbackActive
      ? {
          text: `⚠ Decision model unavailable — falling back to low (HITL).${input.fallbackReason ? ` ${input.fallbackReason}` : ''}`,
          fg: tokens.warning,
          bold: true,
        }
      : input.decisionModelAvailable === false
        ? {
            text: '○ No System One model configured yet (medium/high fall back to low HITL).',
            fg: tokens.textMuted,
            bold: false,
          }
        : input.decisionModelAvailable === true
          ? {
              text: '● System One decision model ready for Medium and High autonomy.',
              fg: tokens.success,
              bold: false,
            }
          : null;
    if (frame.bottom - 1 > listBottom && postureLine) {
      if (input.confirmingYolo) {
        frame.canvas.put(frame.l, frame.bottom - 1, clipText(postureLine.text, innerW), {
          fg: postureLine.fg,
          bold: postureLine.bold,
        });
        frame.canvas.put(frame.l, frame.bottom, clipText('▲ Confirm YOLO! Press Enter again or Esc to cancel.', innerW), {
          fg: tokens.error,
          bold: true,
        });
      } else {
        frame.canvas.put(frame.l, frame.bottom - 1, clipText(focused.description, innerW), {
          fg: tokens.textMuted,
        });
        frame.canvas.put(frame.l, frame.bottom, clipText(postureLine.text, innerW), {
          fg: postureLine.fg,
          bold: postureLine.bold,
        });
      }
    } else {
      const statusMsg = input.confirmingYolo
        ? '▲ Confirm YOLO! Press Enter again or Esc to cancel.'
        : input.fallbackActive && postureLine
          ? postureLine.text
          : focused.description;
      frame.canvas.put(frame.l, frame.bottom, clipText(statusMsg, innerW), {
        fg: input.confirmingYolo ? tokens.error : input.fallbackActive ? tokens.warning : tokens.textMuted,
        bold: Boolean(input.confirmingYolo || input.fallbackActive),
      });
    }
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
    title: 'Theme Picker',
    sub: `${input.themes.length} themes · live preview`,
    hints: [['↑↓', 'preview'], ['⏎', 'apply'], ['esc', 'revert']],
    height: fitModalHeight(input.rows, Math.max(12, Math.min(18, input.themes.length + 1))),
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
      right: t.id === input.activeThemeId ? 'active' : t.id,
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
    frame.canvas.put(p.l + 10, y, '4.0.0', { fg: pt.textFaint, bg: pt.backgroundPanel });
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
