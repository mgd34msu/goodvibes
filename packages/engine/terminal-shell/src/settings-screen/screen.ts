/**
 * settings-screen/screen.ts, the one settings screen of both terminal programs.
 *
 * Opened by `/settings`, from the System place and from the menu; drawn with
 * the surface kit on the program's modal stack. The twelve domain topics the
 * web UI shows, each listing its sections' settings one line each; typing
 * filters every setting by name, key or what it does. Under the rows, the
 * selected one explained in the space the rows leave, with its dotted config
 * key and owning store quietly at the top of the help pane.
 *
 * Writes live in writers.ts, selection pickers in pickers.ts, mail/calendar
 * probes in connections.ts, and surface-kit layout in layout.ts.
 */
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import type { DaemonFrameStreamState } from '@goodvibes/engine/platform/platform/runtime/client';
import type { ConfigSetting } from '@goodvibes/engine/platform/platform/config';
import { gatePresetLabel, isGatePresetName } from '@goodvibes/engine/platform/platform/gate/presets';
import { runDaemonCapability } from '../command-actions/capability-actions.js';
import type { KeyToken } from '../keybindings.js';
import { keycapOf, reasonOf } from '../places/place-host.js';
import type { HelpLine } from '../renderer/settings-documentation.js';
import type { KitHint, SurfaceLayer } from '../renderer/surface-kit.js';
import { buildMcpEntries } from '../settings-mcp-entries.js';
import type { McpEntry } from '../settings-model-types.js';
import {
  buildSettingsTopics, findSettingsTopicTarget, keepSecureAddressOutcome, readSecureAddressRows, SECURE_ADDRESS_CHECKING_ROWS, settingsTopicEntries,
  type SecureAddressRow, type SettingsTargetOutcome, type SettingsTopicRow, type SettingsTopicView,
} from '../settings-navigation.js';
import { searchSettingsInOrder } from '../settings-search.js';
import { buildSubscriptionEntries, type SubscriptionEntry } from '../settings-subscriptions.js';
import type { SurfaceModal, SurfaceModalCloseReason, SurfaceModalHost } from '../surface-modal-host.js';
import {
  activateListRow, activateSettingsEntry, adjustSettingsSelection, commitSettingsEdit, settingRefusal, type SettingsActionHost,
} from './actions.js';
import { CHECKING_CONNECTIONS, CONNECTION_METHODS, connectionRow } from './connections.js';
import { getSettingLabel, type ConnectionRow, type HelpState } from './help.js';
import { SETTINGS_KEY_CONTEXT_ID, SETTINGS_KEYS } from './keys.js';
import { arrows, keyOf, renderSettingsScreenLayout, topicScopeOf, type SettingsScreenLayoutView } from './layout.js';
import { openResetPicker, type SettingsPickerHost } from './pickers.js';
import {
  buildScreenBreadcrumbs, buildScreenHelpLines, buildScreenHints, buildScreenNotices, type SettingsPresentationView,
} from './presentation.js';
import {
  buildScreenGroups, featureListOf, listedValuesOf,
  type FlagStates, type ScreenEntry, type ScreenFlag, type ScreenProgram, type ValueState,
} from './rows.js';
import {
  NETWORK_HOST_MODES, TOPIC_LISTS,
  type ScreenList, type SettingsScreenOptions as BaseSettingsScreenOptions, type SettingsScreenProgram, type WriteTarget,
} from './types.js';
import {
  resetManySettings, runMcpToolRule, setMcpTrust, writeManySettings, writeSetting,
  type SettingsWriterHost,
} from './writers.js';

export type { ScreenList, SettingsScreenProgram };
export type SettingsScreenOptions = BaseSettingsScreenOptions<SettingsScreen>;

export class SettingsScreen implements SurfaceModal, HelpState, SettingsScreenLayoutView {
  readonly name = 'settings';

  // -- what is shown ---------------------------------------------------------
  /** This program; and whose own settings are shown (the daemon's are the same in both). */
  readonly own: ScreenProgram;
  viewed: ScreenProgram;
  values: ValueState = { kind: 'reading' };
  groups = new Map<string, ScreenEntry[]>();
  topics: SettingsTopicView<ScreenEntry, ScreenList>[] = [];
  private searchEntries: ScreenEntry[] = [];
  mcpEntries: McpEntry[] = [];
  subscriptionEntries: SubscriptionEntry[] = [];
  connectionEntries: readonly ConnectionRow[] = CHECKING_CONNECTIONS;
  secureAddressRows: readonly SecureAddressRow[] = SECURE_ADDRESS_CHECKING_ROWS;
  featureEntries: ScreenFlag[] = [];

