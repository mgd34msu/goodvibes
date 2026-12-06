import { refusal } from '@goodvibes/engine/errors';
import { summarizeError } from '../../utils/index.js';
import { DiscordIntegration, SlackIntegration } from '../../integrations/index.js';
import type { ProviderRuntimeSurface } from '../provider-runtime.js';
import { describeActorAdmission, type ChannelPolicyManager } from '../policy-manager.js';
import type {
  ChannelAccountLifecycleAction,
  ChannelAccountLifecycleResult,
  ChannelAccountRecord,
  ChannelActorAuthorizationRequest,
  ChannelActorAuthorizationResult,
  ChannelSurface,
} from '../types.js';
import { CHANNEL_SETUP_VERSION, configSectionForSurface, type BuiltinChannelRuntimeDeps } from './shared.js';
import { probeBuiltinCredentials } from './credential-probe.js';
import {
  readSecretScope,
  readString,
  readStringList,
} from './parsing.js';
import {
  asProviderRuntimeSurface,
  providerEnvBacked,
} from './surfaces.js';
import { clearSurfaceSecret, storeSurfaceSecret } from './surface-secrets.js';
import { getBuiltinSetupSchema } from './setup-schema.js';
import { displaySettingValue } from '../../config/config-key-facts.js';

// What each action does to credentials is CHANNEL_ACCOUNT_ACTION_EFFECTS in account-action-effects.ts,
// beside this switch: a new action, or a new name for one, needs its entry there before it compiles.

interface BuiltinAccountActionContext {
  readonly deps: BuiltinChannelRuntimeDeps;
  /**
   * Re-arm Telegram receiving (stop, re-read settings and credentials, start)
   * and answer what it is doing now. Absent when the host keeps no Telegram
   * ingress on this node.
   */
  readonly restartTelegramIngress?: (() => Promise<{ readonly kind: string; readonly reason: string } | null>) | undefined;
  readonly buildAccount: (surface: ChannelSurface) => Promise<ChannelAccountRecord>;
  readonly resolveAccount: (surface: ChannelSurface, accountId: string) => Promise<ChannelAccountRecord | null>;
}

interface BuiltinActorAuthorizationContext extends BuiltinAccountActionContext {
  readonly channelPolicy: Pick<ChannelPolicyManager, 'start' | 'getPolicy'>;
}

/**
 * Start (or restart) Telegram receiving and answer from the receiver's own
 * status. `switchedOn` is the setting this start just switched on, named in
 * the message; undefined when Telegram was already on.
 */
function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46 /* '.' */) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

async function startTelegramIngress(
  context: BuiltinAccountActionContext,
  restart: NonNullable<BuiltinAccountActionContext['restartTelegramIngress']>,
  switchedOn: string | undefined,
): Promise<Pick<ChannelAccountLifecycleResult, 'ok' | 'account' | 'state' | 'authState' | 'message' | 'metadata'>> {
  const status = await restart();
  const refreshed = await context.buildAccount('telegram');
  // Restarted means receiving, or failing on a backoff that recovers by itself. A blocked
  // receiver (cursor review, another receiver, undeliverable webhook) needs the owner first.
  const restarted = status !== null && (status.kind === 'receiving' || status.kind === 'retrying');
  const verb = switchedOn === undefined ? 'restarted' : 'started';
  const message = status === null
    ? 'Telegram receiving is not available on this node: the host keeps no cursor storage for it.'
    : status.kind === 'receiving' ? `Telegram receiving ${verb}: ${status.reason}`
      : status.kind === 'retrying' ? `Telegram receiving ${verb} but is not receiving yet; it retries by itself: ${status.reason}`
        : status.kind === 'blocked' ? `Telegram is not receiving: ${stripTrailingDots(status.reason.trim())}. Clear that, then start Telegram again.`
          : `Telegram receiving did not start: ${status.reason}`;
  return {
    ok: restarted,
    account: refreshed,
    state: refreshed.state,
    authState: refreshed.authState,
    message: switchedOn === undefined ? message : `Telegram is switched on (${switchedOn}). ${message}`,
    metadata: { ingress: status, ...(switchedOn === undefined ? {} : { enabled: refreshed.enabled, switchedOn: true }) },
  };
}

