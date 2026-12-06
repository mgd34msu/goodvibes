/**
 * settings-screen/pickers.ts, selection-modal pickers (enum choices, thinking
 * effort, time zones, models/providers, MCP trust/rules, reset scope) and the
 * daemon-routing picker context for the terminal settings screen.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { REASONING_EFFORT_SEVERITY } from '@goodvibes/engine/contracts';
import { isDaemonOwnedConfigKey, type ConfigKey, type ConfigSetting } from '@goodvibes/engine/platform/platform/config';
import { MCP_TRUST_LEVEL_WORDS } from '@goodvibes/engine/platform/platform/mcp/trust-words';
import type { CommandActionContext } from '../command-actions/types.js';
import { openDecisionRouterSettings, type DecisionRouterPickerContext } from '../decision-router-settings-actions.js';
import { asSentence } from '../renderer/settings-context.js';
import { settingChoiceWords } from '../renderer/settings-value-helpers.js';
import type { SelectionItem } from '../selection-modal.js';
import { modelPickerLaunchForKey } from '../settings-behavior.js';
import { openSettingsChoice, type SettingsChoiceAction, type SettingsChoiceContext } from '../settings-choice-actions.js';
import type { McpEntry } from '../settings-model-types.js';
import type { SettingsTopicRow } from '../settings-navigation.js';
import { enumDescriptionsFor, formatDefault, getSettingLabel, programName } from './help.js';
import { programDefaultOf, type ScreenEntry, type ScreenProgram, type ValueState } from './rows.js';
import { MCP_TOOL_RULES, MCP_TRUST_MODES, RESET, type ScreenList, type SettingsScreenProgram, type WriteTarget } from './types.js';

export interface SettingsPickerHost {
  readonly own: ScreenProgram;
  readonly viewed: ScreenProgram;
  readonly values: ValueState;
  readonly searching: boolean;
  readonly topicLabel: string;
  readonly context: CommandActionContext;
  readonly program: SettingsScreenProgram;
  readonly setMessage: (message: string | null) => void;
  readonly redraw: () => void;
  readonly readValues: () => void;
  readonly valueOf: (key: string) => unknown;
  readonly settingOf: (key: string) => ConfigSetting | undefined;
  readonly entryOf: (key: string) => ScreenEntry | undefined;
  readonly targetOf: (entry: ScreenEntry) => WriteTarget;
  readonly refusal: (entry: ScreenEntry) => string | undefined;
  readonly getSelected: () => ScreenEntry | null;
  readonly visibleRows: () => readonly SettingsTopicRow<ScreenEntry, ScreenList>[];
  readonly allEntries: () => ScreenEntry[];
  readonly write: (target: WriteTarget, value: unknown) => Promise<boolean>;
  readonly writeAll: (items: ReadonlyArray<{ readonly change: { readonly key: string; readonly value: unknown }; readonly target: WriteTarget | undefined }>) => Promise<Array<{ readonly key: string; readonly error: unknown }>>;
  readonly resetMany: (subject: string, entries: readonly ScreenEntry[]) => Promise<void>;
  readonly setTrust: (server: McpEntry, mode: McpEntry['trustMode']) => Promise<void>;
  readonly toolRule: (server: McpEntry, capability: string) => Promise<void>;
}

function openSelection(host: SettingsPickerHost, title: string, items: SelectionItem[], preSelectId: string | undefined, chosen: (id: string) => void, allowSearch = false): void {
  const open = host.context.openSelection;
  if (!open) { host.setMessage('This program cannot show a list of choices here.'); return; }
  open(title, items, { ...(preSelectId !== undefined ? { preSelectId } : {}), allowSearch }, (result) => {
    if (result) chosen(result.item.id);
    host.redraw();
  });
}

/** A choice is a list: each value in words with what it does, opening on the one in force. */
export function openEnumPicker(host: SettingsPickerHost, entry: ScreenEntry): void {
  const { setting } = entry;
  const descriptions = enumDescriptionsFor(host.viewed);
  const meanings = Object.hasOwn(descriptions, setting.key) ? descriptions[setting.key] : undefined;
  const items: SelectionItem[] = (setting.enumValues ?? []).map((value) => {
    const meaning = meanings && Object.hasOwn(meanings, value) ? meanings[value] : undefined;
    const enumLabel = setting.enumLabels && Object.hasOwn(setting.enumLabels, value) ? setting.enumLabels[value] : undefined;
    return {
      id: value,
      label: enumLabel ?? settingChoiceWords(setting.key, value),
      ...(meaning ? { detail: meaning } : {}),
      ...(value === programDefaultOf(setting) ? { right: 'default' } : {}),
      primaryAction: 'select' as const,
    };
  });
  openSelection(host, getSettingLabel(entry), items, String(entry.currentValue ?? ''), (id) => {
    if (id !== entry.currentValue) void host.write(host.targetOf(entry), id);
  });
}

