import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { Parser } from 'tar';
import { parse } from 'smol-toml';
import { isLoopbackHost } from '@goodvibes/engine/transport-http/paths';
import { classifyResolvedAddress } from '../runtime/network/destination.js';
import { instrumentedFetch } from '../utils/fetch-with-timeout.js';
import { cancelResponseBody } from '../utils/bounded-response.js';
import { logger } from '../utils/logger.js';
import { MODEL_CATALOG_PIN, type ModelCatalogPin } from './model-catalog-pin.js';

const MAX_CATALOG_REDIRECTS = 5;
const CATALOG_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_COMPRESSED_CATALOG_BYTES = 32 * 1024 * 1024;
const MAX_DECOMPRESSED_CATALOG_BYTES = 128 * 1024 * 1024;
const MAX_PARSED_CATALOG_BYTES = 64 * 1024 * 1024;

function isAllowedCatalogHost(bareHost: string): boolean {
  return bareHost === 'codeload.github.com'
    || bareHost === 'github.com'
    || (bareHost.endsWith('.githubusercontent.com')
      && bareHost.length > '.githubusercontent.com'.length
      && !bareHost.startsWith('.'));
}

function assertSafeCatalogUrl(targetUrl: string, baseUrl?: string): string {
  const parsed = baseUrl ? new URL(targetUrl, baseUrl) : new URL(targetUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error(`Model catalog URL must use https (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Model catalog URL must not include credentials');
  }
  const bare = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!bare || isLoopbackHost(bare) || classifyResolvedAddress(bare) !== null) {
    throw new Error(`Model catalog URL targets a non-public host (${bare || 'empty'})`);
  }
  if (!isAllowedCatalogHost(bare)) {
    throw new Error(`Model catalog URL host "${bare}" is not an allowed GitHub catalog host`);
  }
  return parsed.toString();
}

async function fetchCatalogArchive(initialUrl: string, init: RequestInit): Promise<Response> {
  let currentUrl = assertSafeCatalogUrl(initialUrl);
  for (let hop = 0; ; hop += 1) {
    const response = await instrumentedFetch(currentUrl, { ...init, redirect: 'manual' });
    if (CATALOG_REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      await cancelResponseBody(response);
      if (!location) {
        throw new Error(`Model catalog repository HTTP ${response.status} redirect missing Location header`);
      }
      if (hop >= MAX_CATALOG_REDIRECTS) {
        throw new Error(`Model catalog repository exceeded redirect limit (${MAX_CATALOG_REDIRECTS})`);
      }
      currentUrl = assertSafeCatalogUrl(location, currentUrl);
      continue;
    }
    return response;
  }
}

type Table = Record<string, unknown>;
export type RepositoryCatalog = Record<string, Table & { models: Record<string, Table> }>;
/** The moving development head, read only while the build ships no pin. */
export const MODEL_CATALOG_REPOSITORY_URL = 'https://codeload.github.com/anomalyco/models.dev/tar.gz/refs/heads/dev';

/** Where the catalog archive is read from: the pinned commit, or the development head when no pin is set. */
export interface ModelCatalogSource {
  readonly url: string;
  /** The commit id, or `dev` for the moving head; stored with the cache so a new pin refetches. */
  readonly id: string;
  readonly sha256?: string | undefined;
}

export function modelCatalogSource(pin: ModelCatalogPin | null = MODEL_CATALOG_PIN): ModelCatalogSource {
  if (!pin) return { url: MODEL_CATALOG_REPOSITORY_URL, id: 'dev' };
  return { url: `https://codeload.github.com/anomalyco/models.dev/tar.gz/${pin.commit}`, id: pin.commit, sha256: pin.sha256.toLowerCase() };
}

/** One conditional read of the catalog archive. */
export type ModelCatalogArchiveRead =
  | { readonly status: 'fetched'; readonly catalog: RepositoryCatalog; readonly etag?: string | undefined; readonly source: string }
  | { readonly status: 'not-modified'; readonly source: string };

function table(value: unknown): value is Table {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(base: Table, overrides: Table): Table {
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(overrides)])].map(key => {
    const value = Object.hasOwn(overrides, key) ? overrides[key] : base[key];
    return [key, table(base[key]) && table(overrides[key]) ? merge(base[key], overrides[key]) : value];
  }));
}

