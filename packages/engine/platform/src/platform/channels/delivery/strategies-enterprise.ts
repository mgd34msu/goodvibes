import { randomUUID } from 'node:crypto';
import { ArtifactStore } from '../../artifacts/index.js';
import { ConfigManager } from '../../config/manager.js';
import { ServiceRegistry } from '../../config/service-registry.js';
import type { SecretsManager } from '../../config/secrets.js';
import type { ChannelDeliveryStrategy } from './types.js';
import { requireSurfaceSecret } from '../builtin/surface-secrets.js';
import { encodeSafePathSegment } from '../../utils/path-segment.js';
import {
  deliveryFetch,
  extractResponseId,
  firstNonEmpty,
  fitForSurface,
  normalizeBaseUrl,
  requireOkResponse,
  resolveAttachments,
  resolveChannelDeliverySurfaceKind,
  resolveMSTeamsAccessToken,
  stableSendId,
  success,
} from './shared.js';

export function createMSTeamsDeliveryStrategy(
  configManager: ConfigManager,
  serviceRegistry: ServiceRegistry,
  artifactStore: ArtifactStore,
  secretsManager: Pick<SecretsManager, 'get' | 'getGlobalHome'>,
): ChannelDeliveryStrategy {
  return {
    id: 'channel-delivery:msteams',
    supportsGuardedDelivery: true,
    supportsPublication: true,
    supportsAttachments: true,
    canHandle(request) {
      return resolveChannelDeliverySurfaceKind(request.target) === 'msteams';
    },
    async deliver(request) {
      const attachments = await resolveAttachments(request, artifactStore, configManager);
      const configuredServiceUrl = firstNonEmpty(
        String(configManager.get('surfaces.msteams.serviceUrl') ?? ''),
        process.env.MSTEAMS_SERVICE_URL,
      );
      const serviceUrl = firstNonEmpty(
        typeof request.binding?.metadata.serviceUrl === 'string' ? request.binding.metadata.serviceUrl : undefined,
        configuredServiceUrl,
      );
      const rawConversationId = firstNonEmpty(
        request.target.address,
        typeof request.binding?.metadata.conversationId === 'string' ? request.binding.metadata.conversationId : undefined,
        request.binding?.channelId,
        request.binding?.externalId,
        String(configManager.get('surfaces.msteams.defaultConversationId') ?? ''),
      );
      if (!serviceUrl) throw new Error('Missing Microsoft Teams service URL');
      const destination = new URL(serviceUrl);
      const configuredOrigin = configuredServiceUrl ? new URL(configuredServiceUrl).origin : undefined;
      if (destination.protocol !== 'https:' || destination.username || destination.password
        || (destination.origin !== 'https://smba.trafficmanager.net' && destination.origin !== configuredOrigin)) {
        throw new Error('Untrusted Microsoft Teams service URL');
      }
      if (!rawConversationId) throw new Error('Missing Microsoft Teams conversation id');
      const threadId = firstNonEmpty(
        request.binding?.threadId,
        typeof request.binding?.metadata.replyToId === 'string' ? request.binding.metadata.replyToId : undefined,
      );
      const conversationId = threadId && !rawConversationId.includes(';messageid=')
        ? `${rawConversationId};messageid=${threadId}`
        : rawConversationId;
      const fitted = fitForSurface(request.body, attachments, 4_000);
      const accessToken = await resolveMSTeamsAccessToken(configManager, serviceRegistry, secretsManager, request);
      const response = await deliveryFetch(request, `${normalizeBaseUrl(serviceUrl)}/v3/conversations/${encodeSafePathSegment(conversationId, 'Microsoft Teams conversation id')}/activities`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          type: 'message',
          text: fitted.text,
          textFormat: 'plain',
          ...(threadId ? { replyToId: threadId } : {}),
        }),
      });
      const payload = await requireOkResponse('Microsoft Teams delivery failed', response);
      return success(extractResponseId(payload) ?? conversationId, fitted);
    },
  };
}