export async function runBuiltinAccountAction(
  context: BuiltinAccountActionContext,
  surface: ChannelSurface,
  action: ChannelAccountLifecycleAction,
  accountId?: string,
  input?: Record<string, unknown>,
): Promise<ChannelAccountLifecycleResult> {
  const account = accountId ? await context.resolveAccount(surface, accountId) : await context.buildAccount(surface);
  const resultAccountId = accountId ?? account?.accountId ?? account?.id;
  const base = {
    surface,
    ...(resultAccountId ? { accountId: resultAccountId } : {}),
    action,
    ...(account ? { state: account.state, authState: account.authState } : {}),
    account,
  };
  if (!account) {
    return {
      ...base,
      ok: false,
      message: 'No matching channel account was found.',
      metadata: { requestedAccountId: accountId ?? null },
    };
  }
  const providerSurface = asProviderRuntimeSurface(surface);

  switch (action) {
    case 'inspect':
      return {
        ...base,
        ok: true,
        message: 'Account posture inspected.',
        metadata: {},
      };
    case 'retest': {
      const probe = await probeBuiltinCredentials(context.deps, surface);
      // A credential the provider accepted completes this surface's setup.
      if (probe.ok && probe.probed) recordCompletedSetup(context.deps, surface);
      return {
        ...base,
        ok: probe.ok,
        message: probe.reason,
        metadata: { probed: probe.probed, ...(probe.identity ? { identity: probe.identity } : {}), configured: account.configured },
      };
    }
    case 'setup':
      if (providerSurface) {
        return completedSetup(context.deps, surface, await runProviderSetupAction(context, providerSurface, action, base, account, input));
      }
      return {
        ...base,
        ok: account.configured,
        login: account.configured
          ? { kind: 'none' }
          : {
              kind: 'manual',
              instructions: 'Configure this built-in surface through GoodVibes config or the service registry.',
            },
        message: account.configured
          ? 'Account is already configured.'
          : 'This built-in surface is config-backed; interactive setup is not available for it.',
        metadata: { configBacked: true },
      };
    case 'connect':
    case 'login':
      if (providerSurface) {
        return completedSetup(context.deps, surface, await runProviderSetupAction(context, providerSurface, action, base, account, input));
      }
      return {
        ...base,
        ok: account.linked,
        login: account.linked
          ? { kind: 'none' }
          : {
              kind: 'manual',
              instructions: 'Add the required credential sources in GoodVibes config, environment, or service registry.',
            },
        message: account.linked
          ? 'Account is already linked.'
          : 'No mutable OAuth/QR login flow is available for this config-backed built-in surface.',
        metadata: { configBacked: true },
      };
    case 'wait_login':
      // Built-in surfaces log in with stored credentials or a browser install
      // link, never a QR scan, so there is nothing to wait for.
      return {
        ...base,
        ok: false,
        login: { kind: 'none' },
        message: 'Built-in surfaces have no QR login to wait for. Run setup or login to store credentials, then retest.',
        metadata: { pending: false },
      };
    case 'start':
      if (!account.enabled && surface !== 'tui' && surface !== 'web') {
        // Starting a switched-off surface switches it on, the same owner-level
        // write setup performs; the surface's own settings watcher then starts
        // its receiving path.
        setSurfaceEnabled(context.deps, surface, true);
        const section = `surfaces.${configSectionForSurface(surface)}.enabled`;
        // Telegram's receiver is started here and its own status is the answer,
        // as a start of an already switched-on Telegram answers.
        if (surface === 'telegram' && context.restartTelegramIngress && (await context.buildAccount(surface)).enabled) {
          return { ...base, ...(await startTelegramIngress(context, context.restartTelegramIngress, section)) };
        }
        // The provider's own start is awaited and its answer is the receipt:
        // switched on is not receiving until the connection says so.
        const started = providerSurface && context.deps.providerRuntime
          ? await context.deps.providerRuntime.start(providerSurface)
          : undefined;
        const refreshed = await context.buildAccount(surface);
        const ok = refreshed.enabled && (started === undefined || started.ok);
        return {
          ...base,
          ok,
          account: refreshed,
          state: refreshed.state,
          authState: refreshed.authState,
          message: !refreshed.enabled
            ? `${refreshed.label} stays off: its switch was set, but an environment setting turns it off. Remove that setting and start again.`
            : started === undefined
              ? `${refreshed.label} is switched on (${section}); it starts receiving and sending now.`
              : started.ok
                ? `${refreshed.label} is switched on (${section}) and its connection started: ${started.message}`
                : `${refreshed.label} is switched on (${section}), but its connection did not start: ${started.message}`,
          ...(refreshed.enabled && started !== undefined && !started.ok ? {
            refusal: refusal({
              code: 'CHANNEL_START_FAILED',
              state: `${refreshed.label} is switched on but not receiving`,
              reason: started.status.lastError ?? started.message,
              next: [`Fix the ${refreshed.label} credential or connection, then start it again.`],
            }),
          } : {}),
          metadata: { enabled: refreshed.enabled, switchedOn: true, ...(started ? { running: started.status.running } : {}) },
        };
      }
      if (surface === 'telegram' && account.enabled && context.restartTelegramIngress) {
        return { ...base, ...(await startTelegramIngress(context, context.restartTelegramIngress, undefined)) };
      }
      if (providerSurface && context.deps.providerRuntime) {
        const runtimeResult = await context.deps.providerRuntime.start(providerSurface);
        const refreshed = await context.buildAccount(surface);
        return {
          ...base,
          ok: runtimeResult.ok,
          account: refreshed,
          state: refreshed.state,
          authState: refreshed.authState,
          message: runtimeResult.message,
          metadata: { providerRuntime: runtimeResult.status },
        };
      }
      return {
        ...base,
        ok: account.enabled,
        message: account.enabled
          ? 'Surface is switched on; it receives through its webhook and sends on demand, so there is nothing to restart.'
          : 'The web control plane is switched on by web.enabled in the daemon settings; start does not change it.',
        metadata: { enabled: account.enabled },
      };
    case 'stop': {
      if (providerSurface && context.deps.providerRuntime && account.enabled) {
        const runtimeResult = context.deps.providerRuntime.stop(providerSurface);
        const refreshed = await context.buildAccount(surface);
        return {
          ...base,
          ok: runtimeResult.ok,
          account: refreshed,
          state: refreshed.state,
          authState: refreshed.authState,
          message: runtimeResult.message,
          metadata: { providerRuntime: runtimeResult.status },
        };
      }
      if (!account.enabled || surface === 'tui' || surface === 'web') {
        return {
          ...base,
          ok: !account.enabled,
          message: account.enabled ? 'This surface is served by the daemon itself and cannot be stopped on its own.' : 'Surface is already switched off.',
          metadata: { enabled: account.enabled },
        };
      }
      setSurfaceEnabled(context.deps, surface, false);
      const refreshed = await context.buildAccount(surface);
      return {
        ...base,
        ok: !refreshed.enabled,
        account: refreshed,
        state: refreshed.state,
        authState: refreshed.authState,
        message: refreshed.enabled
          ? `${refreshed.label} stays on: its switch was cleared, but an environment setting turns it on. Remove that setting and stop again.`
          : `${refreshed.label} is switched off (surfaces.${configSectionForSurface(surface)}.enabled); it no longer receives or sends.`,
        metadata: { enabled: refreshed.enabled, switchedOff: true },
      };
    }
    case 'disconnect':
    case 'logout':
      if (providerSurface) {
        return runProviderLogoutAction(context, providerSurface, action, base, account, input);
      }
      return {
        ...base,
        ok: !account.linked,
        message: account.linked
          ? 'This built-in surface is config-backed; credentials were not removed by the runtime.'
          : 'Account is already unlinked.',
        metadata: { configBacked: true, linked: account.linked },
      };
  }
}

