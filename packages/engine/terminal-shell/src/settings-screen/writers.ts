/**
 * settings-screen/writers.ts, all daemon-capability writes, multi-key commits,
 * resets, MCP trust/rule changes, and provider sign-out confirmations for the
 * terminal settings screen.
 */
import { configKeyFacts, isDaemonOwnedConfigKey, isSecretConfigKey } from '@goodvibes/engine/platform/platform/config';
import { mcpTrustWords } from '@goodvibes/engine/platform/platform/mcp/trust-words';
import { CVV_PROMPT_TRADEOFF_WARNING } from '@goodvibes/engine/platform/platform/payments';
import { runDaemonCapability, type DaemonCapabilityBinding } from '../command-actions/capability-actions.js';
import type { ActionValues, CommandActionContext } from '../command-actions/types.js';
import { featureEnablementWrite, isFeatureValueEnabled } from '../cli-feature-settings.js';
import { reasonOf, type PlaceHost } from '../places/place-host.js';
import { asSentence } from '../renderer/settings-context.js';
import type { McpEntry } from '../settings-model-types.js';
import type { SubscriptionEntry } from '../settings-subscriptions.js';
import { formatValue, getSettingLabel, programName } from './help.js';
import { SETTINGS_KEYS } from './keys.js';
import { applyValue, programDefaultOf, type ScreenEntry, type ScreenFlag, type ScreenProgram } from './rows.js';
import { RESET, RESTART_KEYS, type SettingsScreenProgram, type WriteTarget } from './types.js';

export interface SettingsWriterHost {
  readonly own: ScreenProgram;
  readonly viewed: ScreenProgram;
  readonly host: PlaceHost;
  readonly context: CommandActionContext;
  readonly binding: DaemonCapabilityBinding<never>;
  readonly program: SettingsScreenProgram;
  readonly isClosed: () => boolean;
  readonly setMessage: (message: string | null) => void;
  readonly getMessage: () => string | null;
  readonly redraw: () => void;
  readonly readValues: () => void;
  readonly readLocalLists: () => void;
  readonly keyLabel: (name: string, fallback: string) => string;
  readonly refusal: (entry: ScreenEntry) => string | undefined;
  readonly valueOf: (key: string) => unknown;
  readonly settingOf: (key: string) => ScreenEntry['setting'] | undefined;
}

/** A value as the settings capability takes it typed: JSON, so a word stays text and a list stays a list. */
export function valueText(key: string, value: unknown): string {
  if (isSecretConfigKey(key)) return typeof value === 'string' ? value : String(value ?? '');
  return JSON.stringify(value ?? '');
}

/** A value of a setting as a person reads it. */
export function formatTargetWords(target: WriteTarget, value: unknown): string {
  const probe: ScreenEntry = { setting: target.setting, owner: target.owner, currentValue: value, isDefault: false, ...(target.entry?.editor ? { editor: target.entry.editor } : {}) };
  if (target.entry?.editor === 'worktree' && typeof value !== 'string') {
    applyValue(probe, { kind: 'read', values: new Map([[target.key, { value }]]), at: 0 });
  }
  return formatValue(probe);
}

/**
 * One change, through the settings capability, as the owner's own press: a change that loosens a protection asks
 * first (opening on No); the line under the rows says what it became and how to put it back, or why not.
 */
