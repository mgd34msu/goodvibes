import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesError } from '@goodvibes/engine/errors';
import { jsonErrorResponse, readServiceErrorResponse } from './error-response.js';
import { parseStrictContentLength } from './content-length.js';

export type ArtifactUploadFieldMap = Record<string, unknown>;

/** The kinds an artifact is stored as; a request naming another kind is refused. */
export const ARTIFACT_KINDS = ['file', 'image', 'audio', 'video', 'document', 'archive', 'data'] as const;
export type ArtifactKind = typeof ARTIFACT_KINDS[number];
export type ArtifactAcquisitionMode = 'inline-data' | 'local-path' | 'remote-fetch' | 'unknown';
export type ArtifactFetchMode = 'not-applicable' | 'public-only' | 'allow-private-hosts' | 'unknown';

export function isArtifactKind(value: string): value is ArtifactKind {
  return (ARTIFACT_KINDS as readonly string[]).includes(value);
}

/** One artifact from inline data, text, a local path or a URI. */
export interface ArtifactCreateRequest {
  readonly kind?: ArtifactKind | undefined;
  readonly mimeType?: string | undefined;
  readonly filename?: string | undefined;
  readonly dataBase64?: string | undefined;
  readonly text?: string | undefined;
  readonly path?: string | undefined;
  readonly uri?: string | undefined;
  readonly sourceUri?: string | undefined;
  readonly retentionMs?: number | undefined;
  readonly acquisitionMode?: ArtifactAcquisitionMode | undefined;
  readonly fetchMode?: ArtifactFetchMode | undefined;
  readonly allowPrivateHosts?: boolean | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
}

export interface ArtifactStreamCreateRequest {
  readonly stream:
    | ReadableStream<Uint8Array>
    | AsyncIterable<Uint8Array | Buffer | string>
    | Iterable<Uint8Array | Buffer | string>;
  readonly kind?: ArtifactKind | undefined;
  readonly mimeType?: string | undefined;
  readonly filename?: string | undefined;
  readonly sourceUri?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly retentionMs?: number | undefined;
  readonly acquisitionMode?: ArtifactAcquisitionMode | undefined;
  readonly fetchMode?: ArtifactFetchMode | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
}

/** Function-typed properties, so the platform's store is checked against them strictly. */
export interface ArtifactStoreUploadLike {
  readonly create: (input: ArtifactCreateRequest) => Promise<unknown>;
  readonly getMaxBytes?: (() => number) | undefined;
  readonly createFromStream?: ((input: ArtifactStreamCreateRequest) => Promise<unknown>) | undefined;
  /** Removes a stored artifact; a route that stored one and then failed to use it removes it. */
  readonly delete?: ((id: string) => unknown) | undefined;
}

/**
 * Checks an upload's fields before anything is stored. Returns the refusal to
 * answer with, or undefined to store the upload.
 */
export type ArtifactUploadFieldCheck = (fields: ArtifactUploadFieldMap) => Response | undefined;

export interface ArtifactUploadResult {
  readonly artifact: unknown;
  readonly artifactId: string;
  readonly fields: ArtifactUploadFieldMap;
}