  // -- where the person is ---------------------------------------------------
  topicIndex = 0;
  openList: ScreenList | null = null;
  private openListRow = 0;
  selectedIndex = 0;
  focusRegion: 'categories' | 'settings' = 'categories';
  editingMode = false;
  editBuffer = '';
  /** The row being edited (kept while the values are read again under it). */
  private editKey: string | null = null;
  searchQuery = '';
  searchResults: ScreenEntry[] = [];
  contextScroll = 0;
  /** The sign-out the selected sign-in row waits for (never armed: a sign-out applies on Enter). */
  readonly subscriptionLogoutConfirmationTarget: string | null = null;
  readonly mcpAllowAllConfirmationTarget: string | null = null;

  // -- what happened -----------------------------------------------------------
  /** The line under the rows: what the last change became and how to put it back, or why it did not happen. */
  message: string | null = null;
  /** Why the daemon's change events are not followed now, so a change made elsewhere may not show yet. */
  private streamLost: string | undefined;
  private readSeq = 0;
  private closed = false;
  private readonly stops: Array<() => void> = [];
  private followStop: (() => void) | null = null;

  constructor(private readonly options: SettingsScreenOptions) {
    this.own = options.program.program;
    this.viewed = this.own;
    this.rebuild();
    this.follow();
    // The program's own daemon connection back (spine adoption, the Agent's attach): read and follow again, no key pressed.
    this.stops.push(options.host.onDaemonBack(() => {
      this.follow();
      this.readValues();
      if (this.openList === 'secure-address-now') this.readSecureAddress();
    }));
    this.readValues();
  }

  // -- reading -----------------------------------------------------------------

  /** One event stream: the daemon's settings (the `config` domain) and the program settings, sign-ins and tool servers it changes. */
  private follow(): void {
    this.followStop?.();
    this.followStop = this.options.host.follow(
      // `machine-group`: the group or its certificate changed (here or on another machine): Secure address reads again.
      { domains: ['workspace', 'config'], events: ['config'], lists: ['settings', 'models', 'tools', 'machine-group'] },
      (change) => {
        this.readValues();
        this.readLocalLists();
        // Only the group's own change re-reads Secure address: a setting written by its own row's act (serving other
        // machines) would otherwise wipe that act's outcome line as soon as it is said.
        if (this.openList === 'secure-address-now' && change?.list === 'machine-group') this.readSecureAddress();
      },
      (state: DaemonFrameStreamState) => {
        // The daemon back after its stream was lost (it restarted): what Secure address shows is read again.
        if (state.kind === 'open' && this.streamLost !== undefined && this.openList === 'secure-address-now') this.readSecureAddress();
        if (state.kind === 'open') this.streamLost = undefined;
        else this.streamLost = reasonOf(state.reason);
        this.redraw();
      },
    );
  }

  /** Read the values of the program shown (one `settings.list`), then the rows again. */
  readValues(): void {
    const seq = ++this.readSeq;
    const program = this.viewed;
    void runDaemonCapability('settings.list', { program }, this.options.context as never, this.options.binding).then(
      (answer) => {
        if (this.closed || seq !== this.readSeq || program !== this.viewed) return;
        const listed = listedValuesOf(answer.data);
        this.values = typeof listed === 'string' ? { kind: 'failed', reason: listed } : { kind: 'read', values: listed, at: Date.now() };
        this.rebuild();
        this.redraw();
      },
      (error: unknown) => {
        if (this.closed || seq !== this.readSeq || program !== this.viewed) return;
        this.values = { kind: 'failed', reason: reasonOf(error) };
        this.rebuild();
        this.redraw();
      },
    );
  }

  /** The lists this program keeps (its tool servers, the sign-ins it reads), read now. */
  private readLocalLists(): void {
    this.mcpEntries = buildMcpEntries(this.options.program.mcpRegistry ?? null);
    const subscriptions = this.options.program.subscriptions;
    this.subscriptionEntries = subscriptions ? buildSubscriptionEntries(subscriptions.manager, subscriptions.services) : [];
    if (this.openList === 'connections') this.readConnections();
  }

