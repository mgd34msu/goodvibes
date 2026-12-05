/**
 * settings-screen/layout.ts, surface-kit layout wiring for the terminal settings
 * screen: 12-topic rail, category title + muted scope banner, clean setting rows,
 * special rows/lists, and help pane documentation windowing.
 */
import { SETTING_TOPICS } from '@goodvibes/engine/platform/platform/config/setting-topics';
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import { keyTokenFromText, type KeyToken } from '../keybindings.js';
import { createSettingsDocumentation, fitValue, type HelpLine } from '../renderer/settings-documentation.js';
import { createSettingsLayout, settingsTopicRailRows, type SettingsLayoutModal } from '../renderer/settings-layout.js';
import { createSettingsRows } from '../renderer/settings-rows.js';
import { flagStateColor } from '../renderer/settings-value-helpers.js';
import type { KitHint, SurfaceLayer } from '../renderer/surface-kit.js';
import type { KitRow } from '../renderer/surface-kit-list.js';
import { activeTokens } from '../renderer/theme.js';
import type { McpEntry } from '../settings-model-types.js';
import type { SecureAddressRow, SettingsTopicRow, SettingsTopicView } from '../settings-navigation.js';
import type { SubscriptionEntry } from '../settings-subscriptions.js';
import { connectionLabel, currentSettingValue, getSettingLabel, valueColor, type ConnectionRow, type HelpState } from './help.js';
import type { ScreenEntry, ScreenFlag } from './rows.js';
import type { ScreenList } from './types.js';

const SCOPE_BY_TOPIC_ID = new Map<string, string>(SETTING_TOPICS.map((topic) => [topic.id, topic.scope]));

/** The muted concrete scope line for a topic id (`approvals, bwrap, egress, secrets`). */
export function topicScopeOf(topicId: string | undefined): string {
  return topicId ? (SCOPE_BY_TOPIC_ID.get(topicId) ?? '') : '';
}

/** A key as the hint row draws it: the arrow keys as arrows ("shift+←"). */
export function arrows(label: string): string {
  return label.split('/').map((one) => one.replace(/(^|\+)(up|down|left|right)$/, (_match, before: string, name: string) =>
    `${before}${name === 'up' ? '↑' : name === 'down' ? '↓' : name === 'left' ? '←' : '→'}`)).join('/');
}

/** A key or one typed character as a key token. */
export function keyOf(token: InputToken): KeyToken | undefined {
  // Space is one key whether it arrives as typed text or as a named key; the table names it `space`.
  if (token.type === 'text') return token.value === '\t' ? { logicalName: 'tab' } : token.value === ' ' ? { logicalName: 'space' } : keyTokenFromText(token.value);
  if (token.type !== 'key') return undefined;
  return { logicalName: token.logicalName, ctrl: token.ctrl, shift: token.shift, meta: token.meta };
}

/** The read/write slice of SettingsScreen the layout renderer consumes (breaks any screen <-> layout cycle). */
export interface SettingsScreenLayoutView extends SettingsLayoutModal, HelpState {
  readonly topics: readonly SettingsTopicView<ScreenEntry, ScreenList>[];
  readonly openList: ScreenList | null;
  selectedIndex: number;
  focusRegion: 'categories' | 'settings';
  searchQuery: string;
  searchResults: ScreenEntry[];
  contextScroll: number;
  readonly mcpEntries: readonly McpEntry[];
  readonly subscriptionEntries: readonly SubscriptionEntry[];
  readonly connectionEntries: readonly ConnectionRow[];
  readonly secureAddressRows: readonly SecureAddressRow[];
  readonly featureEntries: readonly ScreenFlag[];
  readonly topicLabel: string;
  readonly topicScope: string;
  visibleRows(): readonly SettingsTopicRow<ScreenEntry, ScreenList>[];
  listCount(list: ScreenList): string | undefined;
  openListSection(): string | undefined;
  sessionModeWords(): string | undefined;
  helpLines(): HelpLine[];
  hints(): KitHint[];
  notices(): string[];
  breadcrumbs(): string[];
  selectTopic(index: number): void;
}

let built: ReturnType<typeof buildLayout> | undefined;

function layout(): ReturnType<typeof buildLayout> {
  built ??= buildLayout();
  return built;
}