interface UploadFileLike {
  readonly name?: string | undefined;
  readonly type?: string | undefined;
  readonly size?: number | undefined;
  stream(): ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

const JSON_FIELD_NAMES = new Set(['metadata', 'target', 'options']);
const MAX_MULTIPART_FIELD_BYTES = 1024 * 1024;
const MAX_MULTIPART_BODY_OVERHEAD_BYTES = MAX_MULTIPART_FIELD_BYTES;
const MAX_MULTIPART_FIELDS = 128;

function artifactUploadError(message: string, options: { readonly status?: number; readonly code?: string } = {}): GoodVibesError {
  return new GoodVibesError(message, {
    category: 'bad_request',
    source: 'runtime',
    operation: 'daemon.artifactUpload',
    // A refused upload is the caller's to fix, so the error carries its own status
    // and answering it needs no reading of its wording.
    status: options.status ?? 400,
    code: options.code ?? 'ARTIFACT_UPLOAD_INVALID_REQUEST',
  });
}

function artifactSizeError(maxBytes: number, message?: string): GoodVibesError {
  return artifactUploadError(message ?? `Artifact exceeds the ${maxBytes}-byte limit.`, {
    status: 413,
    code: 'ARTIFACT_UPLOAD_TOO_LARGE',
  });
}

/** How much of an unwanted request body is read off the wire, and for how long, before the reader is cancelled. */
const MAX_DRAIN_BYTES = 1024 * 1024;
const MAX_DRAIN_MS = 2000;

/**
 * Reads and discards the rest of a request body, up to a bound.
 *
 * Bun (and Node) keep-alive connection reuse depends on the previous
 * request's body having been fully read off the wire. `stream.cancel()`
 * signals "stop delivering chunks to me" but does not, in practice, drain the
 * underlying connection buffer, leaving the connection's NEXT request
 * stalled for several seconds waiting for the runtime to notice the
 * connection is actually free (verified directly against a bare
 * `Bun.serve()`, no platform code involved: cancelling left a follow-up request on
 * the same connection stuck for ~12s; fully draining resolved it to ~0ms).
 * So a body that is merely a little over the cap is read to its end. A sender
 * that keeps going past the bound (an endless chunked body, or a huge declared
 * length) is not waited for: the reader is cancelled, which closes the
 * connection, so the 413 or 400 is answered instead of never arriving.
 * Best-effort: a drain failure must not mask the original error.
 */
async function drainReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limits: { readonly bytes: number; readonly ms: number } = { bytes: MAX_DRAIN_BYTES, ms: MAX_DRAIN_MS },
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), limits.ms); });
  let drained = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === 'timeout') break;
      if (next.done) return;
      drained += next.value.byteLength;
      if (drained >= limits.bytes) break;
    }
  } catch {
    // Best-effort.
    return;
  } finally {
    clearTimeout(timer);
  }
  await reader.cancel().catch(() => undefined);
}

async function drainUnreadBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  const reader = body.getReader();
  try {
    await drainReader(reader);
  } finally {
    reader.releaseLock();
  }
}

async function earlyOversizeResponse(maxBytes: number, body: ReadableStream<Uint8Array> | null): Promise<Response> {
  await drainUnreadBody(body);
  return jsonErrorResponse({ error: `Artifact exceeds the ${maxBytes}-byte limit.` }, { status: 413 });
}

export function isJsonContentType(contentType: string | null): boolean {
  const lower = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return lower === '' || lower === 'application/json' || lower.endsWith('+json');
}

export function isArtifactUploadRequest(req: Request): boolean {
  return !isJsonContentType(req.headers.get('content-type'));
}

export async function createArtifactFromUploadRequest(
  artifactStore: ArtifactStoreUploadLike,
  req: Request,
  checkFields?: ArtifactUploadFieldCheck,
): Promise<ArtifactUploadResult | Response> {
  const contentType = req.headers.get('content-type') ?? '';
  try {
    if (contentType.toLowerCase().includes('multipart/form-data')) {
      return await createArtifactFromMultipart(artifactStore, req, checkFields);
    }
    return await createArtifactFromRawBody(artifactStore, req, checkFields);
  } catch (error) {
    // Every refusal below is a thrown error that carries its own status (400, 413);
    // anything else is the store failing, which is a server fault.
    return readServiceErrorResponse(error);
  }
}

function parseUploadField(name: string, value: string): unknown {
  const trimmed = value.trim();
  if (JSON_FIELD_NAMES.has(name)) {
    return parseJsonField(trimmed, name);
  }
  if (name === 'tags') {
    if (trimmed.startsWith('[')) {
      const parsed = parseJsonField(trimmed, name);
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
    }
    return trimmed.split(',').map((entry) => entry.trim()).filter(Boolean);
  }
  if (name === 'allowPrivateHosts') return trimmed === 'true' || trimmed === '1' || trimmed === 'yes';
  if (name === 'retentionMs') {
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) throw artifactUploadError('retentionMs must be a number of milliseconds.');
    return parsed;
  }
  return value;
}

function parseJsonField(value: string, fieldName: string): unknown {
  if (!value) return {};
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw artifactUploadError(`Invalid JSON in upload field ${fieldName}.`);
  }
}

