import { Database } from 'bun:sqlite';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { RemoteAccessService } from '@goodvibes/mod-remote-access';
import {
  describeStepUpRefusal,
  STEP_UP_ASSERTION_HEADER,
} from '../opt-in-ports.ts';
import { redactLocalText } from '@goodvibes/redaction';
import { chmodPrivateFile, createContainedKeychainRunner } from '@goodvibes/sandbox';
import { exportEncryptedHomeBackup } from '@goodvibes/secrets';
import {
  isRelayedHttpRequest,
  relayStepUpVerifiedStorage,
  securityHeaders,
  type AuthPrincipal,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import type { HttpRequestContext } from './loopback-uid.ts';
import type { HttpRequestHelpers } from './shared.ts';

const MAX_BACKUP_EXPORT_BODY_BYTES = 16 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

const BackupExportBodySchema = z.object({
  passphrase: z.string().min(1, 'passphrase must be a non-empty string').max(4096, 'passphrase is too long'),
  includeCodeIndexes: z.boolean().optional(),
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

function escapeSqliteStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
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

function createTempFileCleanupStream(
  filePath: string,
  signal: AbortSignal,
  cleanupWorkDir: () => void,
): ReadableStream<Uint8Array> {
  let fd: number | null = openSync(filePath, 'r');
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', onAbort);
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
      fd = null;
    }
    cleanupWorkDir();
  };
  const onAbort = (): void => { finish(); };
  if (signal.aborted) {
    finish();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (finished || fd === null || signal.aborted) {
        finish();
        try { controller.close(); } catch { /* ignore */ }
        return;
      }
      try {
        const buf = new Uint8Array(STREAM_CHUNK_BYTES);
        const bytesRead = readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null);
        if (bytesRead <= 0) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(bytesRead === STREAM_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel() {
      finish();
    },
  });
}

export function createBackupRouteHandlers(daemon: DaemonContext): BackupRouteHandlers {
  const { dataDir, options, sink, live, auth, secretValuesProvider } = daemon;

  const verifyMandatoryRelayedBackupStepUp = async (input: {
    readonly req: Request;
    readonly boundPort: number;
    readonly validatedOrigin: string | null;
  }): Promise<Response | null> => {
    if (!live.remoteAccessService) {
      const guidance = describeStepUpRefusal('no-credentials-registered');
      return jsonNoStore(
        {
          ok: false,
          code: 'STEP_UP_REQUIRED',
          refusalCode: 'no-credentials-registered',
          nextAction: guidance.nextAction,
          next: guidance.next,
          message: 'WebAuthn step-up is required for relayed backup export, but mod-remote-access is disabled.',
        },
        428,
      );
    }
    const assertionHeader =
      input.req.headers.get(STEP_UP_ASSERTION_HEADER)
      ?? input.req.headers.get('x-goodvibes-step-up-assertion')
      ?? undefined;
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
          path: '/api/backup/export',
          principalId: 'owner',
          ...(activeRid ? { rendezvousId: activeRid } : {}),
        },
        expectedOrigin: expectedOrigins,
        expectedRpId,
        assertionHeader,
        requireUserVerification: true,
      });
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return jsonNoStore(
        { ok: false, code: 'STEP_UP_REQUIRED', message: 'WebAuthn step-up verification failed.' },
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
          message: 'Daemon relay identity rotated during step-up verification; mint a fresh challenge and retry.',
        },
        428,
      );
    }
    return null;
  };

  const handleBackupExport: BackupRouteHandlers['handleBackupExport'] = async (req, httpCtx, helpers) => {
    const { allowedCorsOrigin, withCors, isAllowedForRequest, classifyRequestTransport } = helpers;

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
      return withCors(jsonNoStore({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, 403));
    }

    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);

    if (!isStrictOwnerPrincipal(authRes.principal)) {
      return withCors(
        jsonNoStore(
          {
            ok: false,
            code: 'FORBIDDEN',
            message: 'Backup export requires owner authentication; paired devices, peers, and continuations are not permitted.',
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

    const reqTransport = classifyRequestTransport(liveAuth);
    const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
    if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
      const stepUpBlock = await verifyMandatoryRelayedBackupStepUp({
        req,
        boundPort: httpCtx.boundPort,
        validatedOrigin: allowedCorsOrigin,
      });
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

    const workDir = mkdtempSync(join(tmpdir(), 'gvbackup-online-'));
    chmodSync(workDir, 0o700);
    let workDirCleaned = false;
    let handoffToStream = false;
    const cleanupWorkDir = (): void => {
      if (workDirCleaned) return;
      workDirCleaned = true;
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup
      }
    };

    try {
      // 1. Capture consistent online SQLite snapshots via VACUUM INTO inside 0700 workDir
      sink.flushStreamingDeltas();
      const gvSnapPath = join(workDir, 'goodvibes.db');
      sink.db.exec(`VACUUM INTO '${escapeSqliteStringLiteral(gvSnapPath)}';`);
      chmodPrivateFile(gvSnapPath);

      let decSnapPath: string | undefined;
      const decisionsLivePath = join(dataDir, 'decisions.db');
      if (existsSync(decisionsLivePath)) {
        const decSt = lstatSync(decisionsLivePath);
        if (!decSt.isSymbolicLink() && decSt.isFile()) {
          decSnapPath = join(workDir, 'decisions.db');
          const decDb = new Database(decisionsLivePath);
          try {
            decDb.exec('PRAGMA busy_timeout = 5000;');
            decDb.exec('PRAGMA trusted_schema = OFF;');
            decDb.exec(`VACUUM INTO '${escapeSqliteStringLiteral(decSnapPath)}';`);
          } finally {
            decDb.close();
          }
          chmodPrivateFile(decSnapPath);
        }
      }

      // 2. Build portable AEAD-encrypted .gvbackup archive without acquiring offline writer lock
      const outFile = join(workDir, 'goodvibes-backup.gvbackup');
      const exportResult = await exportEncryptedHomeBackup({
        dataDir,
        outFile,
        passphrase: parsedBody.data.passphrase,
        ...(parsedBody.data.includeCodeIndexes !== undefined
          ? { includeCodeIndexes: parsedBody.data.includeCodeIndexes }
          : {}),
        dbSnapshots: {
          goodvibesDb: gvSnapPath,
          ...(decSnapPath !== undefined ? { decisionsDb: decSnapPath } : {}),
        },
        allowWithoutLock: true,
        secretsStoreOptions: {
          keychainRunner: createContainedKeychainRunner(),
          ...(options.keyStorage !== undefined ? { keyStorage: options.keyStorage } : {}),
        },
      });

      // Immediately remove intermediate unencrypted SQLite snapshots before streaming encrypted output
      try { rmSync(gvSnapPath, { force: true }); } catch { /* ignore */ }
      if (decSnapPath) {
        try { rmSync(decSnapPath, { force: true }); } catch { /* ignore */ }
      }

      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (live.daemonStopped || sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }

      const stream = createTempFileCleanupStream(outFile, req.signal, cleanupWorkDir);
      handoffToStream = true;
      const headers = new Headers(securityHeaders());
      headers.set('Content-Type', 'application/octet-stream');
      headers.set('Content-Disposition', 'attachment; filename="goodvibes-backup.gvbackup"');
      headers.set('Content-Length', String(exportResult.bytesWritten));
      headers.set('Cache-Control', 'no-store');
      headers.set('X-Content-Type-Options', 'nosniff');
      if (allowedCorsOrigin) {
        headers.set('Access-Control-Expose-Headers', 'Content-Disposition');
      }
      return withCors(new Response(stream, { status: 200, headers }));
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactLocalText(rawMsg, [...secretValuesProvider(), parsedBody.data.passphrase]);
      return withCors(jsonNoStore({ ok: false, code: 'BACKUP_EXPORT_FAILED', message: safeMsg }, 500));
    } finally {
      if (!handoffToStream) {
        cleanupWorkDir();
      }
    }
  };

  const handleBackupImportRefusal: BackupRouteHandlers['handleBackupImportRefusal'] = (helpers) =>
    helpers.withCors(
      jsonNoStore(
        {
          ok: false,
          code: 'BACKUP_IMPORT_OFFLINE_ONLY',
          message:
            'Backup import is strictly offline and cannot be invoked over HTTP or remote relay. Stop the daemon and run `goodvibes backup import` locally.',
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
