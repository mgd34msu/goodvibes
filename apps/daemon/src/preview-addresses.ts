/**
 * The addresses under which other computers reach the previews of dev servers. Each dev server has one of its own, and
 * keeps it, so that what its page has stored in the browser is still there the next time.
 */
import { z } from 'zod';
import type { EventSink } from '@goodvibes/kernel';

const ADDRESSES_SETTING = 'preview.addresses';

const PortSchema = z.number().int().min(1).max(65535);
const AddressSchema = z.object({
  /** Where GoodVibes listens for it. */
  port: PortSchema,
  /** Where Tailscale takes it over https. */
  httpsPort: PortSchema.optional(),
});
export type PreviewAddress = z.infer<typeof AddressSchema>;

type Settings = Pick<EventSink, 'getSetting'>;

/** By the dev server they lead to, such as `http://127.0.0.1:5173`. */
export function previewAddresses(sink: Settings): ReadonlyMap<string, PreviewAddress> {
  const kept = z.record(z.string(), z.unknown()).safeParse(sink.getSetting<unknown>(ADDRESSES_SETTING, {}));
  return new Map(Object.entries(kept.data ?? {}).flatMap(([server, one]) => {
    const { data } = AddressSchema.safeParse(one);
    return data ? [[server, data] as const] : [];
  }));
}

export function keepPreviewAddress(sink: Settings & Pick<EventSink, 'setSetting'>, server: string, address: PreviewAddress): void {
  sink.setSetting(ADDRESSES_SETTING, { ...Object.fromEntries(previewAddresses(sink)), [server]: address });
}

/** A page there is one of a dev server. It never speaks for GoodVibes, whatever the person has allowed in general. */
export function isPreviewOrigin(sink: Settings, origin: URL): boolean {
  const port = Number(origin.port) || (origin.protocol === 'https:' ? 443 : 80);
  return [...previewAddresses(sink).values()].some((address) => address.port === port || address.httpsPort === port);
}