export async function writeSetting(host: SettingsWriterHost, target: WriteTarget, value: unknown): Promise<boolean> {
  const reset = value === RESET;
  const next = reset ? programDefaultOf(target.setting) : value;
  const facts = configKeyFacts(target.key);
  // A stored credential reset is removed from the secret store: asked first, since only giving it again brings it back.
  if (reset && isSecretConfigKey(target.key)) {
    if (target.current === undefined || target.current === '') {
      host.setMessage(`${target.label} is not set: there is nothing stored to remove.`);
      host.redraw();
      return false;
    }
    const asked = await host.host.confirm({
      title: 'Remove the stored credential?',
      body: `${target.label} is removed from the secret store for every program. It cannot be put back from here: only giving it again brings it back.`,
      confirmLabel: 'Remove it',
    });
    if (!asked) { host.setMessage(`Not changed: ${target.label} stays stored.`); host.redraw(); return false; }
  }
  if (facts.loosens?.(target.current, next)) {
    const asked = await host.host.confirm({
      title: 'Loosen a protection?',
      body: `${target.label} goes from ${formatTargetWords(target, target.current)} to ${formatTargetWords(target, next)}${target.owner === 'daemon' ? ', for every program' : `, in ${programName(host.viewed)}`}: it would ${facts.loosening ?? 'loosen a protection'}.`,
      confirmLabel: 'Change it',
    });
    if (!asked) { host.setMessage(`Not changed: ${target.label} stays ${formatTargetWords(target, target.current)}.`); host.redraw(); return false; }
  }
  const program = target.owner === 'daemon' ? host.own : host.viewed;
  host.setMessage(`Changing ${target.label}…`);
  host.redraw();
  try {
    const values: ActionValues = reset ? { key: target.key, program } : { key: target.key, value: valueText(target.key, next), program };
    const answer = await runDaemonCapability(reset ? 'settings.reset' : 'settings.set', values, host.context as never, host.binding);
    const data = answer.data ?? {};
    if (data['pending'] === true) {
      host.setMessage(asSentence(answer.text ?? `${target.label} is put to the owner; it changes once approved`));
    } else {
      const held = Object.hasOwn(data, 'value') ? data['value'] : next;
      // "Not set" is the row's word; inside a sentence it is "not set".
      const inline = (words: string): string => (words === 'Not set' ? 'not set' : words);
      const now = isSecretConfigKey(target.key) ? (reset ? 'not set: it is removed from the secret store' : 'stored in the secret store (hidden)') : inline(formatTargetWords(target, held));
      const was = inline(formatTargetWords(target, target.current));
      const back = reset
        ? `It was ${was}; change it to ${was} again to put it back.`
        : `It was ${was}; change it back to ${was}, or ${host.keyLabel(SETTINGS_KEYS.reset, 'ctrl+r')} puts the default (${inline(formatTargetWords(target, programDefaultOf(target.setting)))}) back.`;
      const lines = [`${target.label} is now ${now}${target.owner === 'program' && host.viewed !== host.own ? ` in ${programName(host.viewed)}` : ''}.`, isSecretConfigKey(target.key) ? '' : back];
      if (target.key === 'payments.cvvHandling' && next === 'prompt') lines.push(CVV_PROMPT_TRADEOFF_WARNING);
      if (RESTART_KEYS.has(target.key)) lines.push('It applies when the daemon starts: run by a service manager, the daemon restarts itself now and this screen reads again when it is back; otherwise the change is kept for its next start, and the daemon tells you so.');
      // What this program does itself after its own or a daemon setting changed (a theme applied, the service installed).
      if (target.owner === 'daemon' || host.viewed === host.own) {
        try {
          const after = host.program.afterChange?.({ key: target.key, previousValue: target.current, value: held });
          if (after && after.message) lines.push(asSentence(after.message));
        } catch (error) { lines.push(`It changed, but ${programName(host.own)} could not apply it here: ${reasonOf(error)}.`); }
      }
      host.setMessage(lines.filter(Boolean).join(' '));
      if (target.entry) {
        target.entry.currentValue = isSecretConfigKey(target.key) ? (reset ? '' : '(hidden)') : held;
        target.entry.isDefault = JSON.stringify(held) === JSON.stringify(target.setting.default);
      }
    }
    host.readValues();
    host.redraw();
    return true;
  } catch (error) {
    host.setMessage(`Not changed: ${asSentence(reasonOf(error))}`);
    // The transcript keeps a refusal that comes back after the screen closed.
    if (host.isClosed()) host.context.print(`[Settings] ${target.label} was not changed: ${reasonOf(error)}`);
    host.redraw();
    return false;
  }
}

/**
 * A choice that sets several settings at once: all of them or none. A loosening among them asks once; each is
 * written through the settings capability, secrets last; when one is refused, the ones already written go back to
 * what they held, and the line under the rows says nothing changed and why. Every key comes back refused then.
 */