function buildLayout() {
  const { docLines, windowDoc } = createSettingsDocumentation<SettingsScreenLayoutView>((screen) => screen.helpLines(), { clampStoredOffset: false, countIndicatorRow: false });
  const { listRows } = createSettingsRows<SettingsScreenLayoutView, ScreenEntry, ScreenList>({
    label: getSettingLabel,
    color: valueColor,
    currentValue: (screen, entry, selected) => currentSettingValue(screen, entry, selected),
    unavailable: (entry) => !!entry.metadataUnavailable,
    visibleRows: (screen) => screen.visibleRows(),
    listCount: (screen, list) => screen.listCount(list),
    focused: (screen) => screen.searchFocused || screen.focusRegion === 'settings',
    routeLabel: (route) => route,
    listSection: (screen) => screen.openListSection(),
    topicBanner: (screen) => (screen.topicScope ? { title: screen.topicLabel, scope: screen.topicScope } : undefined),
    specialRow(screen, entry, selected, focused, width) {
      // Approval mode with a hosted session's own mode: both labelled, given most of the line (the label is
      // shortened before the two values are).
      const session = entry.setting.key === 'permissions.mode' && !(selected && screen.editingMode) ? screen.sessionModeWords() : undefined;
      if (session) {
        const label = getSettingLabel(entry);
        const shared = currentSettingValue(screen, entry, selected);
        // The longest wording that leaves the label whole on the one line, else the shortest, clipped.
        const room = width - label.length - 4;
        const forms = [`shared: ${shared} · this session: ${session}`, `shared: ${shared} · session: ${session}`, `${shared} · session: ${session}`];
        const right = forms.find((form) => form.length <= room) ?? forms[forms.length - 1]!.slice(0, Math.max(8, room - 1)) + '…';
        return {
          label,
          right,
          rightFg: valueColor(entry),
          selected: selected && focused,
          current: selected && !focused,
        };
      }
      if (!entry.flag) return undefined;
      const t = activeTokens();
      const raw = currentSettingValue(screen, entry, selected);
      // A startup-gated feature changed this session says it waits for a restart.
      const value = entry.flag.pendingRestart ? `${raw} after a restart` : raw;
      return {
        label: entry.flag.feature.name,
        right: fitValue(value, width, selected && screen.editingMode, entry.flag.feature.name),
        rightFg: valueColor(entry),
        selected: selected && focused,
        current: selected && !focused,
        labelFg: entry.setting.key.startsWith('danger.') ? t.error : undefined,
      };
    },
    specialList(screen, _width, focused, clamp) {
      const rows = (items: readonly { readonly label: string; readonly right?: string | undefined; readonly rightFg?: string | undefined }[], empty: string): { rows: KitRow[]; selected: number } => {
        // The open list's section titled above it, as a topic's sections are.
        const section = screen.openListSection();
        // Section titles as written (their own capitals), not lower-cased by the list kit.
        const header: KitRow[] = section ? [{ header: section, headerAsWritten: true, selectable: false }] : [];
        if (items.length === 0) return { rows: [...header, { label: empty, muted: true }], selected: -1 };
        const at = clamp(items.length);
        return { rows: [...header, ...items.map((item, index) => ({ label: item.label, right: item.right, rightFg: item.rightFg, selected: focused && index === at, current: !focused && index === at }))], selected: at + header.length };
      };
      if (screen.openList === 'connections') {
        return rows(screen.connectionEntries.map((row) => ({ label: connectionLabel(row.surface), right: row.state === 'unreadable' ? 'could not be read' : row.state })), 'No connection is known to this build.');
      }
      if (screen.openList === 'secure-address-now') return rows(screen.secureAddressRows.map((row) => ({ label: row.label, right: row.state })), 'Nothing to show.');
      if (screen.openList === 'flags') {
        return rows(screen.featureEntries.map((flag) => ({ label: flag.feature.name, right: `${flag.state === 'enabled' ? 'On' : 'Off'}${flag.pendingRestart ? ' after a restart' : ''}`, rightFg: flagStateColor(flag.state) })), 'No features registered.');
      }
      return undefined;
    },
  });
  return createSettingsLayout<SettingsScreenLayoutView>({
    listRows,
    topicRows: (screen) => settingsTopicRailRows({
      topics: screen.topics,
      topicIndex: screen.topicIndex,
      searching: screen.searchFocused,
      focused: !screen.searchFocused && screen.focusRegion === 'categories',
      onSelect: (index) => {
        if (screen.editingMode) return;
        screen.searchQuery = '';
        screen.searchResults = [];
        screen.selectTopic(index);
        screen.focusRegion = 'settings';
      },
    }),
    hints: (screen) => screen.hints(),
    docLines,
    windowDoc,
    notices: (screen) => screen.notices(),
    selectRow: (screen, index) => {
      screen.selectedIndex = index;
      screen.focusRegion = 'settings';
      screen.contextScroll = 0;
    },
    breadcrumbs: (screen) => screen.breadcrumbs(),
  });
}

export function renderSettingsScreenLayout(screen: SettingsScreenLayoutView, screenWidth: number, screenHeight: number): SurfaceLayer {
  return layout().renderSettingsModal(screen, screenWidth, screenHeight);
}