export async function authorizeBuiltinActorAction(
  context: BuiltinActorAuthorizationContext,
  surface: ChannelSurface,
  request: ChannelActorAuthorizationRequest,
): Promise<ChannelActorAuthorizationResult> {
  const account = request.accountId ? await context.resolveAccount(surface, request.accountId) : await context.buildAccount(surface);
  const requestedAction = request.actionId.trim().toLowerCase();
  const matchingAction = account?.actions.find((entry) => entry.id === requestedAction || entry.kind === requestedAction);
  // An action name this surface does not have is refused, not defaulted to the
  // account's state: otherwise any made-up name is "allowed" on an enabled account.
  const actionAvailable = matchingAction?.available ?? false;
  // The actor is judged by the rule ingress applies to a sender
  // (describeActorAdmission in policy-manager.ts), so the two cannot disagree
  // about what an empty user list means.
  await context.channelPolicy.start();
  const admission = describeActorAdmission(context.channelPolicy.getPolicy(surface), request.actorId);
  const actorAllowed = admission.admitted;
  const allowed = Boolean(account?.enabled && actionAvailable && actorAllowed);
  return {
    allowed,
    reason: allowed
      ? 'Account is enabled, the requested action is available, and the actor passes the channel allowlist.'
      : !account
        ? 'No matching channel account was found.'
        : matchingAction === undefined
          ? `Unknown action '${request.actionId}' for this surface; known actions: ${account.actions.map((entry) => entry.id).join(', ')}.`
          : !account.enabled
            ? 'The account is disabled; enable the surface before this action.'
            : !actionAvailable
              ? `The action '${matchingAction.id}' is unavailable until the surface is configured.`
              : admission.reason,
    account,
    actionAvailable,
    metadata: {
      actorEvaluated: true,
      actorAllowlisted: actorAllowed,
      actorRule: admission.reason,
      actorId: request.actorId ?? null,
      actionId: request.actionId,
      target: request.target?.sessionTarget ?? request.target?.to ?? null,
    },
  };
}

