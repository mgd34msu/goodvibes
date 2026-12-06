/** Pinned built-in membership with explicit account/authority admission. */
import type { OwnedInboxSource, ProviderStatus } from '@goodvibes/engine/platform/platform/intake';
import { createMultiOwnerDaemonInboxFactory, type DaemonInboxSourceFactory } from './multiowner-inbox-composition.js';
import { createSlackDaemonInboxSourceFactory, type SlackDaemonInboxOptions, type SlackDaemonInboxSourceFactories } from './slack-inbox-composition.js';
import { createEmailDaemonInboxSourceFactory, type EmailDaemonInboxOptions, type EmailDaemonInboxSourceFactories } from './email-inbox-composition.js';
import { createConfiguredDiscordDaemonInboxSourceFactory, createDiscordDaemonInboxSourceFactory, type DiscordDaemonInboxOptions, type DiscordDaemonInboxSourceFactories } from './discord-inbox-composition.js';
import type { DaemonInboxFactory } from './daemon-handler-composition.js';
import { configReaderWithOrigins, createSurfaceEmailInboxConfigReader } from '@goodvibes/engine/platform/platform/email';
import { createConfiguredHostedInboxSourceFactory, createReacquiringDaemonInboxSourceFactory } from './configured-inbox-accounts.js';

/** Original254699bf inbox/index.ts registers precisely these three providers. */
export const BUILTIN_DAEMON_INBOX_PROVIDERS = ['slack', 'discord', 'email'] as const;
type Provider = typeof BUILTIN_DAEMON_INBOX_PROVIDERS[number];
export interface ProductionDaemonInboxOptions {
  /** Established trusted-local services and expected account, never message/config-derived authority. */
  readonly slack?: SlackDaemonInboxOptions;
  readonly discord?: DiscordDaemonInboxOptions;
  readonly email?: EmailDaemonInboxOptions;
}

const fields: Record<Provider, readonly string[]> = {
  slack: ['surfaces.slack.botToken'],
  discord: ['surfaces.discord.botToken'],
  email: ['surfaces.email.password', 'surfaces.email.imap.host', 'surfaces.email.host',
    'surfaces.email.user', 'surfaces.email.imap.user', 'surfaces.email.imap.password'],
};

const PROVIDER_NAMES: Record<Provider, string> = { slack: 'Slack', discord: 'Discord', email: 'Mail' };

/**
 * No source or provider network request is made while determining absence.
 * A set-up that is only partly there (a stored password and nothing else, an
 * account switched on that this daemon cannot read) is a mailbox that is not
 * set up: the answer says what is there and what is missing, and the daemon
 * starts. Only an unreadable configuration or secret store refuses.
 */
function unconfiguredReason(provider: Provider, context: Parameters<DaemonInboxFactory>[0]): string | undefined {
  const prefix = `surfaces.${provider}`;
  const quarantine = context.configManager.getIngestionQuarantine?.();
  if (!quarantine || quarantine.some(entry => entry.key === '(whole file)'
    || entry.key === 'surfaces' || entry.key === prefix || entry.key.startsWith(`${prefix}.`))) {
    throw new Error('Inbox configuration admission is unavailable');
  }
  const config: { get(key: string): unknown } = context.configManager;
  const name = PROVIDER_NAMES[provider];
  const switchedOn = provider !== 'email' && config.get(`surfaces.${provider}.enabled`) === true;
  const stored: string[] = [];
  for (const field of fields[provider]) {
    const setting = config.get(field);
    const presence = context.credentials.inspectConfigSecret?.(field);
    if (presence === undefined || presence === 'unavailable') throw new Error('Inbox credential admission is unavailable');
    if ((typeof setting === 'string' && setting.trim()) || presence === 'present') stored.push(field);
  }
  if (!switchedOn && stored.length === 0) return undefined;
  const what = stored.length === 0 ? 'it is switched on' : `${stored.join(', ')} ${stored.length === 1 ? 'is' : 'are'} stored`;
  return `${name} is not set up: ${what}, but the account is not complete or not switched on, so no messages are read. Finish it in Settings, Channels & Mail, or remove what is stored.`;
}

/**
 * Absence is a fenced state, not a fake adapter, empty successful poll or
 * stored feed. It is established when the source is built and again on the
 * first read after an invalidation notice; reads in between compare the
 * notice counter only, so listing the inbox reads no secret store to say
 * "not configured".
 */
