import { randomUUID } from 'node:crypto';
import { charsRead, compactWireIds } from '@goodvibes/client-runtime';
import {
  DEVICE_REMOVED,
  MIN_COMPATIBLE_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  WEBSOCKET_CHUNK_CHARS,
  WEBSOCKET_MAX_MESSAGE_CHARS,
  type RiskClass,
  type WsServerFrame,
} from '@goodvibes/contracts';
import { isLongerThan, jsonOf } from '@goodvibes/contracts/large-json';
import { waitingFolder, WebSocketOutbox, WS_FRAME_TOO_LARGE } from '@goodvibes/kernel';
import type { RemoteAccessService } from '@goodvibes/mod-remote-access';
import { describeStepUpRefusal } from '../opt-in-ports.ts';
import { needsPasskey, PASSKEY_NOT_CHECKED, passkeyHolder, PASSKEYS_ARE_OFF, RELAY_KEY_IS_NEW } from '../passkey-gate.ts';
import {
  authorizePrincipalSessionScope,
  getPrincipalRedactionContext,
  isOwnerPrincipal,
  isPeerPrincipal,
  isRemoteAccess,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  PEER_DENIED_EVENT_DOMAINS,
  requestLoginStorage,
  requestOriginStorage,
  requestPrincipalStorage,
  requestRelayedStorage,
  requestRpcTransportStorage,
  requestTransportStorage,
  RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS,
  sanitizeEventEnvelopeForPrincipal,
  snapshotForConnection,
  toPrincipalIdempotencyScope,
  toPrincipalKey,
  whyNot,
  type ActiveLiveWsClient,
  type AuthPrincipal,
  type DeviceAuthKind,
  type RequestTransportKind,
  type SessionScopeLookup,
  type WsData,
} from '../auth-principals.ts';
import { CleanedReplies } from '../streamed-reply-redaction.ts';
import type { DaemonContext } from '../daemon-context.ts';
import {
  createPreviewTunnelSession,
  hasPreviewTunnelScope,
} from '../preview-tunnel.ts';
import { eventWithContents } from '../tool-output-files.ts';
import { TextsOnce } from '../text-delta-dedup.ts';
import { createWsRevalidationCache } from '../ws-auth-cache.ts';
import { HeldNotes, type Note } from './change-notifications.ts';
import {
  isWsDataRemoteNonLoopback,
  resolveEffectiveStepUpScope,
  shouldRequireStepUpForTransport,
  type StepUpScope,
} from './shared.ts';

