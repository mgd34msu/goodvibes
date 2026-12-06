/**
 * settings-screen/actions.ts, row activation, inline field validation/commit,
 * shift-arrow stepping, and list-row activation for the terminal settings screen.
 */
import { isSecretConfigKey } from '@goodvibes/engine/platform/platform/config';
import { openDecisionRouterSettings, type DecisionRouterPickerContext } from '../decision-router-settings-actions.js';
import { openPaymentsCardsFromSettings } from '../payments-settings.js';
import { reasonOf } from '../places/place-host.js';
import { asSentence } from '../renderer/settings-context.js';
import { adjustedSettingValue, cycleSettingChoice, modelPickerLaunchForKey, parseNumberEditBuffer } from '../settings-behavior.js';
import { SETTINGS_CHOICE_ACTIONS } from '../settings-choice-actions.js';
import type { McpEntry } from '../settings-model-types.js';
import { runSecureAddressRowAction, type SecureAddressRow } from '../settings-navigation.js';
import type { SubscriptionEntry } from '../settings-subscriptions.js';
import { SETTINGS_KEYS } from './keys.js';
import {
  buildPickerContext, openEffortPicker, openEnumPicker, openMcpPicker, openModelPicker, openSettingsChoiceAction, openTimezonePicker,
  type SettingsPickerHost,
} from './pickers.js';
import { listEditText, parseListEdit, type ScreenEntry, type ScreenFlag } from './rows.js';
import { MCP_TRUST_MODES, type ScreenList, type WriteTarget } from './types.js';
import { setFeatureEnabled, setMcpTrust, signOutSubscription, writeSetting, type SettingsWriterHost } from './writers.js';

export interface SettingsActionHost {
  readonly searching: boolean;
  readonly editingMode: boolean;
  readonly openList: ScreenList | null;
  readonly editBuffer: string;
  readonly secureAddressRows: readonly SecureAddressRow[];
  readonly isClosed: () => boolean;
  readonly setMessage: (message: string | null) => void;
  readonly setSecureAddressRows: (rows: readonly SecureAddressRow[]) => void;
  readonly beginEdit: (key: string, initialBuffer: string) => void;
  readonly cancelEdit: () => void;
  readonly close: () => void;
  readonly redraw: () => void;
  readonly readValues: () => void;
  readonly keyLabel: (name: string, fallback: string) => string;
  readonly getSelected: () => ScreenEntry | null;
  readonly editedEntry: () => ScreenEntry | null;
  readonly selectedMcp: () => McpEntry | null;
  readonly selectedSubscription: () => SubscriptionEntry | null;
  readonly selectedFeature: () => ScreenFlag | null;
  readonly selectedSecureAddress: () => SecureAddressRow | null;
  readonly targetOf: (entry: ScreenEntry) => WriteTarget;
  readonly writerHost: () => SettingsWriterHost;
  readonly pickerHost: () => SettingsPickerHost;
}

/** Why a row cannot be changed now, or undefined when it can. */
export function settingRefusal(host: Pick<SettingsActionHost, 'keyLabel'>, entry: ScreenEntry): string | undefined {
  if (entry.metadataUnavailable) return `Not changed: ${asSentence(entry.metadataUnavailable)}`;
  if (entry.locked) return `Not changed: ${asSentence(entry.lockReason ? `locked, ${entry.lockReason}` : 'it is locked by a setting that takes priority over this one')}`;
  if (entry.effectiveSource === 'unavailable' && entry.currentValue === undefined) {
    return entry.sourceLabel?.startsWith('reading')
      ? 'Not changed yet: the value is still being read from the daemon.'
      : `Not changed: its value ${entry.sourceLabel ?? 'could not be read'}. ${host.keyLabel(SETTINGS_KEYS.readAgain, 'ctrl+l')} reads it again.`;
  }
  return undefined;
}

export async function activateListRow(host: SettingsActionHost): Promise<void> {
  switch (host.openList) {
    case 'mcp': { const server = host.selectedMcp(); if (server) openMcpPicker(host.pickerHost(), server); return; }
    case 'subscriptions': { const sign = host.selectedSubscription(); if (sign) await signOutSubscription(host.writerHost(), sign); return; }
    case 'flags': { const flag = host.selectedFeature(); if (flag) await setFeatureEnabled(host.writerHost(), flag, flag.state !== 'enabled'); return; }
    case 'secure-address-now': {
      const row = host.selectedSecureAddress();
      if (!row?.action) return;
      if (row.action !== 'replace-authority' && row.action !== 'keep-authority') {
        host.setSecureAddressRows(host.secureAddressRows.map((candidate) => candidate === row ? { ...candidate, state: 'working…' } : candidate));
        host.redraw();
      }
      const writer = host.writerHost();
      const rows = await runSecureAddressRowAction((method, input) => writer.host.invoke(method, input), row, host.secureAddressRows);
      if (host.isClosed() || !rows) return;
      host.setSecureAddressRows(rows);
      host.redraw();
      return;
    }
    default: return;
  }
}