  private readConnections(): void {
    this.connectionEntries = CHECKING_CONNECTIONS;
    void Promise.all((['mail', 'calendar'] as const).map((surface) => this.options.host.invoke(CONNECTION_METHODS[surface], { limit: 1 }).then(
      () => connectionRow(surface, null),
      (error: unknown) => connectionRow(surface, error),
    ))).then((rows) => {
      if (this.closed) return;
      this.connectionEntries = rows;
      this.redraw();
    });
  }

  private readSecureAddress(): void {
    // The outcome of the last act pressed here stays said when the rows are read again (a rebind, the daemon back).
    const before = this.secureAddressRows;
    this.secureAddressRows = SECURE_ADDRESS_CHECKING_ROWS;
    void readSecureAddressRows((method, input) => this.options.host.invoke(method, input)).then((rows) => {
      if (this.closed) return;
      // The act's own answer may have landed while this read ran: its outcome is kept too.
      this.secureAddressRows = keepSecureAddressOutcome([...this.secureAddressRows, ...before], rows);
      this.redraw();
    });
  }

  /** The program's live gate states, when its own settings are shown. */
  private liveFlags(): FlagStates | null {
    if (this.viewed !== this.own) return null;
    const all = this.options.program.featureFlags?.getAll();
    if (!all) return null;
    const states = new Map<string, { readonly state: 'enabled' | 'disabled'; readonly pendingRestart: boolean }>();
    for (const [id, snapshot] of all) states.set(id, { state: snapshot.state === 'enabled' ? 'enabled' : 'disabled', pendingRestart: snapshot.pendingRestart });
    return states;
  }

  /** The rows again from what is known now, the selection kept on the same setting. */
  private rebuild(): void {
    const selectedKey = this.selectedKey();
    const flags = this.liveFlags();
    const registered = this.viewed === this.own && flags ? new Set(flags.keys()) : null;
    this.groups = buildScreenGroups({
      program: this.viewed,
      values: this.values,
      flags,
      registeredFeatures: registered,
      sourceRoot: this.options.program.configManager.getWorkingDirectory() ?? process.cwd(),
      daemonTierPath: this.options.program.configManager.getDaemonTierPath() ?? null,
    });
    this.topics = buildSettingsTopics(this.groups, TOPIC_LISTS);
    this.searchEntries = settingsTopicEntries(this.topics);
    this.featureEntries = featureListOf({ values: this.values, flags });
    if (this.searchQuery) this.searchResults = searchSettingsInOrder(this.searchQuery, this.searchEntries, getSettingLabel);
    if (selectedKey && this.openList === null) {
      const rows = this.searching ? this.searchResults.map((entry) => ({ kind: 'setting' as const, entry })) : this.visibleRows();
      const at = rows.findIndex((row) => row.kind === 'setting' && row.entry.setting.key === selectedKey);
      if (at >= 0) this.selectedIndex = at;
    }
  }

  private selectedKey(): string | null {
    return this.editKey ?? this.getSelected()?.setting.key ?? null;
  }

  // -- what is selected ------------------------------------------------------------

  get searching(): boolean { return this.searchQuery.length > 0; }
  /** The layout's word for a search being shown. */
  get searchFocused(): boolean { return this.searching; }
  get currentCategory(): string { return this.openList ?? 'topic'; }
  get topicLabel(): string { return this.topics[this.topicIndex]?.label ?? 'Settings'; }
  get topicScope(): string { return topicScopeOf(this.topics[this.topicIndex]?.id); }
  get topicRows(): readonly SettingsTopicRow<ScreenEntry, ScreenList>[] { return this.topics[this.topicIndex]?.rows ?? []; }
  get otherProgramKey(): string { return this.keyLabel(SETTINGS_KEYS.otherProgram, 'ctrl+o'); }
  get takesEveryKey(): boolean { return this.editingMode; }

  /** The chosen topic's rows as shown: a host field shows only while its mode is custom. */
  visibleRows(): readonly SettingsTopicRow<ScreenEntry, ScreenList>[] {
    const values = this.values.kind === 'read' ? this.values.values : undefined;
    return this.topicRows.filter((row) => {
      if (row.kind !== 'setting') return true;
      const mode = Object.hasOwn(NETWORK_HOST_MODES, row.entry.setting.key) ? NETWORK_HOST_MODES[row.entry.setting.key] : undefined;
      return mode === undefined || values?.get(mode)?.value === 'custom';
    });
  }