/** Thinking effort: the known levels, as a list (each model takes the nearest it accepts). */
export function openEffortPicker(host: SettingsPickerHost, entry: ScreenEntry): void {
  const current = String(entry.currentValue ?? '');
  const items: SelectionItem[] = REASONING_EFFORT_SEVERITY.map((level) => ({
    id: level,
    label: settingChoiceWords(entry.setting.key, level),
    ...(level === programDefaultOf(entry.setting) ? { right: 'default' } : {}),
    primaryAction: 'select' as const,
  }));
  openSelection(host, getSettingLabel(entry), items, current || undefined, (id) => {
    if (id !== current) void host.write(host.targetOf(entry), id);
  });
}

/** daemon.timezone: every zone this machine knows, and UTC (unset); never typed, so no typo reaches the daemon. */
export function openTimezonePicker(host: SettingsPickerHost, entry: ScreenEntry): void {
  const current = String(entry.currentValue ?? '');
  const unset = '__utc__';
  const items: SelectionItem[] = [
    { id: unset, label: 'UTC (unset)', detail: 'Clears the daemon\'s time zone: days roll over at midnight UTC.', primaryAction: 'select' },
    ...Intl.supportedValuesOf('timeZone').map((zone) => ({ id: zone, label: zone, ...(zone === current ? { right: 'in force' } : {}), primaryAction: 'select' as const })),
  ];
  openSelection(host, getSettingLabel(entry), items, current || unset, (id) => {
    const zone = id === unset ? '' : id;
    if (zone !== current) void host.write(host.targetOf(entry), zone);
  }, true);
}

/**
 * The models the other program can use: the built-in and daemon-listed ones both programs share (this program's
 * list without the providers only this program adds in its own folder), and the providers the other program adds
 * in its own folder (~/.goodvibes/<program>/providers), read from their files as it reads them.
 */
function otherProgramModels(host: SettingsPickerHost): readonly { readonly id: string; readonly provider: string; readonly displayName?: string | undefined }[] {
  const own = host.program.models?.() ?? [];
  const ownDir = host.program.configManager.getCustomProvidersDir?.();
  // Only when this program's folder is the usual ~/.goodvibes/<program>/providers is the other's beside it.
  if (!ownDir || basename(dirname(ownDir)) !== host.own) return own;
  const otherDir = join(dirname(dirname(ownDir)), host.viewed, basename(ownDir));
  const filesOf = (dir: string): Array<{ readonly name: string; readonly models: readonly { readonly id: string; readonly displayName?: string | undefined }[] }> => {
    let names: string[];
    try { names = readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return []; }
    return names.flatMap((name) => {
      try {
        const data = JSON.parse(readFileSync(join(dir, name), 'utf-8')) as { readonly name?: unknown; readonly models?: unknown };
        if (typeof data.name !== 'string' || !Array.isArray(data.models)) return [];
        const models = (data.models as unknown[]).flatMap((model) => {
          const record = model as { readonly id?: unknown; readonly displayName?: unknown };
          return typeof record?.id === 'string' ? [{ id: record.id, ...(typeof record.displayName === 'string' ? { displayName: record.displayName } : {}) }] : [];
        });
        return [{ name: data.name, models }];
      } catch { return []; }
    });
  };
  const ownCustom = new Set(filesOf(ownDir).map((file) => file.name));
  const shared = own.filter((model) => !ownCustom.has(model.provider));
  const theirs = filesOf(otherDir).flatMap((file) => file.models.map((model) => ({ id: model.id, provider: file.name, displayName: model.displayName })));
  const seen = new Set(shared.map((model) => `${model.provider}:${model.id}`));
  return [...shared, ...theirs.filter((model) => !seen.has(`${model.provider}:${model.id}`))];
}