/** Resolve published base_model links with provider overrides and explicit omissions. */
export async function parseModelCatalogRepository(files: ReadonlyMap<string, string>): Promise<RepositoryCatalog> {
  let parsed = 0;
  const yieldToHost = () => new Promise<void>(resolve => setImmediate(resolve));
  const metadata = new Map<string, Table>();
  for (const [path, text] of files) {
    if (path.startsWith('models/') && path.endsWith('.toml')) metadata.set(path.slice(7, -5), parse(text));
    if (++parsed % 128 === 0) await yieldToHost();
  }
  const providers = new Map<string, Table & { models: Record<string, Table> }>();
  for (const [path, text] of files) {
    const match = /^providers\/([^/]+)\/provider\.toml$/.exec(path);
    if (match) providers.set(match[1]!, { ...parse(text), id: match[1], models: Object.create(null) as Record<string, Table> });
  }
  for (const [path, text] of files) {
    const match = /^providers\/([^/]+)\/models\/(.+)\.toml$/.exec(path);
    if (!match) continue;
    const provider = providers.get(match[1]!);
    if (!provider) throw new Error(`Model catalog has no provider record for ${match[1]}`);
    const authored = parse(text), baseId = authored.base_model;
    let model: Table = authored;
    if (baseId !== undefined) {
      if (typeof baseId !== 'string' || !metadata.has(baseId)) {
        // One bad file upstream must not block every refresh; the rest of the snapshot is still coherent.
        logger.warn('Model catalog entry skipped: unresolved base_model', { path });
        continue;
      }
      const base = Object.fromEntries(Object.entries(metadata.get(baseId)!).filter(([key]) => !['id', 'license', 'links', 'weights'].includes(key)));
      const overrides = Object.fromEntries(Object.entries(authored).filter(([key]) => key !== 'base_model' && key !== 'base_model_omit'));
      model = structuredClone(merge(base, overrides));
      if (Array.isArray(authored.base_model_omit) && authored.base_model_omit.some(omitted => typeof omitted !== 'string')) {
        logger.warn('Model catalog entry skipped: invalid base_model_omit', { path });
        continue;
      }
      if (Array.isArray(authored.base_model_omit)) for (const omitted of authored.base_model_omit as string[]) {
        const parts = omitted.split('.');
        let parent = model;
        for (const part of parts.slice(0, -1)) { const child = parent[part]; if (!Object.hasOwn(parent, part) || !table(child)) { parent = {}; break; } parent = child; }
        delete parent[parts.at(-1)!];
      }
      model.canonical_model_id = baseId;
    }
    provider.models[match[2]!] = { ...model, id: match[2]! };
    if (++parsed % 128 === 0) await yieldToHost();
  }
  return Object.fromEntries(providers);
}

/** Read data only from one coherent GitHub repository snapshot; never execute repository code. */
export async function fetchModelCatalogRepository(options: { readonly pin?: ModelCatalogPin | null | undefined } = {}): Promise<RepositoryCatalog> {
  const read = await readModelCatalogArchive({ ...(options.pin !== undefined ? { pin: options.pin } : {}) });
  if (read.status !== 'fetched') throw new Error('Model catalog repository answered not-modified to an unconditional request');
  return read.catalog;
}

/**
 * Read the catalog archive, conditionally when `etag` is the one the cached
 * copy came with (a 304 costs one small request). With a pin, the archive's
 * SHA-256 must match the pinned one or the read is refused, so a moved branch
 * or an altered archive never replaces the cached catalog.
 */