function readStringField(fields: ArtifactUploadFieldMap, key: string): string | undefined {
  const value = fields[key]!;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readNumberField(fields: ArtifactUploadFieldMap, key: string): number | undefined {
  const value = fields[key]!;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readMetadata(fields: ArtifactUploadFieldMap): Record<string, unknown> {
  const metadata = fields.metadata;
  return typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : {};
}

function readArtifactId(artifact: unknown): string | Response {
  if (typeof artifact === 'object' && artifact !== null) {
    const id = (artifact as { readonly id?: unknown }).id;
    if (typeof id === 'string' && id.trim().length > 0) return id;
  }
  return jsonErrorResponse({ error: 'Artifact store returned an artifact without an id.' }, { status: 500 });
}

function isFileLike(value: unknown): value is UploadFileLike {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { readonly stream?: unknown }).stream === 'function'
    && typeof (value as { readonly arrayBuffer?: unknown }).arrayBuffer === 'function';
}

async function createArtifactFromMultipart(
  artifactStore: ArtifactStoreUploadLike,
  req: Request,
  checkFields: ArtifactUploadFieldCheck | undefined,
): Promise<ArtifactUploadResult | Response> {
  if (req.body) return createArtifactFromStreamingMultipart(artifactStore, req, checkFields);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonErrorResponse({ error: 'Invalid multipart upload.' }, { status: 400 });
  }

  const fields: ArtifactUploadFieldMap = {};
  let file: UploadFileLike | null = null;
  let fieldCount = 0;
  let totalFieldBytes = 0;
  for (const [name, value] of form.entries() as Iterable<[string, unknown]>) {
    if (typeof value === 'string') {
      fieldCount += 1;
      if (fieldCount > MAX_MULTIPART_FIELDS) {
        return jsonErrorResponse({ error: `Multipart upload exceeds the ${MAX_MULTIPART_FIELDS}-field limit.` }, { status: 413 });
      }
      const fieldBytes = Buffer.byteLength(value, 'utf8');
      if (fieldBytes > MAX_MULTIPART_FIELD_BYTES) {
        return jsonErrorResponse({ error: `Multipart field ${name} is too large.` }, { status: 413 });
      }
      totalFieldBytes += fieldBytes;
      if (totalFieldBytes > MAX_MULTIPART_BODY_OVERHEAD_BYTES) {
        return jsonErrorResponse({ error: `Multipart fields exceed the ${MAX_MULTIPART_BODY_OVERHEAD_BYTES}-byte limit.` }, { status: 413 });
      }
      try {
        const parsed = parseUploadField(name, value);
        if (parsed !== undefined) fields[name] = parsed;
      } catch (error) {
        return jsonErrorResponse({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
      }
      continue;
    }
    if (!file && isFileLike(value)) {
      file = value;
    }
  }

  if (!file) return jsonErrorResponse({ error: 'Multipart upload requires a file field.' }, { status: 400 });
  const refused = checkFields?.(fields);
  if (refused) return refused;
  const maxBytes = artifactStore.getMaxBytes?.();
  if (typeof maxBytes === 'number' && typeof file.size === 'number' && file.size > maxBytes) {
    return jsonErrorResponse({ error: `Artifact exceeds the ${maxBytes}-byte limit.` }, { status: 413 });
  }
  // Some FormData implementations omit `File.size`; createFromStream performs
  // the authoritative streaming byte-count check for those uploads.
  const artifact = await createArtifactFromStream(artifactStore, {
    stream: file.stream(),
    fields,
    filename: readStringField(fields, 'filename') ?? file.name,
    mimeType: readStringField(fields, 'mimeType') ?? file.type,
    sizeBytes: typeof file.size === 'number' ? file.size : undefined,
    maxBytes,
  });
  const artifactId = readArtifactId(artifact);
  return artifactId instanceof Response ? artifactId : { artifact, artifactId, fields };
}

async function createArtifactFromStreamingMultipart(
  artifactStore: ArtifactStoreUploadLike,
  req: Request,
  checkFields: ArtifactUploadFieldCheck | undefined,
): Promise<ArtifactUploadResult | Response> {
  let spooled: MultipartUploadSpool | null = null;
  try {
    spooled = await spoolMultipartUpload(req, artifactStore.getMaxBytes?.());
    const refused = checkFields?.(spooled.fields);
    if (refused) return refused;
    const artifact = await createArtifactFromStream(artifactStore, {
      stream: readFileChunks(spooled.filePath),
      fields: spooled.fields,
      filename: readStringField(spooled.fields, 'filename') ?? spooled.filename,
      mimeType: readStringField(spooled.fields, 'mimeType') ?? spooled.mimeType,
      sizeBytes: spooled.sizeBytes,
      maxBytes: artifactStore.getMaxBytes?.(),
    });
    const artifactId = readArtifactId(artifact);
    return artifactId instanceof Response ? artifactId : { artifact, artifactId, fields: spooled.fields };
  } catch (error) {
    // spoolMultipartUpload drains any unread body bytes itself (both the
    // Content-Length precheck and the mid-read catch) before rethrowing, so
    // the connection is left healthy for reuse regardless of which error
    // this is.
    return readServiceErrorResponse(error);
  } finally {
    await spooled?.cleanup();
  }
}

async function createArtifactFromRawBody(
  artifactStore: ArtifactStoreUploadLike,
  req: Request,
  checkFields: ArtifactUploadFieldCheck | undefined,
): Promise<ArtifactUploadResult | Response> {
  if (!req.body) return jsonErrorResponse({ error: 'Raw artifact upload requires a request body.' }, { status: 400 });
  const url = new URL(req.url);
  let fields: ArtifactUploadFieldMap;
  try {
    fields = readFieldsFromSearchParams(url.searchParams);
  } catch (error) {
    // The multipart path refuses the same mistake; storing the upload without the
    // metadata the caller sent would report success for a record that lost it.
    await drainUnreadBody(req.body);
    return readServiceErrorResponse(error);
  }
  const refused = checkFields?.(fields);
  if (refused) {
    await drainUnreadBody(req.body);
    return refused;
  }
  const contentType = req.headers.get('content-type')?.split(';')[0]?.trim();
  const maxBytes = artifactStore.getMaxBytes?.();
  const sizeBytes = readContentLength(req);
  if (typeof maxBytes === 'number' && typeof sizeBytes === 'number' && sizeBytes > maxBytes) {
    return earlyOversizeResponse(maxBytes, req.body);
  }
  const artifact = await createArtifactFromStream(artifactStore, {
    stream: req.body,
    fields,
    filename: readStringField(fields, 'filename')
      ?? req.headers.get('x-goodvibes-filename')?.trim()
      ?? filenameFromContentDisposition(req.headers.get('content-disposition')),
    mimeType: readStringField(fields, 'mimeType') ?? contentType ?? undefined,
    sizeBytes,
    maxBytes,
  });
  const artifactId = readArtifactId(artifact);
  return artifactId instanceof Response ? artifactId : { artifact, artifactId, fields };
}

async function* readFileChunks(path: string): AsyncIterable<Uint8Array> {
  const handle = await open(path, 'r');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      yield buffer.subarray(0, bytesRead);
    }
  } finally {
    await handle.close();
  }
}

