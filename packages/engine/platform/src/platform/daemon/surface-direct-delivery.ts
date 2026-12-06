/**
 * surface-direct-delivery.ts, sending straight to one surface's own API,
 * bypassing the channel render path.
 *
 * Split out of surface-delivery.ts, which was back over the 800-line cap. Same
 * arrangement as surface-approval-delivery.ts: a cohesive per-surface block
 * that differs only in how each surface expresses the same message, with the
 * routing decision left in DaemonSurfaceDeliveryHelper.
 *
 * IMPORTANT, what this module is NOT. `deliverSurfaceProgress` here is
 * implemented for slack, discord and ntfy only, and that list is much smaller
 * than the set of surfaces the platform can talk to. It is a fallback, not the
 * delivery path: the general path is the channel delivery router, which every
 * surface has a strategy for. An unimplemented surface therefore THROWS by
 * name, returning quietly is what let a caller read "nothing was sent" as
 * "the message went out". The same holds for a reply with nowhere to go (no
 * response URL or channel, no ntfy topic, no or an unsafe webhook callback):
 * each throws naming what is missing.
 *
 * Every function takes its collaborators as an object rather than a bound
 * method: passing `configManager.get` on its own loses the receiver and throws
 * inside the ConfigManager.
 */
import type { ConfigManager } from '../config/manager.js';
import { DEFAULT_CONFIG } from '../config/schema.js';
import type { ServiceRegistry } from '../config/service-registry.js';
import type { AgentManager } from '../tools/agent/index.js';
import { SlackIntegration, DiscordIntegration, NtfyIntegration, ntfyBaseUrl, resolveNtfyDefaultPriority } from '../integrations/index.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { readNtfyTopics, resolveSurfaceSecret } from '../channels/builtin/surface-secrets.js';
import { postToPublicWebhook, validatePublicWebhookUrl } from '../utils/url-safety.js';
import { cancelResponseBody } from '../utils/bounded-response.js';
import type { HostResolver } from '../runtime/network/destination.js';

const SLACK_RESPONSE_URL_TIMEOUT_MS = 15_000;
import { webAppLink } from './web-app-link.js';
import type { PendingSurfaceReply } from './types.js';

export interface SurfaceDirectDeliveryDeps {
  readonly serviceRegistry: Pick<ServiceRegistry, 'resolveSecret'>;
  readonly configManager: Pick<ConfigManager, 'get'>;
  readonly agentManager: Pick<AgentManager, 'getStatus'>;
  readonly resolveSlackWebhookUrl: () => Promise<string | null>;
  readonly resolveSlackBotToken: () => Promise<string | null>;
  /** surfaces.webhook.defaultTarget, resolved when it is a secret reference. */
  readonly resolveWebhookDefaultTarget: () => Promise<string | null>;
  /** The ntfy access token; the setup schema's reader (registry, `surfaces.ntfy.token`, environment) when absent. */
  readonly resolveNtfyToken?: (() => Promise<string | null>) | undefined;
  /** The Discord bot token; the setup schema's reader (registry, `surfaces.discord.botToken`, environment) when absent. */
  readonly resolveDiscordBotToken?: (() => Promise<string | null>) | undefined;
  readonly signWebhookPayload: (body: string, secret: string) => string;
  /** Resolves a delivery host before posting; the system resolver when absent (utils/url-safety.ts). */
  readonly resolveHost?: HostResolver | undefined;
}

async function ntfyToken(deps: SurfaceDirectDeliveryDeps): Promise<string | undefined> {
  if (deps.resolveNtfyToken) return await deps.resolveNtfyToken() ?? undefined;
  return await resolveSurfaceSecret(deps, 'ntfy', 'primary') ?? undefined;
}

async function discordBotToken(deps: SurfaceDirectDeliveryDeps): Promise<string | undefined> {
  if (deps.resolveDiscordBotToken) return await deps.resolveDiscordBotToken() ?? undefined;
  return await resolveSurfaceSecret(deps, 'discord', 'primary') ?? undefined;
}

/**
 * Push a one-line status to a surface directly.
 *
 * See the module header: slack/discord/ntfy only, and anything else throws.
 */
