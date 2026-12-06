/**
 * settings-screen/presentation.ts, pure presentation builders for the terminal
 * settings screen: help lines, key hints, status notices, and header breadcrumbs.
 */
import { asSentence } from '../renderer/settings-context.js';
import { helpFact, helpHeading, helpText, type HelpLine } from '../renderer/settings-documentation.js';
import type { KitHint } from '../renderer/surface-kit.js';
import { SETTINGS_CHOICE_ACTIONS } from '../settings-choice-actions.js';
import type { McpEntry } from '../settings-model-types.js';
import type { SecureAddressRow, SettingsTopicRow } from '../settings-navigation.js';
import type { SubscriptionEntry } from '../settings-subscriptions.js';
import {
  connectionHelp, flagHelp, formatValue, mcpHelp, programName, settingHelp, subscriptionHelp,
  type ConnectionRow, type HelpState,
} from './help.js';
import { SETTINGS_KEYS } from './keys.js';
import type { ScreenEntry, ScreenFlag, ScreenProgram, ValueState } from './rows.js';
import { RESTART_KEYS, type ScreenList } from './types.js';

export interface SettingsPresentationView extends HelpState {
  readonly own: ScreenProgram;
  readonly viewed: ScreenProgram;
  readonly values: ValueState;
  readonly searching: boolean;
  readonly focusRegion: 'categories' | 'settings';
  readonly openList: ScreenList | null;
  readonly message: string | null;
  readonly streamLost: string | undefined;
  readonly topicLabel: string;
  readonly topicScope: string;
  readonly topicRows: readonly SettingsTopicRow<ScreenEntry, ScreenList>[];
  readonly subscriptionLogoutConfirmationTarget: string | null;
  readonly visibleRows: () => readonly SettingsTopicRow<ScreenEntry, ScreenList>[];
  readonly getSelected: () => ScreenEntry | null;
  readonly getSelectedListRow: () => ScreenList | null;
  readonly selectedMcp: () => McpEntry | null;
  readonly selectedSubscription: () => SubscriptionEntry | null;
  readonly selectedConnection: () => ConnectionRow | null;
  readonly selectedFeature: () => ScreenFlag | null;
  readonly selectedSecureAddress: () => SecureAddressRow | null;
  readonly entryOf: (key: string) => ScreenEntry | undefined;
  readonly sessionModeWords: () => string | undefined;
  readonly keyLabel: (name: string, fallback: string) => string;
  readonly navLabel: (name: string, fallback: string) => string;
}

function entryHelp(view: SettingsPresentationView, entry: ScreenEntry): HelpLine[] {
  if (entry.flag) return flagHelp(view, entry.flag, entry);
  const lines = settingHelp(view, entry);
  if (RESTART_KEYS.has(entry.setting.key)) {
    lines.splice(2, 0, helpText('Takes effect when the daemon starts: changing it restarts the daemon by itself, after the change is answered (a daemon no service manager runs keeps the change for its next start, and says so).'));
  }
  const session = entry.setting.key === 'permissions.mode' ? view.sessionModeWords() : undefined;
  if (!session) return lines;
  return [
    ...lines.slice(0, 2),
    helpText(`Shared default (every program): ${formatValue(entry)}. This hosted session: ${session}, set by the session that is running; changing this row changes the shared default, and the session keeps its own.`),
    ...lines.slice(2),
  ];
}

function selectionHelp(view: SettingsPresentationView): HelpLine[] {
  if (view.searching) {
    const entry = view.getSelected();
    return entry ? entryHelp(view, entry) : [];
  }
  switch (view.openList) {
    case 'mcp': return mcpHelp(view.selectedMcp(), programName(view.own));
    case 'subscriptions': return subscriptionHelp(view, view.selectedSubscription());
    case 'connections': return connectionHelp(view.selectedConnection());
    case 'flags': {
      const flag = view.selectedFeature();
      return flag ? flagHelp(view, flag, view.entryOf(flag.feature.enablement.key) ?? null) : [];
    }
    case 'secure-address-now': {
      const row = view.selectedSecureAddress();
      return row ? [helpText(row.label), ...(row.state ? [helpFact('State', row.state)] : []), ...row.detail.map((line) => helpText(line))] : [];
    }
    default: break;
  }
  const list = view.getSelectedListRow();
  if (list !== null) {
    const row = view.visibleRows().find((candidate) => candidate.kind === 'list' && candidate.list.category === list);
    return row?.kind === 'list' ? [helpText(row.list.label), helpText(asSentence(`Opens ${row.list.description}`))] : [];
  }
  const entry = view.getSelected();
  return entry ? entryHelp(view, entry) : [];
}

/**
 * The help under the rows: the outcome of the last change first while it is fresh (until the selection moves), so
 * it takes the help's first line instead of a line of its own that would push the help out on a small screen.
 */