function readFieldsFromSearchParams(params: URLSearchParams): ArtifactUploadFieldMap {
  const fields: ArtifactUploadFieldMap = {};
  for (const [name, value] of params.entries()) {
    const parsed = parseUploadField(name, value);
    if (parsed !== undefined) fields[name] = parsed;
  }
  return fields;
}

function readContentLength(req: Request): number | undefined {
  return parseStrictContentLength(req) ?? undefined;
}

function filenameFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  // Minimal RFC 5987 support for filename*=UTF-8''... values. Complex
  // parameter continuations are intentionally unsupported by this lightweight
  // daemon helper; callers should prefer multipart filename metadata.
  const match = header.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
  if (!match?.[1]) return undefined;
  try {
    return decodeURIComponent(match[1].replace(/^"|"$/g, ''));
  } catch {
    return match[1].replace(/^"|"$/g, '');
  }
}

interface MultipartUploadSpool {
  readonly filePath: string;
  readonly filename?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly sizeBytes: number;
  readonly fields: ArtifactUploadFieldMap;
  cleanup(): Promise<void>;
}

interface MultipartPartHeaders {
  readonly name?: string | undefined;
  readonly filename?: string | undefined;
  readonly contentType?: string | undefined;
}

type BoundaryState = 'next' | 'done';