export async function readModelCatalogArchive(options: {
  readonly etag?: string | undefined;
  readonly pin?: ModelCatalogPin | null | undefined;
} = {}): Promise<ModelCatalogArchiveRead> {
  const source = modelCatalogSource(options.pin === undefined ? MODEL_CATALOG_PIN : options.pin);
  if (!source.sha256) logger.debug('[model-catalog] No catalog pin is set; reading the unverified development head', { url: source.url });
  const response = await fetchCatalogArchive(source.url, {
    headers: { Accept: 'application/gzip', ...(options.etag ? { 'If-None-Match': options.etag } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 304) {
    await cancelResponseBody(response);
    return { status: 'not-modified', source: source.id };
  }
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new Error(`Model catalog repository returned HTTP ${response.status}`);
  }
  const etag = response.headers.get('etag') ?? undefined;
  if (!response.body) throw new Error('Model catalog repository returned no archive');
  const body = response.body;
  const digest = createHash('sha256');
  const compressedChunks: Uint8Array[] = [];
  let compressedBytes = 0;
  const reader = body.getReader();
  let readCompleted = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        readCompleted = true;
        break;
      }
      compressedBytes += value.byteLength;
      if (compressedBytes > MAX_COMPRESSED_CATALOG_BYTES) {
        throw new Error('Model catalog archive exceeds its download budget');
      }
      digest.update(value);
      compressedChunks.push(value);
    }
  } finally {
    if (!readCompleted) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (source.sha256) {
    const actual = digest.digest('hex');
    if (actual !== source.sha256) {
      throw new Error(`Model catalog archive for commit ${source.id} does not match its pinned checksum (got ${actual}); the cached catalog is kept.`);
    }
  }
  const files = new Map<string, string>();
  let totalBytes = 0;
  let decompressedBytes = 0;
  await new Promise<void>((resolve, rejectOnce) => {
    let settled = false;
    let failed = false;
    let wakeDrain: (() => void) | undefined;
    const reject = (error: unknown): void => {
      failed = true;
      wakeDrain?.();
      wakeDrain = undefined;
      if (!settled) { settled = true; rejectOnce(error); }
    };
    const finish = (): void => {
      if (!settled) { settled = true; resolve(); }
    };
    const parser = new Parser({ strict: true });
    let currentPath: string | null = null;
    let currentChunks: Uint8Array[] = [];
    const drain = (): void => {
      for (;;) {
        const event = parser.next();
        if (!event) break;
        if (event.type === 'entry') {
          const path = event.entry.path.split('/').slice(1).join('/');
          if (event.entry.type === 'File' && /^(?:models\/.+\.toml|providers\/[^/]+\/(?:provider\.toml|models\/.+\.toml))$/.test(path)) {
            currentPath = path;
            currentChunks = [];
          } else {
            event.entry.ignore = true;
            currentPath = null;
            currentChunks = [];
          }
        } else if (event.type === 'body') {
          if (currentPath !== null) {
            totalBytes += event.data.byteLength;
            if (totalBytes > MAX_PARSED_CATALOG_BYTES) throw new Error('Model catalog exceeds its data budget');
            currentChunks.push(event.data.slice());
          }
        } else if (event.type === 'entryEnd') {
          if (currentPath !== null) {
            files.set(currentPath, Buffer.concat(currentChunks).toString('utf8'));
            currentPath = null;
            currentChunks = [];
          }
        }
      }
    };
    const gunzip = createGunzip();
    gunzip.on('data', (chunk: Buffer) => {
      if (failed) return;
      decompressedBytes += chunk.byteLength;
      if (decompressedBytes > MAX_DECOMPRESSED_CATALOG_BYTES) {
        const err = new Error('Model catalog archive exceeds its decompressed size budget');
        gunzip.destroy(err);
        reject(err);
        return;
      }
      try {
        parser.push(chunk);
        drain();
      } catch (error) {
        const err = error instanceof Error ? error : new Error('Model catalog parse failed');
        gunzip.destroy(err);
        reject(err);
      }
    });
    gunzip.on('end', () => {
      if (failed) return;
      try {
        parser.end();
        drain();
        finish();
      } catch (error) {
        reject(error);
      }
    });
    gunzip.on('error', reject);
    const waitForDrain = (): Promise<void> => new Promise<void>((res) => {
      if (failed || gunzip.destroyed) { res(); return; }
      const onDrain = (): void => {
        wakeDrain = undefined;
        gunzip.off('close', onClose);
        res();
      };
      const onClose = (): void => {
        wakeDrain = undefined;
        gunzip.off('drain', onDrain);
        res();
      };
      wakeDrain = () => {
        gunzip.off('drain', onDrain);
        gunzip.off('close', onClose);
        res();
      };
      gunzip.once('drain', onDrain);
      gunzip.once('close', onClose);
    });
    const feed = async (): Promise<void> => {
      const writeChunkSize = 64 * 1024;
      for (const chunk of compressedChunks) {
        for (let offset = 0; offset < chunk.byteLength && !failed && !gunzip.destroyed; offset += writeChunkSize) {
          const slice = chunk.subarray(offset, Math.min(offset + writeChunkSize, chunk.byteLength));
          if (!gunzip.write(slice)) {
            await waitForDrain();
          }
        }
        if (failed || gunzip.destroyed) break;
      }
      if (!failed && !gunzip.destroyed) gunzip.end();
    };
    void feed().catch((error: unknown) => {
      const err = error instanceof Error ? error : new Error('Model catalog decompression failed');
      gunzip.destroy(err);
      reject(err);
    });
  });
  const catalog = await parseModelCatalogRepository(files);
  if (Object.keys(catalog).length === 0) throw new Error('Model catalog repository contains no provider data');
  return { status: 'fetched', catalog, ...(etag ? { etag } : {}), source: source.id };
}