  private clamp(length: number): number { return Math.max(0, Math.min(this.selectedIndex, length - 1)); }

  getSelected(): ScreenEntry | null {
    if (this.searching) return this.searchResults[this.clamp(this.searchResults.length)] ?? null;
    if (this.openList !== null) return null;
    const rows = this.visibleRows();
    const row = rows[this.clamp(rows.length)];
    return row?.kind === 'setting' ? row.entry : null;
  }

  getSelectedListRow(): ScreenList | null {
    if (this.searching || this.openList !== null) return null;
    const rows = this.visibleRows();
    const row = rows[this.clamp(rows.length)];
    return row?.kind === 'list' ? row.list.category : null;
  }

  private selectedMcp(): McpEntry | null { return this.openList === 'mcp' ? this.mcpEntries[this.clamp(this.mcpEntries.length)] ?? null : null; }
  private selectedSubscription(): SubscriptionEntry | null { return this.openList === 'subscriptions' ? this.subscriptionEntries[this.clamp(this.subscriptionEntries.length)] ?? null : null; }
  private selectedFeature(): ScreenFlag | null { return this.openList === 'flags' ? this.featureEntries[this.clamp(this.featureEntries.length)] ?? null : null; }
  selectedConnection(): ConnectionRow | null { return this.openList === 'connections' ? this.connectionEntries[this.clamp(this.connectionEntries.length)] ?? null : null; }
  selectedSecureAddress(): SecureAddressRow | null { return this.openList === 'secure-address-now' ? this.secureAddressRows[this.clamp(this.secureAddressRows.length)] ?? null : null; }

  /** How many rows a list a topic opens holds, for its row. */
  listCount(list: ScreenList): string | undefined {
    const count = list === 'mcp' ? this.mcpEntries.length : list === 'subscriptions' ? this.subscriptionEntries.length
      : list === 'flags' ? this.featureEntries.length : list === 'connections' ? this.connectionEntries.length : 0;
    return count > 0 ? String(count) : undefined;
  }

  private itemCount(): number {
    if (this.searching) return this.searchResults.length;
    switch (this.openList) {
      case 'mcp': return this.mcpEntries.length;
      case 'subscriptions': return this.subscriptionEntries.length;
      case 'connections': return this.connectionEntries.length;
      case 'flags': return this.featureEntries.length;
      case 'secure-address-now': return this.secureAddressRows.length;
      default: return this.visibleRows().length;
    }
  }

  // -- moving ------------------------------------------------------------------

  /** Choose a topic; its first row is selected and any open list closes. */
  selectTopic(index: number): void {
    if (this.editingMode || this.topics.length === 0) return;
    this.topicIndex = ((index % this.topics.length) + this.topics.length) % this.topics.length;
    this.openList = null;
    this.selectedIndex = 0;
    this.contextScroll = 0;
    this.message = null;
  }

  private move(delta: -1 | 1): void {
    if (this.editingMode) return;
    this.contextScroll = 0;
    if (!this.searching && this.focusRegion === 'categories') { this.selectTopic(this.topicIndex + delta); return; }
    const count = this.itemCount();
    if (count > 0) this.selectedIndex = (this.clamp(count) + delta + count) % count;
    // The outcome of a change belongs to the row it was made on: it is fresh until the selection moves.
    this.message = null;
  }

  private openTopicList(list: ScreenList): void {
    this.openListRow = this.openList === null ? this.selectedIndex : this.openListRow;
    this.openList = list;
    this.selectedIndex = 0;
    this.contextScroll = 0;
    this.focusRegion = 'settings';
    this.message = null;
    if (list === 'mcp' || list === 'subscriptions') this.readLocalLists();
    else if (list === 'connections') this.readConnections();
    else if (list === 'secure-address-now') this.readSecureAddress();
  }

  /** Close the list a topic row opened, back on that row; false when none was open. */
  private leaveList(): boolean {
    if (this.openList === null || this.editingMode) return false;
    this.openList = null;
    this.selectedIndex = this.openListRow;
    this.contextScroll = 0;
    this.focusRegion = 'settings';
    return true;
  }

  private setSearch(query: string): void {
    if (query !== this.searchQuery) this.message = null;
    this.searchQuery = query;
    this.searchResults = query.trim().length === 0 ? [] : searchSettingsInOrder(query, this.searchEntries, getSettingLabel);
    this.selectedIndex = 0;
    this.contextScroll = 0;
  }