function multipartBoundary(contentType: string): string | null {
  const match = contentType.match(/(?:^|;)\s*boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundary = match?.[1] ?? match?.[2];
  return boundary && boundary.trim().length > 0 ? boundary.trim() : null;
}

function decodeHeaderValue(value: string): string {
  const unquoted = value.trim().replace(/^"|"$/g, '');
  try {
    return decodeURIComponent(unquoted.replace(/^UTF-8''/i, ''));
  } catch {
    return unquoted;
  }
}

function parseMultipartPartHeaders(headerText: string): MultipartPartHeaders {
  const headers = new Map<string, string>();
  for (const line of headerText.split('\r\n')) {
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
  }
  const disposition = headers.get('content-disposition') ?? '';
  const output: { name?: string; filename?: string; contentType?: string } = {};
  // Lightweight multipart parser: supports ordinary parameters without
  // embedded semicolons plus filename*=UTF-8''... values. RFC 5987
  // continuations and semicolons inside quoted values are intentionally out of
  // scope for this daemon helper.
  for (const segment of disposition.split(';').slice(1)) {
    const [rawKey, ...rawValue] = segment.split('=');
    const key = rawKey?.trim().toLowerCase();
    const value = rawValue.join('=');
    if (!key || !value) continue;
    if (key === 'name') output.name = decodeHeaderValue(value);
    if (key === 'filename' || key === 'filename*') output.filename = decodeHeaderValue(value);
  }
  const contentType = headers.get('content-type');
  if (contentType) output.contentType = contentType.split(';')[0]?.trim() ?? '';
  return output;
}

/** Where one multipart upload's file part goes as it is read: a spool file, or a hash. */
interface UploadFileSink {
  write(chunk: Buffer): Promise<void>;
  close(): Promise<void>;
}

interface ParsedMultipartUpload {
  readonly filename?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly sizeBytes: number;
  readonly fields: ArtifactUploadFieldMap;
}

async function spoolMultipartUpload(req: Request, maxFileBytes?: number): Promise<MultipartUploadSpool> {
  let tempDir: string | undefined;
  let filePath: string | undefined;
  const cleanup = async (originalError?: unknown): Promise<void> => {
    if (tempDir !== undefined) await cleanupTempDir(tempDir, originalError);
  };
  try {
    const parsed = await parseMultipartUpload(req, maxFileBytes, async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'goodvibes-upload-'));
      filePath = join(tempDir, `${randomUUID()}.upload`);
      const handle = await open(filePath, 'wx');
      return { write: async (chunk) => { await handle.write(chunk); }, close: () => handle.close() };
    });
    return { filePath: filePath!, ...parsed, cleanup: () => cleanup() };
  } catch (error) {
    await cleanup(error);
    throw error;
  }
}

/** What identifies an upload, whatever its wire encoding: its fields and its file's content hash. */
export interface ArtifactUploadDescription {
  readonly encoding: 'multipart' | 'raw';
  readonly fields: ArtifactUploadFieldMap;
  readonly file: {
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly filename?: string | undefined;
    readonly mimeType?: string | undefined;
  };
}

/**
 * Read an upload request (multipart or raw body) the way the artifact routes
 * read it, keeping its fields and a SHA-256 of its file part instead of the
 * bytes: two encodings of the same upload (another multipart boundary, another
 * field order) describe the same. Reads the body once, a chunk at a time.
 * Refuses (throws) what the routes refuse: a malformed body or a file over
 * `maxFileBytes`.
 */
export async function describeArtifactUpload(req: Request, maxFileBytes?: number): Promise<ArtifactUploadDescription> {
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const hash = createHash('sha256');
    const parsed = await parseMultipartUpload(req, maxFileBytes, async () => ({
      write: async (chunk) => { hash.update(chunk); },
      close: async () => {},
    }));
    return {
      encoding: 'multipart',
      fields: parsed.fields,
      file: { sha256: hash.digest('hex'), sizeBytes: parsed.sizeBytes, ...(parsed.filename ? { filename: parsed.filename } : {}), ...(parsed.mimeType ? { mimeType: parsed.mimeType } : {}) },
    };
  }
  if (!req.body) throw artifactUploadError('Raw artifact upload requires a request body.');
  const contentLength = readContentLength(req);
  if (typeof maxFileBytes === 'number' && typeof contentLength === 'number' && contentLength > maxFileBytes) {
    await drainUnreadBody(req.body);
    throw artifactSizeError(maxFileBytes);
  }
  const fields = readFieldsFromSearchParams(new URL(req.url).searchParams);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const reader = req.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sizeBytes += value.byteLength;
      if (typeof maxFileBytes === 'number' && sizeBytes > maxFileBytes) {
        await drainReader(reader);
        throw artifactSizeError(maxFileBytes);
      }
      hash.update(value);
    }
  } finally {
    releaseReaderLock(reader);
  }
  const filename = req.headers.get('x-goodvibes-filename')?.trim() || filenameFromContentDisposition(req.headers.get('content-disposition'));
  const mimeType = contentType.split(';')[0]?.trim();
  return {
    encoding: 'raw',
    fields,
    file: { sha256: hash.digest('hex'), sizeBytes, ...(filename ? { filename } : {}), ...(mimeType ? { mimeType } : {}) },
  };
}