export async function deliverSurfaceProgress(
  deps: SurfaceDirectDeliveryDeps,
  pending: PendingSurfaceReply,
  progress: string,
): Promise<void> {
  if (pending.surfaceKind === 'slack') {
    const webhookUrl = await deps.resolveSlackWebhookUrl();
    const botToken = await deps.resolveSlackBotToken();
    const slack = new SlackIntegration(webhookUrl ?? undefined, botToken ?? undefined);
    if (pending.responseUrl) {
      // A response URL arrives with the inbound request, so it is held to the
      // webhook rules: https, resolved, every answer checked, pinned, no redirects.
      try {
        const res = await postToPublicWebhook(pending.responseUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(SLACK_RESPONSE_URL_TIMEOUT_MS),
          body: JSON.stringify({
            response_type: 'in_channel',
            text: `Progress for ${pending.agentId}: ${progress.slice(0, 180)}`,
          }),
        }, { resolveHost: deps.resolveHost });
        try {
          if (!res.ok) {
            throw new Error(`Slack responseUrl returned HTTP ${res.status}`);
          }
          return;
        } finally {
          await cancelResponseBody(res);
        }
      } catch (error: unknown) {
        if (!pending.channelId) throw error;
        logger.warn('Slack progress responseUrl delivery failed; posting to channel', {
          channelId: pending.channelId,
          error: summarizeError(error),
        });
      }
    }
    if (!pending.channelId) throw new Error('Slack progress was not sent: the reply has no response URL and no channel id');
    await slack.postMessage(pending.channelId, `Progress for ${pending.agentId}: ${progress.slice(0, 180)}`);
    return;
  }
  if (pending.surfaceKind === 'discord') {
    const discord = new DiscordIntegration(
      await resolveSurfaceSecret(deps, 'discord', 'webhookUrl') ?? undefined,
      await discordBotToken(deps),
    );
    if (pending.applicationId && pending.interactionToken) {
      await discord.editOriginalResponse(pending.applicationId, pending.interactionToken, `Progress: ${progress.slice(0, 180)}`);
      return;
    }
    if (!pending.channelId) throw new Error('Discord progress was not sent: the reply has no interaction token and no channel id');
    await discord.postMessage(pending.channelId, `Progress for ${pending.agentId}: ${progress.slice(0, 180)}`);
    return;
  }
  if (pending.surfaceKind === 'ntfy') {
    const topic = pending.topic ?? (await readNtfyTopics(deps)).topic;
    if (!topic) throw new Error('ntfy progress was not sent: no topic is set on the reply or in surfaces.ntfy');
    const ntfy = new NtfyIntegration(ntfyBaseUrl(deps.configManager), await ntfyToken(deps));
    await ntfy.publish(topic, progress.slice(0, 300), {
      title: `Agent ${pending.agentId}`,
      ...ntfyPriority(deps),
      ...(pending.announces ? { announces: pending.announces } : {}),
      markGoodVibesOrigin: true,
    });
    return;
  }
  // Not a no-op. Returning here is what let a caller treat "this surface has
  // no direct-progress implementation" as "the message went out".
  throw new Error(
    `Direct surface progress is not implemented for ${pending.surfaceKind}; `
    + 'this surface delivers through the channel reply pipeline, so nothing was sent',
  );
}

export async function deliverSlackAgentReply(
  deps: SurfaceDirectDeliveryDeps,
  pending: PendingSurfaceReply,
  message: string,
): Promise<void> {
  const webhookUrl = await deps.resolveSlackWebhookUrl();
  const botToken = await deps.resolveSlackBotToken();
  const slack = new SlackIntegration(webhookUrl ?? undefined, botToken ?? undefined);
  if (pending.responseUrl) {
    // Held to the webhook rules: https, resolved, every answer checked, pinned, no redirects.
    try {
      const res = await postToPublicWebhook(pending.responseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(SLACK_RESPONSE_URL_TIMEOUT_MS),
        body: JSON.stringify({
          response_type: 'in_channel',
          blocks: slack.formatAgentResult(pending.agentId, pending.task, message),
        }),
      }, { resolveHost: deps.resolveHost });
      try {
        if (!res.ok) {
          throw new Error(`Slack responseUrl returned HTTP ${res.status}`);
        }
        return;
      } finally {
        await cancelResponseBody(res);
      }
    } catch (error: unknown) {
      if (!pending.channelId) throw error;
      logger.warn('Slack reply responseUrl delivery failed; posting to channel', {
        channelId: pending.channelId,
        error: summarizeError(error),
      });
    }
  }
  if (!pending.channelId) throw new Error('Slack reply was not sent: the reply has no response URL and no channel id');
  await slack.postMessage(pending.channelId, message, slack.formatAgentResult(pending.agentId, pending.task, message));
}