  /** Lands on a topic, a list or a setting; any other text becomes the search, and the outcome says which. */
  selectTarget(target?: string): SettingsTargetOutcome {
    const wanted = target?.trim();
    if (!wanted) return 'none';
    const found = findSettingsTopicTarget(this.topics, wanted, getSettingLabel);
    if (!found) {
      this.setSearch(wanted);
      return 'not-found';
    }
    this.setSearch('');
    this.selectTopic(found.topicIndex);
    const row = this.topicRows[found.rowIndex];
    this.selectedIndex = Math.max(0, this.visibleRows().findIndex((candidate) => candidate === row));
    this.focusRegion = 'settings';
    if (found.kind === 'list') this.openTopicList(found.category);
    return found.kind === 'setting' ? 'setting' : 'category';
  }

  // -- keys --------------------------------------------------------------------

  private keyLabel(name: string, fallback: string): string {
    return arrows(keycapOf(this.options.host.keys, `${SETTINGS_KEY_CONTEXT_ID}.${name}`, fallback));
  }

  private navLabel(name: string, fallback: string): string {
    return arrows(keycapOf(this.options.host.keys, name, fallback));
  }

  /** Whether a key is bound, in the program's table, to a global action (the page keys). */
  private boundTo(action: string, key: KeyToken): boolean {
    const combos = this.options.host.keys.getAll().find((entry) => entry.action === action)?.combos ?? [];
    return combos.some((bound) => !bound.leader && bound.key === key.logicalName && !bound.ctrl === !key.ctrl && !bound.shift === !key.shift && !bound.alt === !key.meta);
  }

  handleToken(token: InputToken, _host: SurfaceModalHost): void {
    if (token.type === 'mouse' || token.type === 'focus') return;
    const read = keyOf(token);
    const names = read ? [
      ...this.options.host.keys.lookupInContext(SETTINGS_KEY_CONTEXT_ID, read),
      // A key written as text in keybindings.json ("space" reads back as a space) is the same key.
      ...(read.logicalName === 'space' ? this.options.host.keys.lookupInContext(SETTINGS_KEY_CONTEXT_ID, { ...read, logicalName: ' ' }) : []),
    ] : [];
    if (this.editingMode) {
      if (names.includes(SETTINGS_KEYS.erase)) this.editBuffer = this.editBuffer.slice(0, -1);
      else this.editToken(token);
      this.redraw();
      return;
    }
    // Space: acts on the selected row with no filter typed; with a filter it is a space in it.
    if (names.includes(SETTINGS_KEYS.act) && !this.searching) { this.activate(); this.redraw(); return; }
    if (names.includes(SETTINGS_KEYS.erase)) { if (this.searching) this.setSearch(this.searchQuery.slice(0, -1)); this.redraw(); return; }
    if (names.includes(SETTINGS_KEYS.reset)) { if (!this.editingMode && this.openList === null) openResetPicker(this.pickerHost()); this.redraw(); return; }
    if (names.includes(SETTINGS_KEYS.otherProgram)) { this.switchProgram(); this.redraw(); return; }
    if (names.includes(SETTINGS_KEYS.readAgain)) { this.message = null; this.readValues(); this.readLocalLists(); if (this.openList === 'secure-address-now') this.readSecureAddress(); this.redraw(); return; }
    if (names.includes(SETTINGS_KEYS.adjustDown) || names.includes(SETTINGS_KEYS.adjustUp)) { void adjustSettingsSelection(this.actionHost(), names.includes(SETTINGS_KEYS.adjustUp) ? 'right' : 'left'); this.redraw(); return; }
    if (read && this.boundTo('scroll-page-down', read)) { this.contextScroll += 3; this.redraw(); return; }
    if (read && this.boundTo('scroll-page-up', read)) { this.contextScroll = Math.max(0, this.contextScroll - 3); this.redraw(); return; }
    if (token.type === 'key') {
      const key = token.logicalName;
      if (key === 'up') this.move(-1);
      else if (key === 'down') this.move(1);
      else if (key === 'enter') this.activate();
      else if (key === 'space' && this.searching) this.setSearch(`${this.searchQuery} `);
      else if (key === 'left' && !this.searching) { if (!this.leaveList()) this.focusRegion = 'categories'; }
      else if (key === 'right' && !this.searching) this.focusRegion = 'settings';
      else if (key === 'tab') {
        if (this.searching) { this.setSearch(''); this.focusRegion = 'categories'; }
        else this.focusRegion = this.focusRegion === 'settings' ? 'categories' : 'settings';
      }
      this.redraw();
      return;
    }
    // Typed text is the search ("/" alone opens nothing: a search does not start with it).
    if (this.searching || (token.value !== '/' && token.value !== ' ')) this.setSearch(this.searchQuery + token.value);
    this.redraw();
  }