async function parseMultipartUpload(
  req: Request,
  maxFileBytes: number | undefined,
  openFile: () => Promise<UploadFileSink>,
): Promise<ParsedMultipartUpload> {
  const boundary = multipartBoundary(req.headers.get('content-type') ?? '');
  if (!boundary) throw artifactUploadError('Multipart upload is missing a boundary.');
  if (!req.body) throw artifactUploadError('Multipart upload requires a request body.');
  const contentLength = readContentLength(req);
  if (
    typeof maxFileBytes === 'number'
    && typeof contentLength === 'number'
    && contentLength > maxFileBytes + MAX_MULTIPART_BODY_OVERHEAD_BYTES
  ) {
    await drainUnreadBody(req.body);
    throw artifactSizeError(maxFileBytes);
  }

  const fields: ArtifactUploadFieldMap = {};
  const firstBoundary = Buffer.from(`--${boundary}`);
  const bodyBoundary = Buffer.from(`\r\n--${boundary}`);
  const headerSeparator = Buffer.from('\r\n\r\n');
  const reader = req.body.getReader();
  let buffer = Buffer.alloc(0);
  let fileSeen = false;
  let filename: string | undefined;
  let mimeType: string | undefined;
  let sizeBytes = 0;
  let totalReadBytes = 0;
  let totalNonFileBytes = 0;
  let fieldCount = 0;
  const maxTotalBytes = typeof maxFileBytes === 'number'
    ? maxFileBytes + MAX_MULTIPART_BODY_OVERHEAD_BYTES
    : undefined;
  const addNonFileBytes = (bytes: number): void => {
    totalNonFileBytes += bytes;
    if (totalNonFileBytes > MAX_MULTIPART_BODY_OVERHEAD_BYTES) {
      throw artifactSizeError(
        maxFileBytes ?? MAX_MULTIPART_BODY_OVERHEAD_BYTES,
        `Multipart metadata exceeds the ${MAX_MULTIPART_BODY_OVERHEAD_BYTES}-byte limit.`,
      );
    }
  };
  const readMore = async (): Promise<boolean> => {
    const { done, value } = await reader.read();
    if (done) return false;
    totalReadBytes += value.byteLength;
    if (maxTotalBytes !== undefined && totalReadBytes > maxTotalBytes) {
      throw artifactSizeError(maxFileBytes!);
    }
    buffer = Buffer.concat([buffer, Buffer.from(value)]);
    return true;
  };

  const consumeBoundarySuffix = async (): Promise<BoundaryState> => {
    while (buffer.length < 2) {
      if (!await readMore()) throw artifactUploadError('Unexpected end of multipart body.');
    }
    if (buffer.subarray(0, 2).toString() === '--') {
      addNonFileBytes(2);
      buffer = buffer.subarray(2);
      return 'done';
    }
    if (buffer.subarray(0, 2).toString() === '\r\n') {
      addNonFileBytes(2);
      buffer = buffer.subarray(2);
      return 'next';
    }
    throw artifactUploadError('Invalid multipart boundary terminator.');
  };

  const consumeInitialBoundary = async (): Promise<BoundaryState> => {
    for (;;) {
      const index = buffer.indexOf(firstBoundary);
      if (index >= 0) {
        addNonFileBytes(index + firstBoundary.length);
        buffer = buffer.subarray(index + firstBoundary.length);
        return consumeBoundarySuffix();
      }
      if (!await readMore()) throw artifactUploadError('Invalid multipart upload.');
      const readIndex = buffer.indexOf(firstBoundary);
      if (readIndex >= 0) {
        addNonFileBytes(readIndex + firstBoundary.length);
        buffer = buffer.subarray(readIndex + firstBoundary.length);
        return consumeBoundarySuffix();
      }
      if (buffer.length > firstBoundary.length * 2) {
        const dropBytes = buffer.length - firstBoundary.length * 2;
        addNonFileBytes(dropBytes);
        buffer = buffer.subarray(dropBytes);
      }
      if (totalNonFileBytes + buffer.length > MAX_MULTIPART_BODY_OVERHEAD_BYTES) {
        throw artifactSizeError(
          maxFileBytes ?? MAX_MULTIPART_BODY_OVERHEAD_BYTES,
          `Multipart preamble exceeds the ${MAX_MULTIPART_BODY_OVERHEAD_BYTES}-byte limit.`,
        );
      }
    }
  };

  const readHeaders = async (): Promise<MultipartPartHeaders> => {
    for (;;) {
      const index = buffer.indexOf(headerSeparator);
      if (index >= 0) {
        const headerText = buffer.subarray(0, index).toString('utf8');
        addNonFileBytes(index + headerSeparator.length);
        buffer = buffer.subarray(index + headerSeparator.length);
        return parseMultipartPartHeaders(headerText);
      }
      if (!await readMore()) throw artifactUploadError('Unexpected end of multipart headers.');
      if (buffer.length > MAX_MULTIPART_FIELD_BYTES) {
        throw artifactSizeError(
          maxFileBytes ?? MAX_MULTIPART_FIELD_BYTES,
          'Multipart part headers are too large.',
        );
      }
      if (totalNonFileBytes + buffer.length > MAX_MULTIPART_BODY_OVERHEAD_BYTES) {
        throw artifactSizeError(
          maxFileBytes ?? MAX_MULTIPART_BODY_OVERHEAD_BYTES,
          `Multipart metadata exceeds the ${MAX_MULTIPART_BODY_OVERHEAD_BYTES}-byte limit.`,
        );
      }
    }
  };

  const readPart = async (onChunk: (chunk: Buffer) => Promise<void>): Promise<BoundaryState> => {
    const keepBytes = bodyBoundary.length - 1;
    for (;;) {
      const index = buffer.indexOf(bodyBoundary);
      if (index >= 0) {
        if (index > 0) await onChunk(buffer.subarray(0, index));
        addNonFileBytes(bodyBoundary.length);
        buffer = buffer.subarray(index + bodyBoundary.length);
        return consumeBoundarySuffix();
      }
      if (buffer.length > keepBytes) {
        await onChunk(buffer.subarray(0, buffer.length - keepBytes));
        buffer = buffer.subarray(buffer.length - keepBytes);
      }
      if (!await readMore()) throw artifactUploadError('Unexpected end of multipart part.');
    }
  };

  const readFieldPart = async (name: string): Promise<BoundaryState> => {
    fieldCount += 1;
    if (fieldCount > MAX_MULTIPART_FIELDS) {
      throw artifactSizeError(
        maxFileBytes ?? MAX_MULTIPART_BODY_OVERHEAD_BYTES,
        `Multipart upload exceeds the ${MAX_MULTIPART_FIELDS}-field limit.`,
      );
    }
    const chunks: Buffer[] = [];
    let fieldBytes = 0;
    const state = await readPart(async (chunk) => {
      addNonFileBytes(chunk.byteLength);
      fieldBytes += chunk.byteLength;
      if (fieldBytes > MAX_MULTIPART_FIELD_BYTES) {
        throw artifactSizeError(
          maxFileBytes ?? MAX_MULTIPART_FIELD_BYTES,
          `Multipart field ${name} is too large.`,
        );
      }
      chunks.push(chunk);
    });
    const parsed = parseUploadField(name, Buffer.concat(chunks).toString('utf8'));
    if (parsed !== undefined) fields[name] = parsed;
    return state;
  };

  const readFilePart = async (headers: MultipartPartHeaders): Promise<BoundaryState> => {
    const sink = await openFile();
    try {
      const state = await readPart(async (chunk) => {
        sizeBytes += chunk.byteLength;
        if (typeof maxFileBytes === 'number' && sizeBytes > maxFileBytes) {
          throw artifactSizeError(maxFileBytes);
        }
        await sink.write(chunk);
      });
      fileSeen = true;
      filename = headers.filename;
      mimeType = headers.contentType;
      return state;
    } finally {
      await sink.close();
    }
  };

  try {
    for (let state = await consumeInitialBoundary(); state !== 'done';) {
      const headers = await readHeaders();
      if (headers.filename !== undefined && !fileSeen) {
        state = await readFilePart(headers);
      } else if (headers.filename !== undefined) {
        state = await readPart(async (chunk) => {
          addNonFileBytes(chunk.byteLength);
        });
      } else if (headers.name) {
        state = await readFieldPart(headers.name);
      } else {
        state = await readPart(async (chunk) => {
          addNonFileBytes(chunk.byteLength);
        });
      }
    }
    if (!fileSeen) throw artifactUploadError('Multipart upload requires a file field.');
    return {
      ...(filename ? { filename } : {}),
      ...(mimeType ? { mimeType } : {}),
      sizeBytes,
      fields,
    };
  } catch (error) {
    // Any early exit here (size cap, malformed boundary, truncated part, …)
    // can leave bytes unread on the wire. Drain them before rethrowing so the
    // connection stays healthy for reuse instead of stalling the caller's
    // next request, see drainReader's doc comment.
    await drainReader(reader);
    throw error;
  } finally {
    releaseReaderLock(reader);
  }
}

