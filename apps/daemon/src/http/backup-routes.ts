import { resolve } from 'node:path';
import { z } from 'zod';
import type { RemoteAccessService } from '@goodvibes/mod-remote-access';
import {
  describeStepUpRefusal,
  STEP_UP_ASSERTION_HEADER,
} from '../opt-in-ports.ts';
import { redactLocalText } from '@goodvibes/redaction';
import { createContainedKeychainRunner } from '@goodvibes/sandbox';
import { BACKUP_BYTES_HEADER, openEncryptedHomeBackup, type HomeBackup } from '@goodvibes/secrets';
import {
  isRelayedHttpRequest,
  relayStepUpVerifiedStorage,
  securityHeaders,
  whyNot,
  type AuthPrincipal,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import { PASSKEY_NOT_CHECKED, PASSKEYS_ARE_OFF, RELAY_KEY_IS_NEW } from '../passkey-gate.ts';
import type { HttpRequestContext } from './loopback-uid.ts';
import { notItsAddress, type HttpRequestHelpers } from './shared.ts';

const MAX_BACKUP_EXPORT_BODY_BYTES = 16 * 1024;

const BackupExportBodySchema = z.object({
  passphrase: z.string().min(1, 'passphrase must be a non-empty string').max(4096, 'passphrase is too long'),
  includeCodeIndexes: z.boolean().optional(),
  /** How much space is free where the backup is to go. */
  freeBytes: z.number().int().nonnegative().optional(),
});

export interface BackupRouteHandlers {
  readonly handleBackupExport: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response>;
  readonly handleBackupImportRefusal: (helpers: HttpRequestHelpers) => Response;
}

function isStrictOwnerPrincipal(principal: AuthPrincipal): boolean {
  return (
    principal.kind === 'owner'
    && principal.sessionId === undefined
    && principal.authSource !== 'continuation'
  );
}

function jsonNoStore(
  body: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...securityHeaders(),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
  });
}

async function readBoundedTextBody(
  req: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly status: 400 | 413 | 499; readonly code: string; readonly message: string }> {
  const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Backup export request body exceeds limit' };
  }
  if (!req.body) {
    return { ok: false, status: 400, code: 'INVALID_BODY', message: 'Request body is required' };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      if (req.signal.aborted) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 499, code: 'CLIENT_CLOSED', message: 'Client Closed Request' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Backup export request body exceeds limit' };
      }
      chunks.push(value);
    }
  } catch {
    if (req.signal.aborted) {
      return { ok: false, status: 499, code: 'CLIENT_CLOSED', message: 'Client Closed Request' };
    }
    return { ok: false, status: 400, code: 'INVALID_BODY', message: 'Failed to read request body' };
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8', { fatal: false }).decode(combined) };
}

/** The backup is packed and sealed as fast as it is taken. `close` is called once, however it ends. */
function streamOf(backup: HomeBackup, close: () => void): ReadableStream<Uint8Array> {
  const pieces = backup.pieces();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await pieces.next();
        if (!done) {
          controller.enqueue(value);
          return;
        }
        close();
        controller.close();
      } catch (err) {
        close();
        controller.error(err);
      }
    },
    async cancel() {
      await pieces.return(undefined).catch(() => {});
      close();
    },
  });
}

const EXPORT_PATH = '/api/backup/export';

interface StepUpInput {
  readonly boundPort: number;
  readonly validatedOrigin: string | null;
  readonly assertionHeader: string | undefined;
}

const assertionOf = (req: Request): string | undefined =>
  req.headers.get(STEP_UP_ASSERTION_HEADER) ?? req.headers.get('x-goodvibes-step-up-assertion') ?? undefined;

async function verifyBackupStepUpBySetting(helpers: HttpRequestHelpers, principal: AuthPrincipal, input: StepUpInput): Promise<Response | null> {
  const denial = await helpers.evaluateHttpRouteStepUp({ principal, bindingMethod: 'POST', bindingPath: EXPORT_PATH, ...input, isRelayed: false });
  return denial && jsonNoStore({ ...denial }, denial.status);
}