  private editToken(token: InputToken): void {
    if (token.type === 'key') {
      if (token.logicalName === 'enter') void commitSettingsEdit(this.actionHost());
      else if (token.logicalName === 'space') this.editBuffer += ' ';
      return;
    }
    if (token.type === 'text') this.editBuffer += token.value;
  }

  escape(): boolean {
    if (this.editingMode) { this.cancelEdit(); this.redraw(); return true; }
    if (this.searching) { this.setSearch(''); this.redraw(); return true; }
    if (this.leaveList()) { this.redraw(); return true; }
    return false;
  }

  onClose(_reason: SurfaceModalCloseReason): void {
    this.closed = true;
    this.followStop?.();
    this.followStop = null;
    for (const stop of this.stops.splice(0)) stop();
    this.options.closed?.();
  }

  private redraw(): void {
    if (!this.closed) this.options.host.requestRender();
  }

  private close(): void {
    this.options.close(this);
  }

  /** Show the other program's own settings, or this one's again; the daemon's are the same in both. */
  private switchProgram(): void {
    if (this.editingMode) return;
    this.viewed = this.viewed === 'tui' ? 'agent' : 'tui';
    this.values = { kind: 'reading' };
    this.message = null;
    this.rebuild();
    this.readValues();
  }

  // -- hosts for writers, pickers, actions & presentation ----------------------

  private writerHost(): SettingsWriterHost {
    return {
      own: this.own, viewed: this.viewed, host: this.options.host, context: this.options.context,
      binding: this.options.binding, program: this.options.program, isClosed: () => this.closed,
      setMessage: (m) => { this.message = m; }, getMessage: () => this.message,
      redraw: () => this.redraw(), readValues: () => this.readValues(), readLocalLists: () => this.readLocalLists(),
      keyLabel: (name, fallback) => this.keyLabel(name, fallback), refusal: (entry) => this.refusal(entry),
      valueOf: (key) => this.valueOf(key), settingOf: (key) => this.settingOf(key),
    };
  }

  private pickerHost(): SettingsPickerHost {
    return {
      own: this.own, viewed: this.viewed, values: this.values, searching: this.searching, topicLabel: this.topicLabel,
      context: this.options.context, program: this.options.program, setMessage: (m) => { this.message = m; },
      redraw: () => this.redraw(), readValues: () => this.readValues(), valueOf: (key) => this.valueOf(key),
      settingOf: (key) => this.settingOf(key), entryOf: (key) => this.entryOf(key), targetOf: (entry) => this.targetOf(entry),
      refusal: (entry) => this.refusal(entry), getSelected: () => this.getSelected(),
      visibleRows: () => this.visibleRows(), allEntries: () => [...this.groups.values()].flat(),
      write: (target, value) => writeSetting(this.writerHost(), target, value),
      writeAll: (items) => writeManySettings(this.writerHost(), items),
      resetMany: (subject, entries) => resetManySettings(this.writerHost(), subject, entries),
      setTrust: (server, mode) => setMcpTrust(this.writerHost(), server, mode),
      toolRule: (server, capability) => runMcpToolRule(this.writerHost(), server, capability),
    };
  }

  private actionHost(): SettingsActionHost {
    return {
      searching: this.searching, editingMode: this.editingMode, openList: this.openList,
      editBuffer: this.editBuffer, secureAddressRows: this.secureAddressRows, isClosed: () => this.closed,
      setMessage: (m) => { this.message = m; }, setSecureAddressRows: (rows) => { this.secureAddressRows = rows; },
      beginEdit: (key, initial) => { this.editingMode = true; this.editKey = key; this.editBuffer = initial; },
      cancelEdit: () => this.cancelEdit(), close: () => this.close(), redraw: () => this.redraw(),
      readValues: () => this.readValues(), keyLabel: (name, fallback) => this.keyLabel(name, fallback),
      getSelected: () => this.getSelected(), editedEntry: () => (this.editKey ? this.entryOf(this.editKey) ?? null : null),
      selectedMcp: () => this.selectedMcp(), selectedSubscription: () => this.selectedSubscription(),
      selectedFeature: () => this.selectedFeature(), selectedSecureAddress: () => this.selectedSecureAddress(),
      targetOf: (entry) => this.targetOf(entry), writerHost: () => this.writerHost(), pickerHost: () => this.pickerHost(),
    };
  }