export async function writeManySettings(
  host: SettingsWriterHost,
  items: ReadonlyArray<{ readonly change: { readonly key: string; readonly value: unknown }; readonly target: WriteTarget | undefined }>,
): Promise<Array<{ readonly key: string; readonly error: unknown }>> {
  const refuseAll = (reason: string): Array<{ readonly key: string; readonly error: unknown }> => {
    host.setMessage(`Nothing changed: ${reason}`);
    host.redraw();
    return items.map((item) => ({ key: item.change.key, error: new Error(reason) }));
  };
  const unknown = items.find((item) => item.target === undefined);
  if (unknown) return refuseAll(`${unknown.change.key} is not a setting this screen knows.`);
  const planned = items
    .map((item) => ({ key: item.change.key, value: item.change.value, target: item.target! }))
    .filter((item) => isSecretConfigKey(item.key) || JSON.stringify(item.value) !== JSON.stringify(item.target.current))
    .sort((a, b) => Number(isSecretConfigKey(a.key)) - Number(isSecretConfigKey(b.key)));
  if (planned.length === 0) { host.setMessage('Nothing changed: every setting of this choice already holds that value.'); host.redraw(); return []; }
  const loosening = planned.filter((item) => configKeyFacts(item.key).loosens?.(item.target.current, item.value));
  if (loosening.length > 0) {
    const asked = await host.host.confirm({
      title: 'Loosen a protection?',
      body: loosening.map((item) => `${item.target.label} goes from ${formatTargetWords(item.target, item.target.current)} to ${formatTargetWords(item.target, item.value)}: it would ${configKeyFacts(item.key).loosening ?? 'loosen a protection'}.`).join(' '),
      confirmLabel: 'Change it',
    });
    if (!asked) return refuseAll('the change was not confirmed, so every setting stays as it was.');
  }
  host.setMessage(`Changing ${planned.map((item) => item.target.label).join(', ')}…`);
  host.redraw();
  const written: typeof planned = [];
  const run = (id: 'settings.set' | 'settings.reset', item: (typeof planned)[number], value?: unknown) => runDaemonCapability(id, {
    key: item.key,
    program: item.target.owner === 'daemon' ? host.own : host.viewed,
    ...(id === 'settings.set' ? { value: valueText(item.key, value) } : {}),
  }, host.context as never, host.binding);
  for (const item of planned) {
    try {
      const answer = await run('settings.set', item, item.value);
      if ((answer.data ?? {})['pending'] === true) throw new Error(`${item.target.label} waits for the owner's approval, and a choice is made whole or not at all`);
      written.push(item);
    } catch (error) {
      const notBack: string[] = [];
      for (const done of [...written].reverse()) {
        try {
          if (isSecretConfigKey(done.key)) throw new Error('a stored secret cannot be read back');
          if (done.target.current === undefined) await run('settings.reset', done);
          else await run('settings.set', done, done.target.current);
        } catch (backError) { notBack.push(`${done.target.label} (${reasonOf(backError)})`); }
      }
      host.readValues();
      const putBack = written.length === 0 ? '' : notBack.length === 0
        ? ` The ${written.length === 1 ? 'one' : `${written.length}`} already written ${written.length === 1 ? 'was' : 'were'} put back.`
        : ` These could not be put back and hold the new value: ${notBack.join('; ')}.`;
      const result = refuseAll(`${item.target.label} was refused (${reasonOf(error).replace(/[.\s]+$/, '')}).${putBack}`);
      if (notBack.length > 0) { host.setMessage(`Not all put back: ${item.target.label} was refused (${reasonOf(error).replace(/[.\s]+$/, '')}).${putBack}`); host.redraw(); }
      return result;
    }
  }
  host.setMessage(`${planned.map((item) => `${item.target.label} is now ${isSecretConfigKey(item.key) ? 'stored in the secret store (hidden)' : formatTargetWords(item.target, item.value)}`).join('; ')}.`);
  host.readValues();
  host.redraw();
  return [];
}

/** A feature on or off: the single settings write of its switch. */
export async function setFeatureEnabled(host: SettingsWriterHost, flag: ScreenFlag, on: boolean, entry?: ScreenEntry): Promise<void> {
  if (isFeatureValueEnabled(flag.feature, entry?.currentValue ?? host.valueOf(flag.feature.enablement.key)) === on) return;
  const write = featureEnablementWrite(flag.feature.id, on);
  if (!write) { host.setMessage(`${flag.feature.name} has no off position: its own settings govern it.`); host.redraw(); return; }
  const setting = entry?.setting ?? host.settingOf(write.key);
  if (!setting) return;
  const target: WriteTarget = {
    key: write.key,
    label: flag.feature.name,
    setting,
    owner: isDaemonOwnedConfigKey(write.key) ? 'daemon' : 'program',
    current: entry?.currentValue ?? host.valueOf(write.key),
    entry,
  };
  const done = await writeSetting(host, target, write.value);
  const currentMessage = host.getMessage();
  if (done && flag.feature.restartRequired && currentMessage) {
    host.setMessage(`${currentMessage} It takes effect the next time ${programName(host.viewed)} starts.`);
    host.redraw();
  }
}