async function cleanupTempDir(tempDir: string, originalError?: unknown): Promise<void> {
  try {
    await rm(tempDir, { recursive: true, force: true });
  } catch (cleanupError) {
    if (originalError !== undefined) {
      throw new AggregateError(
        [originalError, cleanupError],
        'Multipart upload failed and temporary upload cleanup also failed.',
      );
    }
    throw cleanupError;
  }
}

function releaseReaderLock(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch (error) {
    if (error instanceof TypeError) return;
    throw error;
  }
}

async function createArtifactFromStream(
  artifactStore: ArtifactStoreUploadLike,
  input: {
    readonly stream: Parameters<NonNullable<ArtifactStoreUploadLike['createFromStream']>>[0]['stream'];
    readonly fields: ArtifactUploadFieldMap;
    readonly filename?: string | undefined;
    readonly mimeType?: string | undefined;
    readonly sizeBytes?: number | undefined;
    readonly maxBytes?: number | undefined;
  },
): Promise<unknown> {
  if (typeof input.maxBytes === 'number' && typeof input.sizeBytes === 'number' && input.sizeBytes > input.maxBytes) {
    throw artifactSizeError(input.maxBytes);
  }
  const kind = readStringField(input.fields, 'kind');
  if (kind !== undefined && !isArtifactKind(kind)) {
    throw artifactUploadError(`kind must be one of ${ARTIFACT_KINDS.join(', ')}; got "${kind}". Nothing was stored.`, { code: 'INVALID_ARGUMENT' });
  }
  const base = {
    ...(kind !== undefined ? { kind } : {}),
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    ...(input.filename ? { filename: input.filename } : {}),
    ...(readStringField(input.fields, 'sourceUri') ? { sourceUri: readStringField(input.fields, 'sourceUri') } : {}),
    ...(typeof input.sizeBytes === 'number' ? { sizeBytes: input.sizeBytes } : {}),
    ...(typeof readNumberField(input.fields, 'retentionMs') === 'number' ? { retentionMs: readNumberField(input.fields, 'retentionMs') } : {}),
    acquisitionMode: 'inline-data' as const,
    fetchMode: 'not-applicable' as const,
    metadata: readMetadata(input.fields),
  };
  if (artifactStore.createFromStream) {
    return artifactStore.createFromStream({
      stream: input.stream,
      ...base,
    });
  }
  const buffer = await bufferUploadStream(input.stream, input.maxBytes);
  return artifactStore.create({
    ...base,
    dataBase64: buffer.toString('base64'),
  });
}