/** A row naming a model or a provider: a list of the ones this program can use, and the empty choice where it means one. */
export function openModelPicker(host: SettingsPickerHost, entry: ScreenEntry): void {
  const key = entry.setting.key;
  const launch = modelPickerLaunchForKey(key);
  const models = host.viewed === host.own ? host.program.models?.() ?? [] : otherProgramModels(host);
  const current = String(entry.currentValue ?? '');
  const empty = { id: '__empty__', label: 'Not set', detail: asSentence(entry.setting.description), primaryAction: 'select' as const };
  let items: SelectionItem[];
  if (key === 'provider.model') {
    items = models.map((model) => ({ id: `${model.provider}:${model.id}`, label: model.displayName ?? model.id, category: model.provider, primaryAction: 'select' as const }));
  } else if (launch?.flow === 'providerModel') {
    items = [empty, ...[...new Set(models.map((model) => model.provider))].sort().map((provider) => ({ id: provider, label: provider, primaryAction: 'select' as const }))];
  } else {
    const providerKey = key.replace(/Model$/, 'Provider').replace('globalModel', 'globalProvider');
    const provider = String(host.valueOf(providerKey) ?? '');
    items = [empty, ...models.filter((model) => !provider || model.provider === provider).map((model) => ({ id: model.id, label: model.displayName ?? model.id, category: model.provider, primaryAction: 'select' as const }))];
  }
  if (items.length === 0) { host.setMessage(`No model is listed in ${programName(host.own)} to choose from: Models and providers sets one up.`); return; }
  openSelection(host, getSettingLabel(entry), items, current || (items[0]?.id ?? undefined), (id) => {
    const value = id === '__empty__' ? '' : id;
    if (value !== current) void host.write(host.targetOf(entry), value);
  }, true);
}

/**
 * The context a picker this screen opens writes through: every write it makes is a `settings.set` from this
 * screen (the same capability, the same question before a loosening change), never the program's own store.
 */
export function buildPickerContext(host: SettingsPickerHost): CommandActionContext {
  const local = host.program.configManager;
  const read = (key: string): unknown => (host.values.kind === 'read' && host.values.values.has(key) ? host.values.values.get(key)!.value : local.get(key as ConfigKey));
  const setDynamic = (key: string, value: unknown): void => {
    const entry = host.entryOf(key);
    const setting = entry?.setting ?? host.settingOf(key);
    if (!setting) { host.setMessage(`Not changed: ${key} is not a setting this screen knows.`); host.redraw(); return; }
    void host.write(entry ? host.targetOf(entry) : { key, label: setting.label, setting, owner: isDaemonOwnedConfigKey(key) ? 'daemon' : 'program', current: read(key) }, value);
  };
  const setMany = (changes: ReadonlyArray<{ readonly key: string; readonly value: unknown }>): unknown => {
    const pending = host.writeAll(changes.map((change) => {
      const entry = host.entryOf(change.key);
      const setting = entry?.setting ?? host.settingOf(change.key);
      return {
        change,
        target: setting ? (entry ? host.targetOf(entry) : { key: change.key, label: setting.label, setting, owner: isDaemonOwnedConfigKey(change.key) ? 'daemon' as const : 'program' as const, current: read(change.key) }) : undefined,
      };
    }));
    return { ok: true, saved: changes.map((change) => change.key), pending: { settle: () => pending } };
  };
  const config = { routesThroughDaemon: true as const, get: read, setDynamic, setMany, defaultOf: (key: string) => programDefaultOf(host.settingOf(key) ?? { key: key as ConfigKey, default: undefined }) };
  const context = host.context as CommandActionContext & { readonly platform?: Record<string, unknown> };
  return { ...context, platform: { ...(context.platform ?? {}), configManager: config }, renderRequest: () => host.redraw() } as CommandActionContext;
}