async function runProviderSetupAction(
  context: BuiltinAccountActionContext,
  surface: ProviderRuntimeSurface,
  action: ChannelAccountLifecycleAction,
  base: Omit<ChannelAccountLifecycleResult, 'ok' | 'metadata'>,
  account: ChannelAccountRecord,
  input?: Record<string, unknown>,
): Promise<ChannelAccountLifecycleResult> {
  if (surface === 'slack') {
    const secretScope = readSecretScope(input?.secretScope);
    const directBotToken = readString(input?.botToken);
    const directSigningSecret = readString(input?.signingSecret);
    const directAppToken = readString(input?.appToken);
    const defaultChannel = readString(input?.defaultChannel);
    const workspaceId = readString(input?.workspaceId);
    if (directBotToken) await storeSurfaceSecret(context.deps, 'slack', 'primary', directBotToken, secretScope);
    if (directSigningSecret) await storeSurfaceSecret(context.deps, 'slack', 'signingSecret', directSigningSecret, secretScope);
    if (directAppToken) await storeSurfaceSecret(context.deps, 'slack', 'appToken', directAppToken, secretScope);
    if (defaultChannel) context.deps.configManager.set('surfaces.slack.defaultChannel', defaultChannel);
    if (workspaceId) context.deps.configManager.set('surfaces.slack.workspaceId', workspaceId);
    const hasDirectSlackSecret = Boolean(directBotToken || directSigningSecret || directAppToken);
    if (hasDirectSlackSecret || defaultChannel || workspaceId) {
      // Enabled only when a credential that resolves exists (just stored, or
      // already linked), never for metadata alone or unreadable stored secrets.
      const preliminary = await context.buildAccount('slack');
      const unreadable = storedButUnreadable(preliminary, [
        ...(directBotToken ? ['primary'] : []),
        ...(directSigningSecret ? ['signingSecret'] : []),
        ...(directAppToken ? ['appToken'] : []),
      ]);
      const configured = Boolean(hasDirectSlackSecret || account.secrets.some((entry) => entry.configured && entry.resolved !== false));
      if (configured && unreadable.length === 0) {
        context.deps.configManager.set('surfaces.slack.enabled', true);
      }
      const refreshed = configured && unreadable.length === 0 ? await context.buildAccount('slack') : preliminary;
      const savedMetadata = [
        ...(defaultChannel ? ['default channel'] : []),
        ...(workspaceId ? ['workspace id'] : []),
      ].join(' and ');
      return {
        ...base,
        ok: configured && unreadable.length === 0,
        account: refreshed,
        state: refreshed.state,
        authState: refreshed.authState,
        login: { kind: 'none' },
        message: unreadable.length > 0
          ? unreadableMessage('Slack', unreadable)
          : configured
            ? 'Slack configuration stored.'
            : `Saved the Slack ${savedMetadata}; Slack is not enabled: no credential is stored. Provide botToken, appToken, or signingSecret to enable it.`,
        // What was saved is part of the answer: a setup that stored metadata
        // but could not enable Slack did change something.
        ...(!configured && unreadable.length === 0 ? {
          refusal: refusal({
            code: 'CHANNEL_NOT_ENABLED',
            state: `saved the Slack ${savedMetadata}; Slack is not enabled`,
            reason: 'No Slack credential is stored, so Slack was not enabled.',
            next: ['Run setup again with botToken, appToken, or signingSecret.'],
          }),
        } : {}),
        metadata: {
          storedSecretFields: [
            ...(directBotToken ? ['botToken'] : []),
            ...(directSigningSecret ? ['signingSecret'] : []),
            ...(directAppToken ? ['appToken'] : []),
          ],
          defaultChannel: defaultChannel ?? null,
          workspaceId: workspaceId ?? null,
        },
      };
    }

    const clientId = readString(input?.clientId) ?? process.env.SLACK_CLIENT_ID;
    const clientSecret = readString(input?.clientSecret) ?? process.env.SLACK_CLIENT_SECRET;
    const code = readString(input?.code);
    const redirectUri = readString(input?.redirectUri);
    if (code && clientId && clientSecret) {
      const exchange = await new SlackIntegration().exchangeOAuthCode({ clientId, clientSecret, code, ...(redirectUri ? { redirectUri } : {}) });
      if (exchange.ok && exchange.access_token) {
        await storeSurfaceSecret(context.deps, 'slack', 'primary', exchange.access_token, secretScope);
        context.deps.configManager.set('surfaces.slack.enabled', true);
        if (exchange.team?.id) context.deps.configManager.set('surfaces.slack.workspaceId', exchange.team.id);
        const refreshed = await context.buildAccount('slack');
        return {
          ...base,
          ok: true,
          account: refreshed,
          state: refreshed.state,
          authState: refreshed.authState,
          login: { kind: 'none' },
          message: 'Slack OAuth code exchanged and bot token stored in the GoodVibes secret store.',
          metadata: { oauth: true, team: exchange.team ?? null },
        };
      }
      return {
        ...base,
        ok: false,
        login: { kind: 'none' },
        message: `Slack OAuth exchange failed: ${exchange.error ?? 'unknown error'}`,
        metadata: { oauth: true, exchange },
      };
    }
    if (clientId) {
      return {
        ...base,
        ok: true,
        login: {
          kind: 'browser',
          url: SlackIntegration.buildOAuthAuthorizeUrl({
            clientId,
            redirectUri,
            scopes: readStringList(input?.scopes) ?? ['commands', 'chat:write', 'channels:read', 'groups:read', 'im:read', 'mpim:read', 'users:read'],
            state: readString(input?.state),
            teamId: readString(input?.teamId),
          }),
          instructions: 'Open this Slack install URL, approve the app, then rerun login with the returned code plus clientSecret.',
        },
        message: 'Slack OAuth install URL generated.',
        metadata: { oauth: true, requiresCodeExchange: true },
      };
    }

    return {
      ...base,
      ok: account.linked,
      login: account.linked
        ? { kind: 'none' }
        : {
            kind: 'manual',
            instructions: 'Provide botToken, signingSecret or appToken to store credentials, or clientId to generate the Slack install URL.',
          },
      message: account.linked
        ? 'Slack is already linked.'
        : 'Slack setup needs botToken, signingSecret, appToken or clientId; none was provided.',
      metadata: { providerNative: true, action },
    };
  }

  if (surface === 'discord') {
    const botToken = readString(input?.botToken);
    if (botToken) {
      await storeSurfaceSecret(context.deps, 'discord', 'primary', botToken, readSecretScope(input?.secretScope));
    }
    const configuredApplicationId = String(context.deps.configManager.get('surfaces.discord.applicationId') || '');
    const applicationId = (readString(input?.applicationId) ?? configuredApplicationId) || process.env.DISCORD_APPLICATION_ID;
    const guildId = readString(input?.guildId);
    if (readString(input?.applicationId)) context.deps.configManager.set('surfaces.discord.applicationId', readString(input?.applicationId)!);
    if (guildId) context.deps.configManager.set('surfaces.discord.guildId', guildId);
    if (readString(input?.defaultChannelId)) context.deps.configManager.set('surfaces.discord.defaultChannelId', readString(input?.defaultChannelId)!);
    const preliminary = await context.buildAccount('discord');
    const unreadable = storedButUnreadable(preliminary, botToken ? ['primary'] : []);
    if (botToken && unreadable.length === 0) {
      context.deps.configManager.set('surfaces.discord.enabled', true);
    }
    const refreshed = botToken && unreadable.length === 0 ? await context.buildAccount('discord') : preliminary;
    return {
      ...base,
      ok: Boolean(botToken || applicationId) && unreadable.length === 0,
      account: refreshed,
      state: refreshed.state,
      authState: refreshed.authState,
      login: applicationId
        ? {
            kind: 'browser',
            url: DiscordIntegration.buildOAuthAuthorizeUrl({
              clientId: applicationId,
              guildId,
              permissions: readString(input?.permissions) ?? '2048',
              scopes: readStringList(input?.scopes) ?? ['bot', 'applications.commands'],
              disableGuildSelect: typeof input?.disableGuildSelect === 'boolean' ? input.disableGuildSelect : undefined,
              state: readString(input?.state),
            }),
            instructions: 'Open this Discord install URL to add the bot and slash commands to a server.',
          }
        : { kind: 'manual', instructions: 'Provide applicationId and botToken to complete Discord setup.' },
      message: unreadable.length > 0
        ? unreadableMessage('Discord', unreadable)
        : botToken ? 'Discord bot token stored; delivery and the Discord connection read it from surfaces.discord.botToken.' : 'Discord install URL generated.',
      metadata: { oauth: true, applicationId: applicationId ?? null },
    };
  }

  if (surface === 'ntfy') {
    const topic = readString(input?.topic);
    const chatTopic = readString(input?.chatTopic);
    const agentTopic = readString(input?.agentTopic);
    const remoteTopic = readString(input?.remoteTopic);
    const token = readString(input?.token);
    const baseUrl = readString(input?.baseUrl);
    // Each topic name is a credential: stored in the secret store, its setting holds the reference.
    const topicScope = readSecretScope(input?.secretScope);
    if (topic) await storeSurfaceSecret(context.deps, 'ntfy', 'topic', topic, topicScope);
    if (chatTopic) await storeSurfaceSecret(context.deps, 'ntfy', 'chatTopic', chatTopic, topicScope);
    if (agentTopic) await storeSurfaceSecret(context.deps, 'ntfy', 'agentTopic', agentTopic, topicScope);
    if (remoteTopic) await storeSurfaceSecret(context.deps, 'ntfy', 'remoteTopic', remoteTopic, topicScope);
    // Store the new token before switching baseUrl so a secret-store failure never leaves baseUrl changed without its token.
    if (baseUrl && token && baseUrl !== context.deps.configManager.get('surfaces.ntfy.baseUrl')) context.deps.configManager.set('surfaces.ntfy.token', '');
    if (token) await storeSurfaceSecret(context.deps, 'ntfy', 'primary', token, readSecretScope(input?.secretScope));
    if (baseUrl) context.deps.configManager.set('surfaces.ntfy.baseUrl', baseUrl);
    const configured = Boolean(topic || chatTopic || agentTopic || remoteTopic || token || account.configured);
    const preliminary = await context.buildAccount('ntfy');
    const unreadable = storedButUnreadable(preliminary, [
      ...(token ? ['primary'] : []), ...(topic ? ['topic'] : []), ...(chatTopic ? ['chatTopic'] : []),
      ...(agentTopic ? ['agentTopic'] : []), ...(remoteTopic ? ['remoteTopic'] : []),
    ]);
    // A call that supplied nothing, or stored unreadable secrets, must not switch the surface on.
    if (configured && unreadable.length === 0) context.deps.configManager.set('surfaces.ntfy.enabled', true);
    const refreshed = configured && unreadable.length === 0 ? await context.buildAccount('ntfy') : preliminary;
    return {
      ...base,
      ok: configured && unreadable.length === 0,
      account: refreshed,
      state: refreshed.state,
      authState: refreshed.authState,
      login: { kind: 'none' },
      message: unreadable.length > 0
        ? unreadableMessage('ntfy', unreadable)
        : configured ? 'ntfy configuration stored.' : 'ntfy is config-backed; provide topics and optional token to configure it.',
      // The topics are credentials: what is stored is shown (the reference), never a name.
      metadata: {
        topic: displaySettingValue('surfaces.ntfy.topic', context.deps.configManager.get('surfaces.ntfy.topic')),
        chatTopic: displaySettingValue('surfaces.ntfy.chatTopic', context.deps.configManager.get('surfaces.ntfy.chatTopic')),
        agentTopic: displaySettingValue('surfaces.ntfy.agentTopic', context.deps.configManager.get('surfaces.ntfy.agentTopic')),
        remoteTopic: displaySettingValue('surfaces.ntfy.remoteTopic', context.deps.configManager.get('surfaces.ntfy.remoteTopic')),
      },
    };
  }

  return {
    ...base,
    ok: account.linked,
    login: { kind: 'manual', instructions: 'No provider-native setup flow is available for this surface.' },
    message: `${surface} provider setup is not supported.`,
    metadata: { providerNative: false, action },
  };
}

