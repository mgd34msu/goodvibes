/**
 * What models read beside text and at which address of their server they answer, as far as the lists of their providers
 * say it or an earlier answer has shown it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import { ProviderHttpError } from './retry.ts';
import { atomicWriteJson } from './atomic-json-write.ts';
import { asRecord, fetchProviderOnce, type FetchLike, type NativeProviderEndpoint } from './wire-shared.ts';

/** What is missing is not known. */
export interface ModelInputs {
  readonly pictures?: boolean | undefined;
  readonly pdfs?: boolean | undefined;
}

/** What is missing is not known. */
export interface ListedAbout extends ModelInputs {
  /** Where a model answers, such as `/chat/completions` and `/responses`. */
  readonly endpoints?: readonly string[] | undefined;
}

const words = (value: unknown): string[] =>
  (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase()) : []);

/** What the kinds of input a list names mean. */
export function inputsOfKinds(kinds: readonly string[]): ModelInputs {
  return { pictures: kinds.includes('image'), pdfs: kinds.includes('pdf') || kinds.includes('file') };
}

/** What an entry of a provider's own list of models says, or `undefined` when that is nothing. */
export function aboutEntry(entry: Record<string, unknown>): ListedAbout | undefined {
  const endpoints = words(entry['supported_endpoints']);
  const about: ListedAbout = { ...inputsOfEntry(entry), ...(endpoints.length > 0 ? { endpoints } : {}) };
  return Object.values(about).some((said) => said !== undefined) ? about : undefined;
}

/** What it says of pictures and PDFs. That it does not name PDFs only means that it does not say. */
function inputsOfEntry(entry: Record<string, unknown>): ModelInputs {
  const kinds = [asRecord(entry['architecture'])?.['input_modalities'], entry['input_modalities'], asRecord(entry['modalities'])?.['input']]
    .map(words).find((list) => list.length > 0);
  if (kinds) {
    const { pictures, pdfs } = inputsOfKinds(kinds);
    return { pictures, ...(pdfs ? { pdfs } : {}) };
  }
  const can = asRecord(entry['capabilities']);
  const isSupported = (name: string): unknown => asRecord(can?.[name])?.['supported'];
  const pictures = words(entry['capabilities']).some((word) => word === 'vision' || word === 'multimodal')
    || [can?.['vision'], asRecord(can?.['supports'])?.['vision'], isSupported('image_input'), entry['supports_image_in']].find((v) => typeof v === 'boolean');
  return {
    ...(typeof pictures === 'boolean' && (pictures || !Array.isArray(entry['capabilities'])) ? { pictures } : {}),
    ...(isSupported('pdf_input') === true ? { pdfs: true } : {}),
  };
}

/** A local server that takes longer is asked again with the next message. */
const LOCAL_ANSWER_MS = 5_000;

/** Asks a server on this machine whose list of models does not say what they read. `undefined` when it does not answer. */
export async function askLocalServer(
  endpoint: NativeProviderEndpoint,
  providerId: string,
  model: string,
  options: { readonly fetchImpl: FetchLike; readonly dnsLookupFn?: DnsLookupFn | undefined; readonly signal: AbortSignal },
): Promise<ModelInputs | undefined> {
  const isOllama = endpoint.kind === 'ollama' || providerId === 'ollama';
  if (!isOllama && providerId !== 'lm-studio') return {};
  const { origin } = new URL(endpoint.baseUrl);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(LOCAL_ANSWER_MS)]);
  try {
    const response = await fetchProviderOnce(
      options.fetchImpl,
      isOllama ? `${origin}/api/show` : `${origin}/api/v0/models/${model.split('/').map(encodeURIComponent).join('/')}`,
      {
        method: isOllama ? 'POST' : 'GET',
        headers: { accept: 'application/json', 'content-type': 'application/json', ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) },
        ...(isOllama ? { body: JSON.stringify({ model }) } : {}),
        signal,
      },
      { label: 'Local model server', resolvedAddresses: endpoint.resolvedAddresses, dnsLookupFn: options.dnsLookupFn },
    );
    const said = asRecord(await response.json());
    if (!isOllama) return typeof said?.['type'] === 'string' ? { pictures: said['type'] === 'vlm' } : {};
    const can = words(said?.['capabilities']);
    return can.length > 0 ? { pictures: can.includes('vision') } : {};
  } catch (err) {
    options.signal.throwIfAborted();
    // An older server does not know the question.
    return err instanceof ProviderHttpError ? {} : undefined;
  }
}