  // -- acting ------------------------------------------------------------------

  /** Enter (or Space) on the selected row. */
  activate(): void {
    if (!this.searching && this.focusRegion === 'categories') { this.focusRegion = 'settings'; return; }
    const list = this.getSelectedListRow();
    if (list !== null) { this.openTopicList(list); return; }
    if (!this.searching && this.openList !== null) { void activateListRow(this.actionHost()); return; }
    const entry = this.getSelected();
    if (entry) void activateSettingsEntry(this.actionHost(), entry);
  }

  private refusal(entry: ScreenEntry): string | undefined {
    return settingRefusal({ keyLabel: (name, fallback) => this.keyLabel(name, fallback) }, entry);
  }

  private targetOf(entry: ScreenEntry): WriteTarget {
    return { key: entry.setting.key, label: getSettingLabel(entry), setting: entry.setting, owner: entry.owner, current: entry.currentValue, entry };
  }

  private cancelEdit(): void {
    this.editingMode = false;
    this.editBuffer = '';
    this.editKey = null;
  }

  private valueOf(key: string): unknown {
    return this.values.kind === 'read' ? this.values.values.get(key)?.value : undefined;
  }

  private settingOf(key: string): ConfigSetting | undefined {
    return this.entryOf(key)?.setting;
  }

  private entryOf(key: string): ScreenEntry | undefined {
    for (const entries of this.groups.values()) for (const entry of entries) if (entry.setting.key === key) return entry;
    return undefined;
  }

  // -- drawing -----------------------------------------------------------------

  private presentationView(): SettingsPresentationView {
    return {
      own: this.own, viewed: this.viewed, values: this.values, editingMode: this.editingMode,
      editBuffer: this.editBuffer, otherProgramKey: this.otherProgramKey, searching: this.searching,
      focusRegion: this.focusRegion, openList: this.openList, message: this.message, streamLost: this.streamLost,
      topicLabel: this.topicLabel, topicScope: this.topicScope, topicRows: this.topicRows,
      subscriptionLogoutConfirmationTarget: this.subscriptionLogoutConfirmationTarget,
      visibleRows: () => this.visibleRows(), getSelected: () => this.getSelected(),
      getSelectedListRow: () => this.getSelectedListRow(), selectedMcp: () => this.selectedMcp(),
      selectedSubscription: () => this.selectedSubscription(), selectedConnection: () => this.selectedConnection(),
      selectedFeature: () => this.selectedFeature(), selectedSecureAddress: () => this.selectedSecureAddress(),
      entryOf: (key) => this.entryOf(key), sessionModeWords: () => this.sessionModeWords(),
      keyLabel: (name, fallback) => this.keyLabel(name, fallback), navLabel: (name, fallback) => this.navLabel(name, fallback),
    };
  }

  helpLines(): HelpLine[] { return buildScreenHelpLines(this.presentationView()); }
  hints(): KitHint[] { return buildScreenHints(this.presentationView()); }
  notices(): string[] { return buildScreenNotices(this.presentationView()); }
  breadcrumbs(): string[] { return buildScreenBreadcrumbs(this.presentationView()); }

  /** The title of the section the open list belongs to ("Secure address"), drawn above it. */
  openListSection(): string | undefined {
    if (this.openList === null) return undefined;
    const row = this.topicRows.find((candidate) => candidate.kind === 'list' && candidate.list.category === this.openList);
    return row?.place.section;
  }

  /** The hosted session's own permission mode in words, when this program shows its own settings and runs one. */
  sessionModeWords(): string | undefined {
    if (this.viewed !== this.own) return undefined;
    const mode = this.options.program.sessionMode?.();
    return mode === undefined ? undefined : isGatePresetName(mode) ? gatePresetLabel(mode) : mode;
  }

  render(screenWidth: number, screenHeight: number): SurfaceLayer {
    return renderSettingsScreenLayout(this, screenWidth, screenHeight);
  }
}