async function runProviderLogoutAction(
  context: BuiltinAccountActionContext,
  surface: ProviderRuntimeSurface,
  action: ChannelAccountLifecycleAction,
  base: Omit<ChannelAccountLifecycleResult, 'ok' | 'metadata'>,
  account: ChannelAccountRecord,
  input?: Record<string, unknown>,
): Promise<ChannelAccountLifecycleResult> {
  const confirmed = input?.confirm === true || input?.removeSecrets === true;
  if (!confirmed) {
    return {
      ...base,
      ok: false,
      message: 'Credential removal requires confirm:true or removeSecrets:true because environment-backed secrets cannot be restored by GoodVibes.',
      metadata: { requiresConfirmation: true, linked: account.linked },
    };
  }
  if (context.deps.providerRuntime) context.deps.providerRuntime.stop(surface);
  setSurfaceEnabled(context.deps, surface, false);
  // Every credential the setup schema declares for the surface, each removed
  // where setup stores it (its secret-store key and, when it has one, its setting).
  const removalErrors: string[] = [];
  for (const target of getBuiltinSetupSchema(surface).secretTargets) {
    try {
      await clearSurfaceSecret(context.deps, surface, target.id);
    } catch (error) {
      removalErrors.push(`${target.id}: ${summarizeError(error)}`);
    }
  }
  const refreshed = await context.buildAccount(surface);
  if (removalErrors.length > 0) {
    return {
      ...base,
      ok: false,
      account: refreshed,
      state: refreshed.state,
      authState: refreshed.authState,
      message: `${surface} was disabled, but some credentials could not be removed (${removalErrors.join('; ')}).`,
      metadata: { action, envBacked: providerEnvBacked(surface), removalErrors },
    };
  }
  return {
    ...base,
    ok: true,
    account: refreshed,
    state: refreshed.state,
    authState: refreshed.authState,
    message: `${surface} disabled and GoodVibes-managed credentials removed. Environment variables, if present, still take precedence.`,
    metadata: { action, envBacked: providerEnvBacked(surface) },
  };
}