interface SavedInputs {
  readonly version: 1;
  /** By `provider/model`. */
  readonly listed: Readonly<Record<string, ListedAbout>>;
  /** Models nothing is said about which have taken a picture. */
  readonly tookPictures: readonly string[];
}

const NOTHING: ListedAbout = { pictures: undefined, pdfs: undefined, endpoints: undefined };
const keyOf = (model: string): string => model.trim().toLowerCase();

/** What the providers' own lists say of their models, and what was found out by using them. */
export class KnownInputs {
  private listed = new Map<string, ListedAbout>();
  private tookPictures = new Set<string>();
  /** What local servers answered since the start. */
  private readonly asked = new Map<string, ModelInputs>();
  private isRead = false;

  constructor(private readonly path: string | undefined) {}

  of(model: string): ListedAbout {
    this.read();
    const key = keyOf(model);
    const listed = this.listed.get(key);
    const said = { ...listed, pictures: listed?.pictures ?? this.asked.get(key)?.pictures };
    return said.pictures === undefined && this.tookPictures.has(key) ? { ...said, pictures: true } : said;
  }

  /** Keeps what a provider's list says of its models. */
  list(models: ReadonlyArray<readonly [model: string, about: ListedAbout]>): void {
    this.read();
    let isChanged = false;
    for (const [model, about] of models) {
      const known = this.listed.get(keyOf(model));
      if (known && isDeepStrictEqual({ ...NOTHING, ...known }, { ...NOTHING, ...about })) continue;
      this.listed.set(keyOf(model), about);
      isChanged = true;
    }
    if (isChanged) this.save();
  }

  /** A connection leads to another server now. */
  forget(provider: string): void {
    this.read();
    const gone = [...this.listed.keys()].filter((model) => model.startsWith(`${keyOf(provider)}/`));
    for (const model of gone) this.listed.delete(model);
    if (gone.length > 0) this.save();
  }

  answered(model: string, inputs: ModelInputs): void {
    this.asked.set(keyOf(model), inputs);
  }

  isAsked(model: string): boolean {
    return this.asked.has(keyOf(model));
  }

  tookPicture(model: string): void {
    if (this.of(model).pictures !== undefined) return;
    this.tookPictures.add(keyOf(model));
    this.save();
  }

  /** It says now that it reads none. */
  refusedPictures(model: string): void {
    this.read();
    if (this.tookPictures.delete(keyOf(model))) this.save();
  }

  private read(): void {
    if (this.isRead) return;
    this.isRead = true;
    if (!this.path || !existsSync(this.path)) return;
    try {
      const saved = asRecord(JSON.parse(readFileSync(this.path, 'utf8')));
      const yesOrNo = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
      for (const [model, inputs] of Object.entries(asRecord(saved?.['listed']) ?? {})) {
        const said = asRecord(inputs);
        const endpoints = words(said?.['endpoints']);
        this.listed.set(model, {
          pictures: yesOrNo(said?.['pictures']),
          pdfs: yesOrNo(said?.['pdfs']),
          ...(endpoints.length > 0 ? { endpoints } : {}),
        });
      }
      this.tookPictures = new Set(words(saved?.['tookPictures']));
    } catch {
      // The lists are fetched again.
    }
  }

  private save(): void {
    if (!this.path) return;
    const saved: SavedInputs = { version: 1, listed: Object.fromEntries(this.listed), tookPictures: [...this.tookPictures] };
    try { atomicWriteJson(this.path, saved); } catch { /* it is found out again */ }
  }
}