export async function activateSettingsEntry(host: SettingsActionHost, entry: ScreenEntry): Promise<void> {
  const { setting } = entry;
  const writer = host.writerHost();
  if (entry.cards) {
    host.close();
    void openPaymentsCardsFromSettings(writer.context).finally(() => writer.host.requestRender());
    return;
  }
  const refused = settingRefusal(host, entry);
  if (refused) { host.setMessage(refused); return; }
  if (entry.flag) { await setFeatureEnabled(writer, entry.flag, entry.flag.state !== 'enabled', entry); return; }
  const choice = Object.hasOwn(SETTINGS_CHOICE_ACTIONS, setting.key) ? SETTINGS_CHOICE_ACTIONS[setting.key] : undefined;
  if (choice) { openSettingsChoiceAction(host.pickerHost(), choice); return; }
  if (setting.key === 'provider.decisionRouter') {
    openDecisionRouterSettings(buildPickerContext(host.pickerHost()) as unknown as DecisionRouterPickerContext, () => { host.readValues(); host.redraw(); });
    return;
  }
  if (setting.key === 'tts.provider') { writer.program.pickers.ttsProvider(buildPickerContext(host.pickerHost())); return; }
  if (setting.key === 'tts.voice') {
    void Promise.resolve(writer.program.pickers.ttsVoice(buildPickerContext(host.pickerHost()))).catch((error: unknown) => {
      host.setMessage(`The voices could not be listed: ${reasonOf(error)}.`);
      host.redraw();
    });
    return;
  }
  if (setting.key === 'display.theme') { writer.program.pickers.theme(buildPickerContext(host.pickerHost())); return; }
  if (setting.key === 'daemon.timezone') { openTimezonePicker(host.pickerHost(), entry); return; }
  if (modelPickerLaunchForKey(setting.key) !== null) { openModelPicker(host.pickerHost(), entry); return; }
  if (/(^|\.)reasoningEffort$/.test(setting.key)) { openEffortPicker(host.pickerHost(), entry); return; }
  if (setting.type === 'boolean') { await writeSetting(writer, host.targetOf(entry), entry.currentValue !== true); return; }
  if (setting.type === 'enum' && setting.enumValues) { openEnumPicker(host.pickerHost(), entry); return; }
  // A value is typed in a plain field (hidden as it is typed for a password or key).
  const initial = listEditText(entry)
    ?? (isSecretConfigKey(setting.key) ? '' : setting.type === 'object' ? JSON.stringify(entry.currentValue ?? {}) : String(entry.currentValue ?? ''));
  host.beginEdit(setting.key, initial);
}

/** Enter in a field: the typed value, checked here as the setting checks it, then changed through the capability. */
export async function commitSettingsEdit(host: SettingsActionHost): Promise<void> {
  const entry = host.editedEntry();
  if (!entry) { host.cancelEdit(); return; }
  const { setting } = entry;
  const text = host.editBuffer;
  const reject = (reason: string): void => {
    host.setMessage(`Not changed: ${reason} The field is still open: correct it, or Esc leaves it as it was.`);
  };
  let value: unknown = text;
  const listEdit = parseListEdit(entry, text);
  if (listEdit) {
    if (!listEdit.ok) { reject(asSentence(listEdit.reason)); return; }
    value = listEdit.value;
  } else if (setting.type === 'number') {
    const number = parseNumberEditBuffer(text);
    if (number === null) { reject(`"${text}" is not a number.`); return; }
    value = number;
  } else if (setting.type === 'object') {
    try { value = JSON.parse(text) as unknown; } catch { reject('that is not valid JSON.'); return; }
  }
  if (!listEdit && !isSecretConfigKey(setting.key) && setting.validate && !setting.validate(value)) {
    reject(`"${text}" is not accepted${setting.validationHint ? ` (${setting.validationHint})` : ''}.`);
    return;
  }
  host.cancelEdit();
  await writeSetting(host.writerHost(), host.targetOf(entry), value);
}

/** Shift and an arrow: the next or previous choice, a step of a number, on or off; a list's row its own way. */
export async function adjustSettingsSelection(host: SettingsActionHost, direction: 'left' | 'right'): Promise<void> {
  if (host.editingMode) return;
  if (!host.searching && host.openList === 'mcp') {
    const server = host.selectedMcp();
    const next = server ? cycleSettingChoice(MCP_TRUST_MODES, server.trustMode, direction) : undefined;
    if (server && next) await setMcpTrust(host.writerHost(), server, next);
    return;
  }
  if (!host.searching && host.openList === 'flags') {
    const flag = host.selectedFeature();
    if (flag) await setFeatureEnabled(host.writerHost(), flag, direction === 'right');
    return;
  }
  const entry = host.getSelected();
  if (!entry || entry.cards) return;
  const refused = settingRefusal(host, entry);
  if (refused) { host.setMessage(refused); return; }
  if (entry.flag) { await setFeatureEnabled(host.writerHost(), entry.flag, direction === 'right', entry); return; }
  const key = entry.setting.key;
  // Rows whose value is chosen in a list or a picker are changed on Enter, not stepped over.
  if (Object.hasOwn(SETTINGS_CHOICE_ACTIONS, key) || key === 'provider.decisionRouter'
    || key === 'tts.provider' || key === 'tts.voice' || key === 'display.theme' || key === 'daemon.timezone') return;
  const adjusted = adjustedSettingValue(entry.setting, entry.currentValue, direction, 1);
  if (adjusted && JSON.stringify(adjusted.value) !== JSON.stringify(entry.currentValue)) {
    await writeSetting(host.writerHost(), host.targetOf(entry), adjusted.value);
  }
}