/** The judgment, permission, decision and payments choices: the shared lists, writing through this screen. */
export function openSettingsChoiceAction(host: SettingsPickerHost, action: SettingsChoiceAction): void {
  const afterPicker = (): void => { host.readValues(); host.redraw(); };
  const context = buildPickerContext(host) as unknown as SettingsChoiceContext;
  if (action === 'decision-router') { openDecisionRouterSettings(context as unknown as DecisionRouterPickerContext, afterPicker); return; }
  const mode = (value: string): void => {
    const entry = host.entryOf('permissions.mode');
    if (entry) void host.write(host.targetOf(entry), value);
  };
  if (!openSettingsChoice(context, action, afterPicker, mode)) host.setMessage('This program cannot show a list of choices here.');
}

/** A tool server's row: the trust levels and the tool rules, as a list. */
export function openMcpPicker(host: SettingsPickerHost, server: McpEntry): void {
  const items: SelectionItem[] = [
    ...MCP_TRUST_MODES.map((mode) => {
      const level = MCP_TRUST_LEVEL_WORDS.find((candidate) => candidate.value === mode);
      return { id: `trust:${mode}`, label: level?.label ?? mode, ...(level ? { detail: level.help } : {}), ...(mode === server.trustMode ? { right: 'in force' } : {}), primaryAction: 'select' as const };
    }),
    ...MCP_TOOL_RULES.map((rule) => ({ id: rule.id, label: rule.label, detail: rule.detail, primaryAction: 'select' as const })),
  ];
  openSelection(host, server.name, items, `trust:${server.trustMode}`, (id) => {
    if (id.startsWith('trust:')) {
      const mode = id.slice('trust:'.length) as McpEntry['trustMode'];
      if (mode !== server.trustMode) void host.setTrust(server, mode);
      return;
    }
    const rule = MCP_TOOL_RULES.find((candidate) => candidate.id === id);
    if (rule) void host.toolRule(server, rule.capability);
  });
}

/** The reset key: this setting, this topic or every setting; the wide two ask first. */
export function openResetPicker(host: SettingsPickerHost): void {
  const entry = host.getSelected();
  const items: SelectionItem[] = [
    ...(entry && !entry.cards ? [{ id: 'setting', label: 'This setting', detail: `Put ${getSettingLabel(entry)} back to its default (${formatDefault(entry)}) now.` }] : []),
    ...(!host.searching ? [{ id: 'topic', label: 'This topic', detail: `Put every setting in ${host.topicLabel} back to its default. Asks before it does.` }] : []),
    { id: 'all', label: 'All settings', detail: `Put every setting${host.viewed !== host.own ? ` of ${programName(host.viewed)}` : ''} back to its default. Asks before it does.` },
  ];
  openSelection(host, 'Reset to default', items, items[0]?.id, (id) => {
    if (id === 'setting' && entry) {
      const refused = host.refusal(entry);
      if (refused) { host.setMessage(refused); return; }
      void host.write(host.targetOf(entry), RESET);
    } else if (id === 'topic') {
      void host.resetMany(host.topicLabel, host.visibleRows().flatMap((row) => (row.kind === 'setting' ? [row.entry] : [])));
    } else if (id === 'all') {
      void host.resetMany('every topic', host.allEntries());
    }
  });
}