export function createMattermostDeliveryStrategy(
  configManager: ConfigManager,
  serviceRegistry: ServiceRegistry,
  artifactStore: ArtifactStore,
  secretsManager: Pick<SecretsManager, 'get' | 'getGlobalHome'>,
): ChannelDeliveryStrategy {
  return {
    id: 'channel-delivery:mattermost',
    supportsGuardedDelivery: true,
    supportsPublication: true,
    supportsAttachments: true,
    canHandle(request) {
      return resolveChannelDeliverySurfaceKind(request.target) === 'mattermost';
    },
    async deliver(request) {
      const attachments = await resolveAttachments(request, artifactStore, configManager);
      const baseUrl = firstNonEmpty(
        String(configManager.get('surfaces.mattermost.baseUrl') ?? ''),
        serviceRegistry.get('mattermost')?.baseUrl,
        process.env.MATTERMOST_BASE_URL,
      );
      const botToken = await requireSurfaceSecret({ configManager, serviceRegistry, secretsManager }, 'mattermost', 'primary') ?? undefined;
      const channelId = firstNonEmpty(
        request.target.address,
        request.binding?.channelId,
        request.binding?.externalId,
        String(configManager.get('surfaces.mattermost.defaultChannelId') ?? ''),
      );
      if (!baseUrl) throw new Error('Missing Mattermost base URL');
      if (!botToken) throw new Error('Missing Mattermost bot token');
      if (!channelId) throw new Error('Missing Mattermost channel id');
      const fitted = fitForSurface(request.body, attachments, 12_000);
      const response = await deliveryFetch(request, `${normalizeBaseUrl(baseUrl)}/api/v4/posts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({
          channel_id: channelId,
          message: fitted.text,
          ...(request.binding?.threadId ? { root_id: request.binding.threadId } : {}),
        }),
      });
      const payload = await requireOkResponse('Mattermost delivery failed', response);
      return success(extractResponseId(payload) ?? channelId, fitted);
    },
  };
}

export function createMatrixDeliveryStrategy(
  configManager: ConfigManager,
  serviceRegistry: ServiceRegistry,
  artifactStore: ArtifactStore,
  secretsManager: Pick<SecretsManager, 'get' | 'getGlobalHome'>,
): ChannelDeliveryStrategy {
  return {
    id: 'channel-delivery:matrix',
    supportsGuardedDelivery: true,
    supportsPublication: true,
    supportsAttachments: true,
    // Every send carries a stable transaction id, which the homeserver drops when
    // repeated; an explicit duplicate send carries a fresh one, so it is not.
    repeatSafe(request) {
      return request.allowDuplicate !== true;
    },
    canHandle(request) {
      return resolveChannelDeliverySurfaceKind(request.target) === 'matrix';
    },
    async deliver(request) {
      const attachments = await resolveAttachments(request, artifactStore, configManager);
      const homeserverUrl = firstNonEmpty(
        String(configManager.get('surfaces.matrix.homeserverUrl') ?? ''),
        serviceRegistry.get('matrix')?.baseUrl,
        process.env.MATRIX_HOMESERVER,
      );
      const accessToken = await requireSurfaceSecret({ configManager, serviceRegistry, secretsManager }, 'matrix', 'primary') ?? undefined;
      const roomId = firstNonEmpty(
        request.target.address,
        request.binding?.channelId,
        request.binding?.externalId,
        String(configManager.get('surfaces.matrix.defaultRoomId') ?? ''),
      );
      if (!homeserverUrl) throw new Error('Missing Matrix homeserver URL');
      if (!accessToken) throw new Error('Missing Matrix access token');
      if (!roomId) throw new Error('Missing Matrix room id');
      const fitted = fitForSurface(request.body, attachments, 8_000);
      // Matrix drops a repeated transaction id as a duplicate, so a retried send is
      // not delivered twice. The id is keyed on what the message announces (each
      // part of a split message announces its own part), else the run, plus the
      // room and text, so a different announcement with the same words is sent;
      // an explicit duplicate send adds a fresh id so it is sent again.
      const sendId = stableSendId(request.announces ?? request.runId, roomId, fitted.text);
      const txnId = request.allowDuplicate === true ? `${sendId}.${randomUUID()}` : sendId;
      const threadId = request.binding?.threadId;
      const response = await deliveryFetch(request, `${normalizeBaseUrl(homeserverUrl)}/_matrix/client/v3/rooms/${encodeSafePathSegment(roomId, 'Matrix room id')}/send/m.room.message/${encodeSafePathSegment(txnId, 'Matrix transaction id')}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          msgtype: 'm.text',
          body: fitted.text,
          ...(threadId
            ? {
                'm.relates_to': {
                  rel_type: 'm.thread',
                  event_id: threadId,
                  is_falling_back: true,
                  'm.in_reply_to': { event_id: threadId },
                },
              }
            : {}),
        }),
      });
      const payload = await requireOkResponse('Matrix delivery failed', response);
      return success(extractResponseId(payload) ?? roomId, fitted);
    },
  };
}