export async function deliverDiscordAgentReply(
  deps: SurfaceDirectDeliveryDeps,
  pending: PendingSurfaceReply,
  message: string,
): Promise<void> {
  const discord = new DiscordIntegration(
    await resolveSurfaceSecret(deps, 'discord', 'webhookUrl') ?? undefined,
    await discordBotToken(deps),
  );
  if (pending.applicationId && pending.interactionToken) {
    // An interaction token lasts fifteen minutes. A late reply is refused as an
    // edit, so it is posted to the channel the command came from instead.
    const edited = await discord.editOriginalResponse(
      pending.applicationId,
      pending.interactionToken,
      '',
      [discord.formatAgentResult(pending.agentId, pending.task, message)],
    ).then(() => true, (error: unknown) => {
      if (!pending.channelId) throw error;
      logger.warn('Discord interaction edit refused; posting the reply to its channel', { channelId: pending.channelId, error: summarizeError(error) });
      return false;
    });
    if (edited) return;
  }
  if (!pending.channelId) throw new Error('Discord reply was not sent: the reply has no interaction token and no channel id');
  await discord.postMessage(pending.channelId, message, [discord.formatAgentResult(pending.agentId, pending.task, message)]);
}

function ntfyPriority(deps: SurfaceDirectDeliveryDeps): { priority?: 1 | 2 | 3 | 4 | 5 } {
  const priority = resolveNtfyDefaultPriority(deps.configManager.get('surfaces.ntfy.defaultPriority'));
  return priority === undefined ? {} : { priority };
}

export async function deliverNtfyAgentReply(
  deps: SurfaceDirectDeliveryDeps,
  pending: PendingSurfaceReply,
  message: string,
): Promise<void> {
  const topic = pending.topic ?? (await readNtfyTopics(deps)).topic;
  if (!topic) throw new Error('ntfy reply was not sent: no topic is set on the reply or in surfaces.ntfy');
  const ntfy = new NtfyIntegration(ntfyBaseUrl(deps.configManager), await ntfyToken(deps));
  // undefined = nothing configured resolves to an address a phone could
  // reach; publish without a click target rather than with a dead one. The
  // tap opens the web app on this session (web-app-link.ts).
  const sessionLink = webAppLink(deps.configManager, { sessionId: pending.sessionId });
  await ntfy.publish(topic, message, {
    title: `Agent ${pending.agentId}`,
    ...ntfyPriority(deps),
    ...(sessionLink
      ? { click: sessionLink, actions: [`view,${pending.sessionId ? 'Session' : 'Open app'},${sessionLink}`] }
      : {}),
    ...(pending.announces ? { announces: pending.announces } : {}),
    markGoodVibesOrigin: true,
  });
}

export async function deliverWebhookAgentReply(
  deps: SurfaceDirectDeliveryDeps,
  pending: PendingSurfaceReply,
  message: string,
): Promise<void> {
  const callbackUrl = pending.callbackUrl ?? await deps.resolveWebhookDefaultTarget() ?? '';
  if (!callbackUrl) throw new Error('Webhook reply was not sent: the reply has no callback URL and surfaces.webhook.defaultTarget is not set');
  const validation = validatePublicWebhookUrl(callbackUrl);
  if (!validation.ok) {
    throw new Error(`Webhook reply was not sent: the callback URL was refused as unsafe (${validation.error})`);
  }
  const timeoutMs = Number(deps.configManager.get('surfaces.webhook.timeoutMs') ?? DEFAULT_CONFIG.surfaces.webhook.timeoutMs);
  const body = JSON.stringify({
    agentId: pending.agentId,
    sessionId: pending.sessionId ?? null,
    routeId: pending.routeId ?? null,
    task: pending.task,
    message,
    status: deps.agentManager.getStatus(pending.agentId)?.status ?? 'completed',
    correlationId: pending.callbackCorrelationId ?? null,
    completedAt: Date.now(),
  });
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (pending.callbackCorrelationId) {
    headers.set('X-Goodvibes-Correlation-Id', pending.callbackCorrelationId);
  }
  const secret = String(deps.configManager.get('surfaces.webhook.secret') ?? '');
  if (secret && pending.callbackSignature === 'hmac-sha256') {
    headers.set('X-Goodvibes-Signature', deps.signWebhookPayload(body, secret));
  } else if (secret && pending.callbackSignature === 'shared-secret') {
    headers.set('X-Goodvibes-Webhook-Secret', secret);
  }
  // Resolved, every answer checked, pinned to a checked address (utils/url-safety.ts).
  const res = await postToPublicWebhook(validation.url, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body,
  }, { resolveHost: deps.resolveHost });
  try {
    if (!res.ok) {
      throw new Error(`Webhook reply delivery failed: HTTP ${res.status}`);
    }
  } finally {
    await cancelResponseBody(res);
  }
}
