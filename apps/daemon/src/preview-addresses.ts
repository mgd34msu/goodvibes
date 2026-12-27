/**
 * The addresses under which other computers reach the previews of dev servers. Each dev server has one of its own, and
 * keeps it, so that what its page has stored in the browser is still there the next time.
 */
import { z } from 'zod';
import type { EventSink } from '@goodvibes/kernel';

const ADDRESSES_SETTING = 'preview.addresses';
const NAMES_SETTING = 'preview.names';
const CARRIED_SETTING = 'preview.carried';

const PortSchema = z.number().int().min(1).max(65535);
const AddressSchema = z.object({
  /** Where GoodVibes listens for it. */
  port: PortSchema,
  /** Where Tailscale takes it over https. */
  httpsPort: PortSchema.optional(),
});
export type PreviewAddress = z.infer<typeof AddressSchema>;

const UsedNameSchema = z.object({
  /** The dev server it leads to. */
  server: z.string(),
  usedAt: z.number(),
  /** It has led to another one before, whose page may have stored something in a browser. */
  hadOther: z.boolean().optional(),
});
export type UsedPreviewName = z.infer<typeof UsedNameSchema>;

/** The names at Cloudflare that dev servers have. */
export interface UsedPreviewNames {
  /** Where GoodVibes listens for all of them. */
  readonly port?: number | undefined;
  readonly names: ReadonlyMap<string, UsedPreviewName>;
}

type Settings = Pick<EventSink, 'getSetting'>;
type ChangedSettings = Settings & Pick<EventSink, 'setSetting'>;

function readAll<T>(kept: unknown, one: z.ZodType<T>): ReadonlyMap<string, T> {
  const all = z.record(z.string(), z.unknown()).safeParse(kept);
  return new Map(Object.entries(all.data ?? {}).flatMap(([key, value]) => {
    const { data } = one.safeParse(value);
    return data === undefined ? [] : [[key, data] as const];
  }));
}

/** By the dev server they lead to, such as `http://127.0.0.1:5173`. */
export function previewAddresses(sink: Settings): ReadonlyMap<string, PreviewAddress> {
  return readAll(sink.getSetting<unknown>(ADDRESSES_SETTING, {}), AddressSchema);
}

export function keepPreviewAddress(sink: ChangedSettings, server: string, address: PreviewAddress): void {
  sink.setSetting(ADDRESSES_SETTING, { ...Object.fromEntries(previewAddresses(sink)), [server]: address });
}

export function usedPreviewNames(sink: Settings): UsedPreviewNames {
  const { data } = z.object({ port: PortSchema.optional(), names: z.unknown() }).safeParse(sink.getSetting<unknown>(NAMES_SETTING, {}));
  return { port: data?.port, names: readAll(data?.names, UsedNameSchema) };
}

export function keepUsedPreviewNames(sink: ChangedSettings, { port, names }: UsedPreviewNames): void {
  sink.setSetting(NAMES_SETTING, { ...(port === undefined ? {} : { port }), names: Object.fromEntries(names) });
}

const carriedPreviews = (sink: Settings): readonly string[] => z.array(z.string()).safeParse(sink.getSetting<unknown>(CARRIED_SETTING, [])).data ?? [];

/** `origin` is at a port of another computer, where the desktop app shows a preview of this one. */
export function keepCarriedPreview(sink: ChangedSettings, origin: string): void {
  const before = carriedPreviews(sink);
  if (!before.includes(origin)) sink.setSetting(CARRIED_SETTING, [...before, origin]);
}

/** A page there is one of a dev server. It never speaks for GoodVibes, whatever the person has allowed in general. */
export function isPreviewOrigin(sink: Settings, origin: URL): boolean {
  const port = Number(origin.port) || (origin.protocol === 'https:' ? 443 : 80);
  const used = usedPreviewNames(sink);
  return used.names.has(origin.hostname) || used.port === port || carriedPreviews(sink).includes(origin.origin)
    || [...previewAddresses(sink).values()].some((address) => address.port === port || address.httpsPort === port);
}