function isWebReadableStream(
  stream: Parameters<NonNullable<ArtifactStoreUploadLike['createFromStream']>>[0]['stream'],
): stream is ReadableStream<Uint8Array> {
  return typeof (stream as ReadableStream<Uint8Array>).getReader === 'function';
}

function isAsyncUploadIterable(
  stream: Parameters<NonNullable<ArtifactStoreUploadLike['createFromStream']>>[0]['stream'],
): stream is AsyncIterable<Uint8Array | Buffer | string> {
  return typeof (stream as AsyncIterable<Uint8Array | Buffer | string>)[Symbol.asyncIterator] === 'function';
}

async function* iterateUploadStream(
  stream: Parameters<NonNullable<ArtifactStoreUploadLike['createFromStream']>>[0]['stream'],
): AsyncIterable<Uint8Array | Buffer | string> {
  if (isWebReadableStream(stream)) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) yield value;
      }
    } finally {
      releaseReaderLock(reader);
    }
    return;
  }
  if (isAsyncUploadIterable(stream)) {
    yield* stream;
    return;
  }
  for (const chunk of stream) yield chunk;
}

async function bufferUploadStream(
  stream: Parameters<NonNullable<ArtifactStoreUploadLike['createFromStream']>>[0]['stream'],
  maxBytes?: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of iterateUploadStream(stream)) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (typeof maxBytes === 'number' && totalBytes > maxBytes) {
      throw artifactSizeError(maxBytes);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}