/** Switch a surface on or off: the same `surfaces.<section>.enabled` setting setup writes. */
function setSurfaceEnabled(deps: BuiltinChannelRuntimeDeps, surface: Exclude<ChannelSurface, 'tui' | 'web'>, enabled: boolean): void {
  deps.configManager.set(`surfaces.${configSectionForSurface(surface)}.enabled` as const, enabled);
}

/**
 * Record that this surface completed setup at the current setup version, so the
 * doctor can tell a confirmed surface from one never checked. Written once per
 * version; a surface already at it is not written again.
 */
function recordCompletedSetup(deps: BuiltinChannelRuntimeDeps, surface: ChannelSurface): void {
  if (surface === 'tui' || surface === 'web') return;
  const key = `surfaces.${configSectionForSurface(surface)}.setupVersion` as const;
  if (Number(deps.configManager.get(key) ?? 0) >= CHANNEL_SETUP_VERSION) return;
  deps.configManager.set(key, CHANNEL_SETUP_VERSION);
}

/** A provider setup that stored working credentials completes the surface's setup. */
function completedSetup(
  deps: BuiltinChannelRuntimeDeps,
  surface: ChannelSurface,
  result: ChannelAccountLifecycleResult,
): ChannelAccountLifecycleResult {
  if (result.ok && result.account?.linked) recordCompletedSetup(deps, surface);
  return result;
}

/**
 * The credentials this setup stored that the surface still cannot read back.
 * Read from the account built after the write, through the same reader every
 * sender uses, so "stored" is only reported when a sender would find it.
 */
function storedButUnreadable(account: ChannelAccountRecord, fields: readonly string[]): string[] {
  return fields.flatMap((field) => {
    const secret = account.secrets.find((entry) => entry.field === field);
    return secret && secret.resolved !== false ? [] : [secret?.label ?? field];
  });
}

function unreadableMessage(label: string, unreadable: readonly string[]): string {
  return `${label} setup wrote ${unreadable.join(', ')}, but it does not resolve in the store this daemon reads, so the surface cannot use it. `
    + 'Run setup again with secretScope set to daemon, or put the credential in the service registry.';
}