export function createBunWebsocketHandler(
  daemon: DaemonContext,
  sessionScopeLookup: SessionScopeLookup,
): NonNullable<Parameters<typeof Bun.serve<WsData>>[0]['websocket']> {
  const { sink, registry, live, auth, activePreviewTunnels, activeRemotePowerIds } = daemon;
  const pendingSubscribeBySocket = new WeakMap<WsData, Promise<void>>();

  return {
    // Of one frame. The apps send long messages in chunks; for a program that doesn't, this is as much as one text holds.
    maxPayloadLength: WEBSOCKET_MAX_MESSAGE_CHARS,
    open(ws) {
      if (live.daemonStopped) {
        try { ws.close(1001, 'GoodVibes is stopping.'); } catch { /* already closed */ }
        return;
      }
      if (ws.data.previewSocket) return ws.data.previewSocket.opened({ send: (bytes) => ws.send(bytes), close: () => ws.close() });
      const principal = ws.data.principal;
      if (!principal) {
        try { ws.close(4001, 'Unauthorized'); } catch { /* already closed */ }
        return;
      }
      const closeSocket = (code: number, reason: string): void => {
        const isRemoved = (code === 4001 || code === 4003)
          && auth.isOfRemovedDevice({ token: ws.data.rawToken, relayCode: ws.data.presentedRelayCode });
        try { ws.close(code, isRemoved ? DEVICE_REMOVED : reason); } catch { /* already closed */ }
      };
      const detachAndClose = (code: number, reason: string): void => {
        ws.data.invalidateAuthCache?.();
        if (ws.data.tunnelSession) {
          const ts = ws.data.tunnelSession;
          ws.data.tunnelSession = undefined;
          activePreviewTunnels.delete(ts);
          ts.close(code, reason);
        }
        const handlers = ws.data.handlers;
        ws.data.handlers = undefined;
        handlers?.onClose();
        if (ws.data.deviceWsEntry) {
          auth.activeDeviceWsEntries.delete(ws.data.deviceWsEntry);
          const remoteSignalId = ws.data.remotePowerSignalId ?? `ws_${ws.data.deviceWsEntry.deviceId}`;
          ws.data.remotePowerSignalId = undefined;
          if (activeRemotePowerIds.has(remoteSignalId)) {
            activeRemotePowerIds.delete(remoteSignalId);
            if (live.powerManager) {
              void live.powerManager.setWorkSignal({
                signal: 'activeRemoteSessions',
                action: 'decrement',
                id: remoteSignalId,
              }).catch(() => {});
            }
          }
          ws.data.deviceWsEntry = undefined;
        }
        if (ws.data.relayCodeEntry) {
          auth.activeRelayCodeWsEntries.delete(ws.data.relayCodeEntry);
          ws.data.relayCodeEntry = undefined;
        }
        if (ws.data.cookieId && ws.data.cookieCloser) {
          const set = auth.activeCookieWsClosers.get(ws.data.cookieId);
          if (set) {
            set.delete(ws.data.cookieCloser);
            if (set.size === 0) auth.activeCookieWsClosers.delete(ws.data.cookieId);
          }
          ws.data.cookieCloser = undefined;
        }
        if (ws.data.liveWsClient) {
          auth.activeLiveWsClients.delete(ws.data.liveWsClient);
          ws.data.liveWsClient = undefined;
        }
        if (ws.data.outbox) {
          const existingOutbox = ws.data.outbox;
          ws.data.outbox = undefined;
          auth.activeWsOutboxes.delete(existingOutbox);
          existingOutbox.close();
        }
        closeSocket(code, reason);
      };
      ws.data.closeSocket = detachAndClose;
      const outboundAuthCache = createWsRevalidationCache({
        clockNow: daemon.clockNow,
        getAuthGeneration: () => auth.getAuthCacheGeneration(),
        validateLive: () => {
          if (live.daemonStopped || sink.isClosed()) {
            return { ok: false, code: 1001, reason: 'GoodVibes is stopping.' };
          }
          if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
            return { ok: false, code: 4001, reason: 'Session expired or logged out' };
          }
          const cookieExpiresAt = ws.data.cookieId
            ? auth.browserSessions.get(ws.data.cookieId)?.expiresAt
            : undefined;
          const liveNow = auth.revalidateStoredPrincipal({
            rawToken: ws.data.rawToken,
            principal: ws.data.principal,
            authSource: ws.data.authSource,
          });
          if (!liveNow) {
            return { ok: false, code: 4001, reason: 'Unauthorized' };
          }
          if (ws.data.presentedRelayCode && !auth.isPresentedRelayCodeActive(ws.data.presentedRelayCode)) {
            return { ok: false, code: 4001, reason: 'Relay code revoked' };
          }
          return { ok: true, principal: liveNow, cookieExpiresAt };
        },
      });
      ws.data.invalidateAuthCache = outboundAuthCache.invalidate;
      ws.data.refreshAuthCache = (validatedPrincipal: AuthPrincipal): void => {
        const cookieExpiresAt = ws.data.cookieId
          ? auth.browserSessions.get(ws.data.cookieId)?.expiresAt
          : undefined;
        outboundAuthCache.recordValidated(validatedPrincipal, cookieExpiresAt);
      };
      const revalidateWsPrincipal = (): AuthPrincipal | null => {
        const res = outboundAuthCache.revalidate();
        if (!res.ok) {
          detachAndClose(res.code, res.reason);
          return null;
        }
        ws.data.principal = res.principal;
        return res.principal;
      };
      if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
        detachAndClose(4001, 'Session expired or logged out');
        return;
      }
      if (ws.data.presentedRelayCode) {
        if (!live.remoteAccessService) {
          detachAndClose(4001, 'Relay code revoked');
          return;
        }
        live.remoteAccessService.revokeExpiredPairingRelayCodes();
        if (!live.remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
          detachAndClose(4001, 'Relay code revoked');
          return;
        }
        const relayCodeEntry = {
          relayCode: ws.data.presentedRelayCode,
          close: () => detachAndClose(4001, 'Relay code revoked'),
        };
        ws.data.relayCodeEntry = relayCodeEntry;
        auth.activeRelayCodeWsEntries.add(relayCodeEntry);
      }
      if (ws.data.kind === 'preview-tunnel') {
        const target = ws.data.tunnelTarget;
        if (!target) {
          detachAndClose(4000, 'Missing preview tunnel target');
          return;
        }
        if (!hasPreviewTunnelScope(principal)) {
          detachAndClose(4003, 'Preview tunnel scope revoked');
          return;
        }
        if (ws.data.cookieId) {
          let set = auth.activeCookieWsClosers.get(ws.data.cookieId);
          if (!set) {
            set = new Set<() => void>();
            auth.activeCookieWsClosers.set(ws.data.cookieId, set);
          }
          const cookieCloser = (): void => detachAndClose(4001, 'Session logged out');
          ws.data.cookieCloser = cookieCloser;
          set.add(cookieCloser);
        }
        const peerTunnelWs = isPeerPrincipal(principal);
        if (principal.kind === 'device') {
          const deviceWsEntry = {
            deviceId: principal.deviceId,
            authKind: (peerTunnelWs ? 'peer' : 'device') as DeviceAuthKind,
            principalKey: toPrincipalKey(principal),
            close: () => detachAndClose(4003, 'Device revoked'),
          };
          ws.data.deviceWsEntry = deviceWsEntry;
          auth.activeDeviceWsEntries.add(deviceWsEntry);
        } else if (principal.kind === 'user') {
          const key = toPrincipalKey(principal);
          const userWsEntry = {
            deviceId: key,
            authKind: 'device' as DeviceAuthKind,
            principalKey: key,
            close: () => detachAndClose(4003, 'Session revoked'),
          };
          ws.data.deviceWsEntry = userWsEntry;
          auth.activeDeviceWsEntries.add(userWsEntry);
        }
        const tunnel = createPreviewTunnelSession({
          ws: {
            send: (data) => {
              const liveTunnelNow = revalidateWsPrincipal();
              if (!liveTunnelNow) {
                return 0;
              }
              if (!hasPreviewTunnelScope(liveTunnelNow)) {
                detachAndClose(4003, 'Preview tunnel scope revoked');
                return 0;
              }
              return ws.send(data);
            },
            close: (code, reason) => closeSocket(code ?? 1000, reason ?? 'Tunnel closed'),
            getBufferedAmount: () => {
              const candidate: unknown = Reflect.get(ws, 'getBufferedAmount');
              if (typeof candidate !== 'function') return 0;
              const amount: unknown = (candidate as () => unknown).call(ws);
              return typeof amount === 'number' ? amount : 0;
            },
          },
          target,
          onTeardown: () => {
            activePreviewTunnels.delete(tunnel);
            if (ws.data.tunnelSession === tunnel) {
              ws.data.tunnelSession = undefined;
            }
          },
        });
        ws.data.tunnelSession = tunnel;
        activePreviewTunnels.add(tunnel);
        return;
      }
      const outbox = new WebSocketOutbox({
        send: (chunk) => ws.send(chunk),
        close: (code, reason) => {
          detachAndClose(code ?? 1008, reason ?? 'WebSocket outbox closed');
        },
        cutOff: () => ws.terminate(),
        getBufferedAmount: () => {
          const candidate: unknown = Reflect.get(ws, 'getBufferedAmount');
          if (typeof candidate !== 'function') return 0;
          const amount: unknown = (candidate as () => unknown).call(ws);
          return typeof amount === 'number' ? amount : 0;
        },
        get readyState() {
          return ws.readyState;
        },
      }, {
        folder: waitingFolder(daemon.dataDir),
        onRoom: () => {
          notes.goOn();
          ws.data.handlers?.onRoom();
        },
      });
      ws.data.outbox = outbox;
      auth.activeWsOutboxes.add(outbox);
      const liveWsClient: ActiveLiveWsClient = {
        getPrincipal: () => ws.data.principal,
        revalidatePrincipal: revalidateWsPrincipal,
        sendCustomEvent: (note: Note, whenFull?: Note): boolean => {
          if (!revalidateWsPrincipal()) return false;
          notes.send(note, whenFull);
          return true;
        },
        close: () => detachAndClose(1001, 'GoodVibes is stopping.'),
      };
      const notes = new HeldNotes({
        hasRoom: () => outbox.hasRoom(),
        textOf: (envelope) => {
          const frame = { kind: 'event', envelope };
          return JSON.stringify(ws.data.compactWire === true ? compactWireIds(frame) : frame);
        },
        send: (text) => outbox.send(text),
        connectAnew: () => detachAndClose(1013, 'Too much waits for this connection'),
      });
      ws.data.liveWsClient = liveWsClient;
      auth.activeLiveWsClients.add(liveWsClient);
      if (ws.data.cookieId) {
        let set = auth.activeCookieWsClosers.get(ws.data.cookieId);
        if (!set) {
          set = new Set<() => void>();
          auth.activeCookieWsClosers.set(ws.data.cookieId, set);
        }
        const cookieCloser = (): void => detachAndClose(4001, 'Session logged out');
        ws.data.cookieCloser = cookieCloser;
        set.add(cookieCloser);
      }
      const peerWs = isPeerPrincipal(principal);
      if (principal.kind === 'device') {
        const deviceWsEntry = {
          deviceId: principal.deviceId,
          authKind: (peerWs ? 'peer' : 'device') as DeviceAuthKind,
          principalKey: toPrincipalKey(principal),
          close: () => detachAndClose(4003, 'Device revoked'),
        };
        ws.data.deviceWsEntry = deviceWsEntry;
        auth.activeDeviceWsEntries.add(deviceWsEntry);
        const remoteSignalId = `ws_${principal.deviceId}_${randomUUID().slice(0, 8)}`;
        ws.data.remotePowerSignalId = remoteSignalId;
        if (!peerWs) live.remoteAccessService?.noteSeen(principal.deviceId);
        const deviceName = live.remoteAccessService?.getDevice(principal.deviceId)?.name;
        const remoteReason = `Connected: ${deviceName ?? (peerWs ? 'a linked computer' : 'one of your devices')}`;
        activeRemotePowerIds.set(remoteSignalId, remoteReason);
        if (live.powerManager) {
          void live.powerManager.setWorkSignal({
            signal: 'activeRemoteSessions',
            action: 'increment',
            id: remoteSignalId,
            reason: remoteReason,
          }).catch(() => {});
        }
      } else if (principal.kind === 'guest' || principal.kind === 'user') {
        const key = toPrincipalKey(principal);
        const principalWsEntry = {
          deviceId: key,
          authKind: 'device' as DeviceAuthKind,
          principalKey: key,
          close: () => detachAndClose(4003, 'Session revoked'),
        };
        ws.data.deviceWsEntry = principalWsEntry;
        auth.activeDeviceWsEntries.add(principalWsEntry);
      }
      const checkWsSessionAndRelayAlive = (): { readonly code: string; readonly message: string; readonly status: number } | null => {
        if (live.daemonStopped || sink.isClosed()) {
          detachAndClose(1001, 'GoodVibes is stopping.');
          return { code: 'SERVICE_UNAVAILABLE', message: 'GoodVibes is stopping.', status: 503 };
        }
        if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
          detachAndClose(4001, 'Session expired or logged out');
          return { code: 'UNAUTHORIZED', message: 'Session expired or logged out', status: 401 };
        }
        if (ws.data.presentedRelayCode) {
          if (!live.remoteAccessService) {
            detachAndClose(4001, 'Relay code revoked');
            return { code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.', status: 401 };
          }
          live.remoteAccessService.revokeExpiredPairingRelayCodes();
          if (!live.remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
            detachAndClose(4001, 'Relay code revoked');
            return { code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.', status: 401 };
          }
        }
        const liveNow = auth.revalidateStoredPrincipal({
          rawToken: ws.data.rawToken,
          principal: ws.data.principal,
          authSource: ws.data.authSource,
        });
        if (!liveNow) {
          detachAndClose(4001, 'Unauthorized');
          return { code: 'UNAUTHORIZED', message: 'Unauthorized', status: 401 };
        }
        ws.data.principal = liveNow;
        ws.data.refreshAuthCache?.(liveNow);
        return null;
      };
      const isRoomAllowedForPrincipal = (roomId: string, p: AuthPrincipal): boolean => {
        if (p.kind !== 'user' || p.workspaceIds === undefined) return true;
        try {
          const row = sink.db
            .query<{ project_id: string | null }, [string]>('SELECT project_id FROM rooms WHERE id = ?')
            .get(roomId);
          if (!row) return false;
          if (row.project_id) {
            return p.workspaceIds.includes(row.project_id);
          }
          const part = sink.db
            .query<{ id: string }, [string, string]>(
              'SELECT id FROM room_participants WHERE room_id = ? AND principal_id = ? LIMIT 1',
            )
            .get(roomId, toPrincipalKey(p));
          return Boolean(part);
        } catch {
          return false;
        }
      };
      const cleanedReplies = new CleanedReplies((messageId) => sink.replySoFar(messageId));
      const textsOnce = ws.data.wantsTextsOnce ? new TextsOnce() : undefined;
      ws.data.handlers = live.hub!.attach({
        send: (frame, of) => {
          const liveWsPrincipal = revalidateWsPrincipal();
          if (!liveWsPrincipal) {
            return false;
          }
          let outFrames: readonly WsServerFrame[] = [frame];
          if (frame.kind === 'event') {
            if (!isOwnerPrincipal(liveWsPrincipal) || isSessionScopedPrincipal(liveWsPrincipal)) {
              const sanitizedEnv = sanitizeEventEnvelopeForPrincipal(
                frame.envelope,
                liveWsPrincipal,
                undefined,
                (sid) => sink.getSession(sid)?.projectId,
                isRoomAllowedForPrincipal,
                (sid) => sink.getSession(sid),
              );
              if (!sanitizedEnv) {
                return true;
              }
              const envelopes = isRestrictedDevicePrincipal(liveWsPrincipal)
                ? cleanedReplies.inPlaceOf(frame.envelope, sanitizedEnv, getPrincipalRedactionContext(liveWsPrincipal))
                : [sanitizedEnv];
              outFrames = envelopes.map((envelope) => ({ ...frame, envelope }));
            }
          } else if (frame.kind === 'snapshot') {
            outFrames = [{
              ...frame,
              protocolVersion: PROTOCOL_VERSION,
              minClientProtocolVersion: MIN_COMPATIBLE_PROTOCOL_VERSION,
            }];
          }
          if (textsOnce) outFrames = outFrames.map((outFrame) => textsOnce.inPlaceOfFrame(outFrame));
          const payloads = outFrames.map((outFrame) => jsonOf(ws.data.compactWire === true ? compactWireIds(outFrame) : outFrame));
          if (payloads.some((payload) => isLongerThan(payload, WEBSOCKET_MAX_MESSAGE_CHARS))) return WS_FRAME_TOO_LARGE;
          for (const payload of payloads) outbox.send(payload, frame.kind === 'rpc.response', of);
          return true;
        },
        ...(isOwnerPrincipal(principal) && !isSessionScopedPrincipal(principal) && ws.data.compactWire !== true
          ? {
              sendRaw: (serialized: string) => {
                const liveRawNow = revalidateWsPrincipal();
                if (!liveRawNow) {
                  return false;
                }
                if (!isOwnerPrincipal(liveRawNow) || isSessionScopedPrincipal(liveRawNow)) {
                  detachAndClose(4001, 'Principal scope narrowed');
                  return false;
                }
                outbox.send(serialized);
                return true;
              },
            }
          : {}),
        hasRoom: () => outbox.hasRoom(),
        snapshotFor: (snapshot) => snapshotForConnection(snapshot, revalidateWsPrincipal),
        close: (why) => {
          if (why === 'failed') detachAndClose(1011, 'GoodVibes could not go on with this connection');
          else detachAndClose(4003, 'Device revoked');
        },
        untilAnswersRead: () => outbox.untilAnswersRead(),
        goByReads: () => {
          outbox.send(JSON.stringify({
            kind: 'hello',
            protocolVersion: PROTOCOL_VERSION,
            minClientProtocolVersion: MIN_COMPATIBLE_PROTOCOL_VERSION,
            readReports: true,
          } satisfies WsServerFrame));
          outbox.goByReads();
        },
        loadsFilesLater: ws.data.loadsFilesLater,
        withContents: (envelope, room) => eventWithContents(daemon.dataDir, envelope, room),
        keepsTexts: ws.data.wantsTextsOnce,
        ...(principal.kind === 'device' ? { deviceId: principal.deviceId } : {}),
        ...(principal.sessionId ? { sessionId: principal.sessionId } : {}),
        getPrincipalScope: () => toPrincipalIdempotencyScope(ws.data.principal),
        authorize: (method, riskClass) => {
          const livePrincipal = ws.data.principal;
          if (!livePrincipal) return 'Unauthorized';
          return auth.authorizeDaemonRpc(livePrincipal, method, riskClass);
        },
        authorizeSubscribe: (domains) => {
          const livePrincipal = ws.data.principal;
          if (!livePrincipal) return 'Unauthorized';
          if (isPeerPrincipal(livePrincipal) && domains?.some((d) => PEER_DENIED_EVENT_DOMAINS.has(d))) {
            return whyNot(livePrincipal);
          }
          if (
            isRestrictedDevicePrincipal(livePrincipal)
            && domains?.some((d) => RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has(d))
          ) {
            return whyNot(livePrincipal);
          }
          return null;
        },
        beforeRpc: async (frame, rawAssembled) => {
          const preCheckFailure = checkWsSessionAndRelayAlive();
          if (preCheckFailure) {
            return preCheckFailure;
          }
          const scopedDeny = authorizePrincipalSessionScope(
            ws.data.principal,
            frame.method,
            frame.params,
            sessionScopeLookup,
          );
          if (scopedDeny) {
            return { code: 'FORBIDDEN', message: scopedDeny, status: 403 };
          }
          if (
            (frame.method === 'secretPrompt.submit' || frame.method === 'secretPrompt.cancel')
            && frame.idempotencyKey !== undefined
          ) {
            return {
              code: 'INVALID_PARAMS',
              message: `${frame.method} does not support idempotencyKey`,
              status: 400,
            };
          }
          const wsIsRelayed = ws.data.isRelayed === true;
          const wsIsRemoteNonLoopback = isWsDataRemoteNonLoopback(ws.data);
          let stepUpScope: StepUpScope = 'off';
          try {
            if (live.daemonStopped || sink.isClosed()) {
              detachAndClose(1001, 'GoodVibes is stopping.');
              return { code: 'SERVICE_UNAVAILABLE', message: 'GoodVibes is stopping.', status: 503 };
            }
            stepUpScope = resolveEffectiveStepUpScope(sink);
          } catch {
            if (live.daemonStopped || sink.isClosed()) {
              detachAndClose(1001, 'GoodVibes is stopping.');
              return { code: 'SERVICE_UNAVAILABLE', message: 'GoodVibes is stopping.', status: 503 };
            }
            stepUpScope = 'all-remote';
          }
          if (!shouldRequireStepUpForTransport(stepUpScope, { isRelayed: wsIsRelayed, isRemoteNonLoopback: wsIsRemoteNonLoopback })) {
            return null;
          }
          const livePrincipal = ws.data.principal;
          if (!livePrincipal) {
            return { code: 'UNAUTHORIZED', message: 'Unauthorized', status: 401 };
          }
          const methodName = frame.method;
          if (methodName === 'stepup.challenge.mint') {
            return null;
          }
          const meta = registry.listMethods().find((m) => m.method === methodName);
          const riskClass = meta?.riskClass as RiskClass | undefined;
          const principalId = passkeyHolder(livePrincipal);
          if (!meta || !riskClass || !needsPasskey({ method: methodName, riskClass, params: frame.params, holder: principalId }, live)) {
            return null;
          }
          const authzDenied = auth.authorizeDaemonRpc(livePrincipal, methodName, riskClass);
          if (authzDenied) {
            return { code: 'FORBIDDEN', message: authzDenied, status: 403 };
          }
          if (!live.remoteAccessService) {
            const guidance = describeStepUpRefusal('no-credentials-registered');
            return {
              code: 'STEP_UP_REQUIRED',
              refusalCode: 'no-credentials-registered',
              nextAction: guidance.nextAction,
              next: guidance.next,
              message: PASSKEYS_ARE_OFF,
              status: 428,
            };
          }
          const paramsObj = frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params)
            ? (frame.params as Record<string, unknown>)
            : undefined;
          const assertionHeader = frame.stepUpAssertion
            ?? (typeof rawAssembled['stepUpAssertion'] === 'string'
              ? rawAssembled['stepUpAssertion']
              : (typeof paramsObj?.['_stepUpAssertion'] === 'string' ? paramsObj['_stepUpAssertion'] : undefined));
          const wsBoundPort = ws.data.boundPort ?? daemon.getBoundPort();
          const { expectedOrigins, expectedRpId } = auth.resolveStepUpWebAuthnExpectations(wsBoundPort, ws.data.allowedOrigin);
          const paramSessionId = typeof paramsObj?.['sessionId'] === 'string' && paramsObj['sessionId'].trim()
            ? paramsObj['sessionId'].trim()
            : undefined;
          const activeRid = wsIsRelayed ? (live.relayReachabilityController?.rendezvousId ?? undefined) : undefined;
          let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
          try {
            decision = await live.remoteAccessService.stepUp.evaluateStepUp({
              viaRelay: wsIsRelayed,
              remoteTransport: !wsIsRelayed && wsIsRemoteNonLoopback,
              methodFacts: { riskClass },
              requireStepUp: true,
              binding: {
                method: 'WS',
                path: methodName,
                principalId,
                ...(paramSessionId ? { sessionId: paramSessionId } : {}),
                ...(activeRid ? { rendezvousId: activeRid } : {}),
              },
              expectedOrigin: [...expectedOrigins],
              expectedRpId,
              assertionHeader,
              requireUserVerification: true,
            });
          } catch {
            if (live.daemonStopped || sink.isClosed()) {
              detachAndClose(1001, 'GoodVibes is stopping.');
              return { code: 'SERVICE_UNAVAILABLE', message: 'GoodVibes is stopping.', status: 503 };
            }
            return { code: 'STEP_UP_REQUIRED', message: PASSKEY_NOT_CHECKED, status: 428 };
          }
          const postCheckFailure = checkWsSessionAndRelayAlive();
          if (postCheckFailure) {
            return postCheckFailure;
          }
          if (!decision.allowed) {
            return {
              code: 'STEP_UP_REQUIRED',
              message: decision.reason,
              status: 428,
              ...(decision.refusalCode ? { refusalCode: decision.refusalCode } : {}),
              ...(decision.nextAction ? { nextAction: decision.nextAction } : {}),
              ...(decision.next ? { next: decision.next } : {}),
            };
          }
          let stillRequired = false;
          try {
            if (live.daemonStopped || sink.isClosed()) {
              detachAndClose(1001, 'GoodVibes is stopping.');
              return { code: 'SERVICE_UNAVAILABLE', message: 'GoodVibes is stopping.', status: 503 };
            }
            stillRequired = shouldRequireStepUpForTransport(resolveEffectiveStepUpScope(sink), {
              isRelayed: wsIsRelayed,
              isRemoteNonLoopback: wsIsRemoteNonLoopback,
            });
          } catch {
            if (live.daemonStopped || sink.isClosed()) {
              detachAndClose(1001, 'GoodVibes is stopping.');
              return { code: 'SERVICE_UNAVAILABLE', message: 'GoodVibes is stopping.', status: 503 };
            }
            stillRequired = true;
          }
          if (!live.remoteAccessService && stillRequired) {
            return {
              code: 'STEP_UP_REQUIRED',
              refusalCode: 'no-credentials-registered',
              ...describeStepUpRefusal('no-credentials-registered'),
              message: PASSKEYS_ARE_OFF,
              status: 428,
            };
          }
          if (wsIsRelayed) {
            const postRid = live.relayReachabilityController?.rendezvousId ?? undefined;
            if (postRid !== activeRid) {
              return {
                code: 'STEP_UP_REQUIRED',
                refusalCode: 'binding-mismatch',
                ...describeStepUpRefusal('binding-mismatch'),
                message: RELAY_KEY_IS_NEW,
                status: 428,
              };
            }
          }
          return null;
        },
        runRpc: (fn) => {
          const livePrincipal = ws.data.principal;
          if (!livePrincipal) {
            return fn();
          }
          const liveTransport: RequestTransportKind =
            livePrincipal.kind === 'device' || livePrincipal.kind === 'guest' || livePrincipal.kind === 'user'
              ? 'paired-channel'
              : ws.data.isRelayed === true
                ? (ws.data.transport === 'paired-channel' ? 'paired-channel' : 'remote-unpaired')
                : (ws.data.transport ?? 'remote-unpaired');
          const { rawToken, authSource, cookieId, presentedRelayCode: relayCode } = ws.data;
          const isRelayed = ws.data.isRelayed === true;
          return requestPrincipalStorage.run(livePrincipal, () =>
            requestLoginStorage.run({ principal: livePrincipal, rawToken, authSource, cookieId, relayCode, isRelayed, isRemoteAccess: isRemoteAccess(isRelayed, ws.data.transport) }, () =>
              requestTransportStorage.run(liveTransport, () =>
                requestRpcTransportStorage.run('ws', () =>
                  requestRelayedStorage.run(isRelayed, () =>
                    requestOriginStorage.run(ws.data.allowedOrigin ?? null, fn),
                  ),
                ),
              ),
            ),
          );
        },
      });
      const { handlers, stream } = ws.data;
      if (handlers && textsOnce && stream) {
        const forgetStream = auth.eventStreams.add(principal, stream, {
          loads: (detail) => {
            handlers.onLoads(detail.session.id, detail.cursor);
            textsOnce.loads(detail);
          },
          tell: (note) => { ws.data.liveWsClient?.sendCustomEvent(note); },
        });
        ws.data.handlers = { ...handlers, onClose: () => { forgetStream(); handlers.onClose(); } };
      }
    },
    message(ws, message) {
      if (ws.data.previewSocket) return ws.data.previewSocket.said(message);
      const closeNow = (code: number, reason: string): void => {
        if (ws.data.closeSocket) {
          ws.data.closeSocket(code, reason);
        } else {
          try { ws.close(code, reason); } catch { /* already closed */ }
        }
      };
      if (live.daemonStopped) {
        closeNow(1001, 'GoodVibes is stopping.');
        return;
      }
      const read = ws.data.outbox && typeof message === 'string' ? charsRead(message) : undefined;
      if (read !== undefined) {
        ws.data.outbox?.clientHasRead(read);
        return;
      }
      // Re-validate cookie session & live token principal on EVERY incoming WS message so
      // logout, device revocation, expiry, and live permissions.mode peer-ceiling tightening take effect immediately!
      if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
        closeNow(4001, 'Session expired or logged out');
        return;
      }
      if (ws.data.presentedRelayCode) {
        if (!live.remoteAccessService) {
          closeNow(4001, 'Relay code revoked');
          return;
        }
        live.remoteAccessService.revokeExpiredPairingRelayCodes();
        if (!live.remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
          closeNow(4001, 'Relay code revoked');
          return;
        }
      }
      const livePrincipal = auth.revalidateStoredPrincipal({
        rawToken: ws.data.rawToken,
        principal: ws.data.principal,
        authSource: ws.data.authSource,
      });
      if (!livePrincipal) {
        closeNow(4001, 'Unauthorized');
        return;
      }
      ws.data.principal = livePrincipal;
      ws.data.refreshAuthCache?.(livePrincipal);
      if (ws.data.kind === 'preview-tunnel') {
        if (!hasPreviewTunnelScope(livePrincipal)) {
          closeNow(4003, 'Preview tunnel scope revoked');
          return;
        }
        ws.data.tunnelSession?.onWsMessage(message);
        return;
      }
      const transport: RequestTransportKind =
        livePrincipal.kind === 'device' || livePrincipal.kind === 'guest' || livePrincipal.kind === 'user'
          ? 'paired-channel'
          : ws.data.isRelayed === true
            ? (ws.data.transport === 'paired-channel' ? 'paired-channel' : 'remote-unpaired')
            : (ws.data.transport ?? 'remote-unpaired');
      let raw = typeof message === 'string' ? message : Buffer.from(message).toString('utf8');
      let isSubscribeFrame = false;
      // Inspect parsed JSON whenever idempotencyKey, subscribe, or JSON Unicode escapes (`\uXXXX`)
      // appear so Unicode-escaped methods/keys (e.g. `secretPrompt\u002esubmit`, `idempotency\u004bey`)
      // can NEVER bypass post-parse `idempotencyKey` stripping or subscribe frame ordering.
      // Nothing longer than a chunk is a subscription, and the registry does nothing by a key that hands on a secret, so
      // the pieces of a long message are read only once.
      if (raw.length <= WEBSOCKET_CHUNK_CHARS && (raw.includes('idempotencyKey') || raw.includes('subscribe') || raw.includes('\\u'))) {
        try {
          const parsedFrame = JSON.parse(raw) as Record<string, unknown>;
          if (parsedFrame && typeof parsedFrame === 'object' && !Array.isArray(parsedFrame)) {
            if (parsedFrame['kind'] === 'subscribe') {
              isSubscribeFrame = true;
            }
            if (
              (parsedFrame['kind'] === 'rpc.request' || parsedFrame['kind'] === 'rpc')
              && (parsedFrame['method'] === 'secretPrompt.submit' || parsedFrame['method'] === 'secretPrompt.cancel')
              && 'idempotencyKey' in parsedFrame
            ) {
              const { idempotencyKey: _strippedIdem, ...restFrame } = parsedFrame;
              raw = JSON.stringify(restFrame);
            }
          }
        } catch {
          // Malformed JSON will be rejected downstream by KernelWsHub
        }
      }
      const runWithContext = (): Promise<void> =>
        requestPrincipalStorage.run(livePrincipal, () =>
          requestTransportStorage.run(transport, () =>
            requestRpcTransportStorage.run('ws', () =>
              requestRelayedStorage.run(ws.data.isRelayed === true, () =>
                requestOriginStorage.run(ws.data.allowedOrigin ?? null, () =>
                  ws.data.handlers?.onMessage(raw) ?? Promise.resolve(),
                ),
              ),
            ),
          ),
        );
      if (isSubscribeFrame) {
        // Before anything else waits for this connection, so that it goes out whole however much it is.
        const shown = ws.data.hasSubscribed ? undefined : daemon.pluginHost.screen.noteFor(livePrincipal, daemon.clockNow());
        if (shown) ws.data.liveWsClient?.sendCustomEvent(shown);
        ws.data.hasSubscribed = true;
        const prev = pendingSubscribeBySocket.get(ws.data);
        const next: Promise<void> = (prev ? prev.catch(() => {}) : Promise.resolve())
          .then(() => {
            if (live.daemonStopped || sink.isClosed() || !ws.data.handlers) return;
            return runWithContext();
          })
          .catch(() => {
            // Swallow read-worker / teardown rejections cleanly on shutdown or disconnect
          })
          .finally(() => {
            if (pendingSubscribeBySocket.get(ws.data) === next) {
              pendingSubscribeBySocket.delete(ws.data);
            }
          });
        pendingSubscribeBySocket.set(ws.data, next);
      } else {
        const inflightSubscribe = pendingSubscribeBySocket.get(ws.data);
        const task = inflightSubscribe
          ? inflightSubscribe.then(() => {
              if (live.daemonStopped || sink.isClosed() || !ws.data.handlers) return;
              return runWithContext();
            })
          : runWithContext();
        void task.catch(() => {
          // Swallow read-worker / teardown rejections cleanly on shutdown or disconnect
        });
      }
    },
    drain(ws) {
      if (ws.data.kind === 'preview-tunnel') {
        ws.data.tunnelSession?.onWsDrain();
        return;
      }
      ws.data.previewSocket?.hasRoom();
      ws.data.outbox?.notifyDrain();
    },
    close(ws) {
      ws.data.previewSocket?.closed();
      ws.data.invalidateAuthCache?.();
      ws.data.invalidateAuthCache = undefined;
      ws.data.refreshAuthCache = undefined;
      if (ws.data.tunnelSession) {
        const ts = ws.data.tunnelSession;
        ws.data.tunnelSession = undefined;
        activePreviewTunnels.delete(ts);
        ts.close(1000, 'WebSocket closed');
      }
      ws.data.handlers?.onClose();
      ws.data.handlers = undefined;
      if (ws.data.deviceWsEntry) {
        auth.activeDeviceWsEntries.delete(ws.data.deviceWsEntry);
        const remoteSignalId = ws.data.remotePowerSignalId ?? `ws_${ws.data.deviceWsEntry.deviceId}`;
        ws.data.remotePowerSignalId = undefined;
        if (activeRemotePowerIds.has(remoteSignalId)) {
          activeRemotePowerIds.delete(remoteSignalId);
          if (live.powerManager) {
            void live.powerManager.setWorkSignal({
              signal: 'activeRemoteSessions',
              action: 'decrement',
              id: remoteSignalId,
            }).catch(() => {});
          }
        }
        ws.data.deviceWsEntry = undefined;
      }
      if (ws.data.relayCodeEntry) {
        auth.activeRelayCodeWsEntries.delete(ws.data.relayCodeEntry);
        ws.data.relayCodeEntry = undefined;
      }
      if (ws.data.cookieId) {
        const set = auth.activeCookieWsClosers.get(ws.data.cookieId);
        if (set) {
          if (ws.data.cookieCloser) {
            set.delete(ws.data.cookieCloser);
            ws.data.cookieCloser = undefined;
          }
          if (set.size === 0) auth.activeCookieWsClosers.delete(ws.data.cookieId);
        }
      }
      if (ws.data.liveWsClient) {
        auth.activeLiveWsClients.delete(ws.data.liveWsClient);
        ws.data.liveWsClient = undefined;
      }
      if (ws.data.outbox) {
        auth.activeWsOutboxes.delete(ws.data.outbox);
        ws.data.outbox.close();
        ws.data.outbox = undefined;
      }
    },
  };
}