function unconfiguredSource(provider: Provider): DaemonInboxSourceFactory {
  return async (context, _routing, controls): Promise<OwnedInboxSource> => {
    if (!controls.onAccountInvalidation) throw new Error('Production inbox admission requires config and credential invalidation');
    let generation = 0;
    let established = -1;
    let closed = false;
    let notSetUp: string | undefined;
    const unsubscribe = controls.onAccountInvalidation(() => { generation++; });
    const active = new Set<Promise<void>>();
    const assertCurrent = () => {
      if (closed) throw new Error('Inbox source is retired');
    };
    /** Read absence once per invalidation notice; a part-made set-up is said on the status, never served as mail. */
    const establish = () => {
      assertCurrent();
      if (established === generation) return;
      const captured = generation;
      const reason = unconfiguredReason(provider, context);
      if (captured !== generation) throw new Error('Inbox configuration changed during admission');
      notSetUp = reason;
      established = captured;
    };
    try { establish(); } catch (error) { unsubscribe(); throw error; }
    const status: ProviderStatus = { id: provider, state: 'unavailable', configured: false, itemCount: 0,
      // No provider poll or sync receipt is claimed by an absence check.
      polled: false };
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (!closing) { closed = true; unsubscribe(); closing = Promise.all([...active]).then(() => {}); }
      return closing;
    };
    return {
      providerIds: [provider], ready: Promise.resolve(), close, unregister() { void close(); },
      async acquireRead() {
        establish();
        let release!: () => void;
        const held = new Promise<void>(done => { release = done; }); active.add(held);
        let released = false;
        const retire = () => { if (!released) { released = true; active.delete(held); release(); } };
        const captured = generation;
        const current = () => {
          assertCurrent();
          if (released || captured !== generation) throw new Error('Inbox read is retired or configuration changed');
        };
        return { providerIds: [provider], release: retire, assertCurrent: current,
          async validate() { current(); },
          sources: {
            store: { listItems: () => [], countItems: () => 0, countItemsByProvider: () => new Map(),
              maxSequence: () => 0 },
            poller: { snapshotStatuses: selected => !selected || selected.includes(provider)
              ? [{ ...status, ...(notSetUp ? { error: notSetUp } : {}) }] : [],
              isProviderRunning: () => false },
          },
        };
      },
    };
  };
}

/** One canonical registration; no inferred grants, historical-DM discovery claims or missing-provider omission. */
export function createProductionDaemonInboxFactory(options: ProductionDaemonInboxOptions = {},
  factories: { readonly slack?: SlackDaemonInboxSourceFactories; readonly email?: EmailDaemonInboxSourceFactories; readonly discord?: DiscordDaemonInboxSourceFactories } = {},
  discordScreening?: DiscordDaemonInboxOptions['screening'],
): DaemonInboxFactory {
  const configuredDiscord = discordScreening ? createConfiguredDiscordDaemonInboxSourceFactory(discordScreening, factories.discord) : undefined;
  const absentDiscord = unconfiguredSource('discord');
  const nativeSources: Record<Provider, DaemonInboxSourceFactory> = {
    slack: createConfiguredHostedInboxSourceFactory('slack', factories),
    discord: createConfiguredHostedInboxSourceFactory('discord', factories),
    email: createConfiguredHostedInboxSourceFactory('email', factories),
  };
  const configuredOrAbsent = (provider: Provider): DaemonInboxSourceFactory => {
    const absent = unconfiguredSource(provider);
    return createReacquiringDaemonInboxSourceFactory(provider, (context, routing, controls) => {
      const reader: { get(key: string): unknown } = context.configManager;
      const enabled = provider === 'email' ? createSurfaceEmailInboxConfigReader(configReaderWithOrigins(context.configManager))('email.enabled') === true
        : reader.get(`surfaces.${provider}.enabled`) === true;
      const native = nativeSources[provider];
      return (enabled && controls.acquireHostedScreening ? native : absent)(context, routing, controls);
    });
  };
  return createMultiOwnerDaemonInboxFactory([
    options.slack ? createSlackDaemonInboxSourceFactory(options.slack, factories.slack) : configuredOrAbsent('slack'),
    options.discord ? createDiscordDaemonInboxSourceFactory(options.discord, factories.discord)
      : (context, routing, controls) => (configuredDiscord && context.configManager.get('surfaces.discord.enabled') === true
        ? configuredDiscord : controls.acquireHostedScreening ? configuredOrAbsent('discord') : absentDiscord)(context, routing, controls),
    options.email ? createEmailDaemonInboxSourceFactory(options.email, factories.email) : configuredOrAbsent('email'),
  ]);
}