export function buildScreenHelpLines(view: SettingsPresentationView): HelpLine[] {
  const help = selectionHelp(view);
  if (!view.message) return help;
  return help.length > 0 ? [help[0]!, helpHeading(view.message), ...help.slice(1)] : [helpHeading(view.message)];
}

/** What the keys do now, each as bound. */
export function buildScreenHints(view: SettingsPresentationView): KitHint[] {
  const enter = view.navLabel('choose', '⏎');
  const esc = view.navLabel('back', 'esc');
  const move = `${view.navLabel('move-up', '↑')}${view.navLabel('move-down', '↓')}`;
  const down = view.keyLabel(SETTINGS_KEYS.adjustDown, 'shift+←');
  const up = view.keyLabel(SETTINGS_KEYS.adjustUp, 'shift+→');
  const adjust = down.startsWith('shift+') && up.startsWith('shift+') ? `shift+${down.slice(6)}${up.slice(6)}` : `${down}/${up}`;
  const other = view.otherProgramKey;
  const otherName = programName(view.viewed === 'tui' ? 'agent' : 'tui');
  if (view.editingMode) return [[enter, 'save'], [esc, 'cancel']];
  if (!view.searching && view.focusRegion === 'categories') {
    return [[move, 'topic'], [view.navLabel('move-right', '→'), 'its settings'], ['type', 'filter'], [other, otherName]];
  }
  if (!view.searching && view.openList !== null) {
    const word = view.openList === 'mcp' ? 'trust and rules'
      : view.openList === 'subscriptions' ? 'sign out'
        : view.openList === 'flags' ? 'turn on or off'
          : view.openList === 'secure-address-now' ? (view.selectedSecureAddress()?.hint ?? '')
            : '';
    return [
      [move, 'move'],
      ...(word ? [[enter, word] as KitHint] : []),
      ...(view.openList === 'mcp' || view.openList === 'flags' ? [[adjust, 'adjust'] as KitHint] : []),
      [esc, 'back'],
    ];
  }
  const entry = view.getSelected();
  const onList = view.getSelectedListRow() !== null;
  const reset: KitHint[] = entry && !entry.cards ? [[view.keyLabel(SETTINGS_KEYS.reset, 'ctrl+r'), 'reset']] : [];
  const nudge: KitHint[] = entry && (entry.setting.type === 'number' || entry.setting.type === 'boolean' || (entry.setting.type === 'enum' && !Object.hasOwn(SETTINGS_CHOICE_ACTIONS, entry.setting.key)))
    ? [[adjust, 'adjust']]
    : [];
  return [
    [move, 'move'],
    [enter, onList ? 'open' : 'change'],
    ...nudge,
    ...reset,
    [other, otherName],
    ...(view.searching ? [[esc, 'clear filter'] as KitHint] : []),
  ];
}

/** The lines above the hints: the program shown, and what could not be read or followed. */
export function buildScreenNotices(view: SettingsPresentationView): string[] {
  const lines: string[] = [];
  if (view.viewed !== view.own) {
    lines.push(`${programName(view.viewed, true)}'s own settings; the daemon's are the same in every program. ${view.otherProgramKey} goes back to ${programName(view.own)}'s.`);
  }
  if (view.values.kind === 'failed') {
    lines.push(`The values could not be read: ${view.values.reason.replace(/[.\s]+$/, '')}. ${view.keyLabel(SETTINGS_KEYS.readAgain, 'ctrl+l')} reads them again; they are read by themselves when the daemon is back.`);
  } else if (view.streamLost) {
    lines.push(`Changes made elsewhere may not show yet (${view.streamLost}); they are read again by themselves when the daemon is back.`);
  }
  return lines;
}

/**
 * Whose the selected row is, as the heading names it: "For every program" for a setting the daemon keeps (and the
 * daemon's own lists: the secure address), else the program shown, by name.
 */
function whoseSetting(view: SettingsPresentationView): string {
  const daemon = 'For every program';
  if (view.openList === 'secure-address-now') return daemon;
  const onTopics = !view.searching && view.focusRegion === 'categories';
  const entry = onTopics || view.openList !== null ? null : view.getSelected();
  return entry && entry.owner === 'daemon' ? daemon : programName(view.viewed, true);
}

export function buildScreenBreadcrumbs(view: SettingsPresentationView): string[] {
  const whose = whoseSetting(view);
  if (view.searching) return [whose];
  const list = view.openList !== null ? view.topicRows.find((row) => row.kind === 'list' && row.list.category === view.openList) : undefined;
  if (list?.kind === 'list') return [whose, view.topicLabel, list.list.label];
  const heading = view.topicScope ? `${view.topicLabel} · ${view.topicScope}` : view.topicLabel;
  return [whose, heading];
}