export async function resetManySettings(host: SettingsWriterHost, subject: string, entries: readonly ScreenEntry[]): Promise<void> {
  const seen = new Set<string>();
  const changed = entries.filter((entry) => {
    if (entry.cards || entry.isDefault || seen.has(entry.setting.key)) return false;
    seen.add(entry.setting.key);
    return host.refusal(entry) === undefined;
  });
  if (changed.length === 0) { host.setMessage(`Every setting in ${subject} is already its default.`); host.redraw(); return; }
  const asked = await host.host.confirm({
    title: `Put ${changed.length} setting${changed.length === 1 ? '' : 's'} back to the default?`,
    body: `Every setting in ${subject} that is not its default goes back to it: ${changed.slice(0, 6).map((entry) => getSettingLabel(entry)).join(', ')}${changed.length > 6 ? ', ...' : ''}. Each can be changed again afterwards.`,
    confirmLabel: 'Put them back',
  });
  if (!asked) { host.setMessage(`Not changed: the settings in ${subject} stay as they are.`); host.redraw(); return; }
  const failed: string[] = [];
  const pending: string[] = [];
  let done = 0;
  for (const entry of changed) {
    const program = entry.owner === 'daemon' ? host.own : host.viewed;
    try {
      const answer = await runDaemonCapability('settings.reset', { key: entry.setting.key, program }, host.context as never, host.binding);
      if ((answer.data ?? {})['pending'] === true) {
        pending.push(getSettingLabel(entry));
      } else {
        done += 1;
      }
    } catch (error) {
      failed.push(`${getSettingLabel(entry)} (${reasonOf(error)})`);
    }
  }
  const parts: string[] = [];
  if (done > 0 || pending.length === 0) {
    parts.push(`Put ${done} setting${done === 1 ? '' : 's'} back to the default.`);
  }
  if (pending.length > 0) {
    parts.push(`Put ${pending.length} setting${pending.length === 1 ? '' : 's'} to the owner for approval (${pending.slice(0, 4).join('; ')}${pending.length > 4 ? '; ...' : ''}); ${pending.length === 1 ? 'it changes' : 'they change'} once approved.`);
  }
  if (failed.length > 0) {
    parts.push(`Not put back, and kept as they were: ${failed.slice(0, 4).join('; ')}${failed.length > 4 ? '; ...' : ''}.`);
  }
  host.setMessage(parts.join(' '));
  host.readValues();
  host.redraw();
}

export async function setMcpTrust(host: SettingsWriterHost, server: McpEntry, mode: McpEntry['trustMode']): Promise<void> {
  if (mode === 'allow-all' && server.trustMode !== 'allow-all') {
    const asked = await host.host.confirm({
      title: `Stop holding ${server.name} to its limits?`,
      body: `Now ${server.name} ${mcpTrustWords(server.trustMode)}. After this every call it makes goes on as your permission mode allows, inside or outside its folders and sites.`,
      confirmLabel: 'Do not hold it to its limits',
    });
    if (!asked) { host.setMessage(`Not changed: ${server.name} still ${mcpTrustWords(server.trustMode)}.`); host.redraw(); return; }
  }
  const outcome = await host.host.runCapability('mcp.trust', { server: server.name, mode });
  host.setMessage(outcome.ok
    ? [`${server.name} now ${mcpTrustWords(mode)} (before, it ${mcpTrustWords(server.trustMode)}; choose that level again to put it back).`, ...outcome.lines].join(' ')
    : `Not changed: ${asSentence(outcome.reason)}`);
  host.readLocalLists();
  host.redraw();
}

export async function runMcpToolRule(host: SettingsWriterHost, server: McpEntry, capability: string): Promise<void> {
  const values = await host.host.openForm(capability, { server: server.name }, { title: 'Settings', given: ['server'], display: { server: server.name } });
  if (!values) return;
  const outcome = await host.host.runCapability(capability, values);
  host.setMessage(outcome.ok ? outcome.lines.join(' ') || 'Done.' : `Not changed: ${asSentence(outcome.reason)}`);
  host.readLocalLists();
  host.redraw();
}

/** Enter on an active sign-in signs out of it, for every program; how to sign in again is said. */
export async function signOutSubscription(host: SettingsWriterHost, entry: SubscriptionEntry): Promise<void> {
  if (entry.state !== 'active' && entry.state !== 'pending') {
    host.setMessage(`${entry.provider} is not signed in: sign in in Models and providers.`);
    host.redraw();
    return;
  }
  const asked = await host.host.confirm({
    title: `Sign out of ${entry.provider}?`,
    body: `${entry.provider} is signed out for every program. It cannot be put back from here: only signing in again brings it back (Models and providers, Providers, ${entry.provider}).`,
    confirmLabel: 'Sign out',
  });
  if (!asked) {
    host.setMessage(`Not signed out: ${entry.provider} stays ${entry.state === 'pending' ? 'as it is (its sign-in is still waiting to finish)' : 'signed in'}.`);
    host.redraw();
    return;
  }
  const outcome = await host.host.runCapability('provider.sign-out', { provider: entry.provider });
  host.setMessage(outcome.ok
    ? [...outcome.lines, `To sign in again: Models and providers, Providers, ${entry.provider}.`].join(' ')
    : `Not signed out: ${asSentence(outcome.reason)}`);
  host.readLocalLists();
  host.redraw();
}