export function createBackupRouteHandlers(daemon: DaemonContext): BackupRouteHandlers {
  const { dataDir, dbPath, options, sink, live, auth, secretValuesProvider } = daemon;

  /** Through the relay the passkey is always asked for, whatever the setting says. */
  const verifyMandatoryRelayedBackupStepUp = async (input: StepUpInput): Promise<Response | null> => {
    if (!live.remoteAccessService) {
      const guidance = describeStepUpRefusal('no-credentials-registered');
      return jsonNoStore(
        {
          ok: false,
          code: 'STEP_UP_REQUIRED',
          refusalCode: 'no-credentials-registered',
          nextAction: guidance.nextAction,
          next: guidance.next,
          message: PASSKEYS_ARE_OFF,
        },
        428,
      );
    }
    const { expectedOrigins, expectedRpId } = auth.resolveStepUpWebAuthnExpectations(
      input.boundPort,
      input.validatedOrigin,
    );
    const activeRid = live.relayReachabilityController?.rendezvousId ?? undefined;
    let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
    try {
      decision = await live.remoteAccessService.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding: {
          method: 'POST',
          path: EXPORT_PATH,
          principalId: 'owner',
          ...(activeRid ? { rendezvousId: activeRid } : {}),
        },
        expectedOrigin: expectedOrigins,
        expectedRpId,
        assertionHeader: input.assertionHeader,
        requireUserVerification: true,
      });
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return jsonNoStore(
        { ok: false, code: 'STEP_UP_REQUIRED', message: PASSKEY_NOT_CHECKED },
        428,
      );
    }
    if (live.daemonStopped || sink.isClosed()) {
      return new Response('Service Unavailable', { status: 503 });
    }
    if (!decision.allowed) {
      return jsonNoStore(
        {
          ok: false,
          code: 'STEP_UP_REQUIRED',
          message: decision.reason,
          ...(decision.refusalCode ? { refusalCode: decision.refusalCode } : {}),
          ...(decision.nextAction ? { nextAction: decision.nextAction } : {}),
          ...(decision.next ? { next: decision.next } : {}),
        },
        428,
      );
    }
    const postRid = live.relayReachabilityController?.rendezvousId ?? undefined;
    if (postRid !== activeRid) {
      const guidance = describeStepUpRefusal('binding-mismatch');
      return jsonNoStore(
        {
          ok: false,
          code: 'STEP_UP_REQUIRED',
          refusalCode: 'binding-mismatch',
          nextAction: guidance.nextAction,
          next: guidance.next,
          message: RELAY_KEY_IS_NEW,
        },
        428,
      );
    }
    return null;
  };

  const handleBackupExport: BackupRouteHandlers['handleBackupExport'] = async (req, httpCtx, helpers) => {
    const { allowedCorsOrigin, withCors, isAllowedForRequest } = helpers;

    if (req.signal.aborted) {
      return withCors(new Response('Client Closed Request', { status: 499 }));
    }

    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth =
      !syncAuthRes
      && !auth.hasExplicitBearerAuth(req.headers)
      && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) {
      return withCors(jsonNoStore({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, 401));
    }

    if (!isAllowedForRequest(authRes.viaCookie)) {
      return withCors(jsonNoStore({ ok: false, code: 'FORBIDDEN_ORIGIN', message: notItsAddress(live) }, 403));
    }

    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);

    if (!isStrictOwnerPrincipal(authRes.principal)) {
      return withCors(
        jsonNoStore(
          {
            ok: false,
            code: 'FORBIDDEN',
            message: whyNot(authRes.principal),
          },
          403,
        ),
      );
    }

    const rawContentType = req.headers.get('content-type') ?? '';
    const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mediaType !== 'application/json') {
      return withCors(
        jsonNoStore(
          { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' },
          415,
        ),
      );
    }

    const bodyRead = await readBoundedTextBody(req, MAX_BACKUP_EXPORT_BODY_BYTES);
    if (!bodyRead.ok) {
      if (bodyRead.status === 499) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      return withCors(jsonNoStore({ ok: false, code: bodyRead.code, message: bodyRead.message }, bodyRead.status));
    }
    if (req.signal.aborted) {
      return withCors(new Response('Client Closed Request', { status: 499 }));
    }
    if (live.daemonStopped || sink.isClosed()) {
      return withCors(new Response('Service Unavailable', { status: 503 }));
    }

    const postBodyAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
    if (!auth.isSameAuthContinuity(authRes, postBodyAuth)) {
      return withCors(jsonNoStore({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, 401));
    }
    const postBodyBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
    if (postBodyBadRelay) return withCors(postBodyBadRelay);

    let liveAuth = postBodyAuth;
    if (!isStrictOwnerPrincipal(liveAuth.principal)) {
      return withCors(
        jsonNoStore(
          { ok: false, code: 'FORBIDDEN', message: 'Backup export requires owner authentication.' },
          403,
        ),
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(bodyRead.text);
    } catch {
      return withCors(jsonNoStore({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, 400));
    }
    const parsedBody = BackupExportBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      return withCors(
        jsonNoStore(
          {
            ok: false,
            code: 'INVALID_PARAMS',
            message: parsedBody.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
          },
          400,
        ),
      );
    }

    const isRelayed = isRelayedHttpRequest(req.headers);
    if ((isRelayed || helpers.shouldRequireStepUp(false)) && relayStepUpVerifiedStorage.getStore() !== true) {
      const input = { boundPort: httpCtx.boundPort, validatedOrigin: allowedCorsOrigin, assertionHeader: assertionOf(req) };
      const stepUpBlock = isRelayed ? await verifyMandatoryRelayedBackupStepUp(input) : await verifyBackupStepUpBySetting(helpers, liveAuth.principal, input);
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (live.daemonStopped || sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      if (stepUpBlock) return withCors(stepUpBlock);

      const postStepUpAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
      if (!auth.isSameAuthContinuity(authRes, postStepUpAuth)) {
        return withCors(jsonNoStore({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, 401));
      }
      const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
      liveAuth = postStepUpAuth;
      if (!isStrictOwnerPrincipal(liveAuth.principal)) {
        return withCors(
          jsonNoStore(
            { ok: false, code: 'FORBIDDEN', message: 'Backup export requires owner authentication.' },
            403,
          ),
        );
      }
    }

    let close = (): void => {};
    let isHandedOver = false;
    try {
      sink.flushStreamingDeltas();
      // The home folder is this service's own, so nobody else has to be kept out of it.
      const opened = await openEncryptedHomeBackup({
        dataDir,
        ...(dbPath !== ':memory:' && resolve(dbPath) !== resolve(dataDir, 'goodvibes.db') ? { mainDatabase: resolve(dbPath) } : {}),
        passphrase: parsedBody.data.passphrase,
        includeCodeIndexes: parsedBody.data.includeCodeIndexes,
        allowWithoutLock: true,
        secretsStoreOptions: {
          keychainRunner: createContainedKeychainRunner(),
          ...(options.keyStorage !== undefined ? { keyStorage: options.keyStorage } : {}),
        },
        signal: req.signal,
      });
      close = opened.close;
      await opened.backup.expectToFit(parsedBody.data.freeBytes, 'where it is to go');

      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (live.daemonStopped || sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }

      const headers = new Headers(securityHeaders());
      headers.set('Content-Type', 'application/octet-stream');
      headers.set('Content-Disposition', 'attachment; filename="goodvibes-backup.gvbackup"');
      headers.set(BACKUP_BYTES_HEADER, String(opened.backup.bytes));
      headers.set('Cache-Control', 'no-store');
      headers.set('X-Content-Type-Options', 'nosniff');
      if (allowedCorsOrigin) {
        headers.set('Access-Control-Expose-Headers', `Content-Disposition, ${BACKUP_BYTES_HEADER}`);
      }
      const answer = withCors(new Response(streamOf(opened.backup, close), { status: 200, headers }));
      isHandedOver = true;
      return answer;
    } catch (err) {
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactLocalText(rawMsg, [...secretValuesProvider(), parsedBody.data.passphrase]);
      return withCors(jsonNoStore({ ok: false, code: 'BACKUP_EXPORT_FAILED', message: safeMsg }, 500));
    } finally {
      if (!isHandedOver) close();
    }
  };

  const handleBackupImportRefusal: BackupRouteHandlers['handleBackupImportRefusal'] = (helpers) =>
    helpers.withCors(
      jsonNoStore(
        {
          ok: false,
          code: 'BACKUP_IMPORT_OFFLINE_ONLY',
          message:
            'A backup can only be imported on the computer itself, while GoodVibes is stopped: goodvibes service stop, then goodvibes backup import <file>',
        },
        405,
        { Allow: '' },
      ),
    );

  return {
    handleBackupExport,
    handleBackupImportRefusal,
  };
}
