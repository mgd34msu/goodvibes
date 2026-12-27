/** For an app that Tailscale brings over https: a page there shows a preview only from an address with https as well. */
import { z } from 'zod';
import type { RpcOutcome } from '@goodvibes/contracts';
import type { PublishPreview } from './preview-gates.ts';

const OpenSchema = z.object({ open: z.array(z.object({ address: z.string(), leadsTo: z.string(), isPublic: z.boolean() })) });
const EnabledSchema = z.object({ address: z.string() });

/** Tailscale gets the same port with this added, when nothing is open there. Taken off where that would be no port any more. */
const HTTPS_PORTS_ABOVE = 10_000;
const LAST_PORT = 65_535;

export function overTailscale(
  invoke: (method: string, params: Record<string, unknown>) => Promise<RpcOutcome>, getBoundPort: () => number,
): PublishPreview {
  return async (hostname, port, httpsPort) => {
    const listed = await invoke('tailscale.serveList', {});
    // Without the module, somebody else has set up https here.
    if (!listed.ok) return undefined;
    const open = OpenSchema.parse(listed.result).open.flatMap(({ address, leadsTo }) => {
      // A bare port has only its name before it.
      const url = /^https?:/.test(address) ? address : `tcp://${address}`;
      return URL.canParse(url) ? [{ url: new URL(url), leadsTo }] : [];
    });
    const isAt = ({ url }: (typeof open)[number]): boolean => url.protocol === 'https:' && url.hostname === hostname;
    const leadTo = (to: number) => ({ leadsTo }: (typeof open)[number]): boolean => new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost):${to}/?$`).test(leadsTo);
    if (!open.some((one) => isAt(one) && leadTo(getBoundPort())(one))) return undefined;
    const known = open.find((one) => isAt(one) && one.url.pathname === '/' && leadTo(port)(one));
    if (known) return { address: known.url.origin, httpsPort: Number(known.url.port) || 443 };
    const taken = new Set(open.map(({ url }) => Number(url.port) || 443));
    let free = httpsPort ?? (port + HTTPS_PORTS_ABOVE > LAST_PORT ? port - HTTPS_PORTS_ABOVE : port + HTTPS_PORTS_ABOVE);
    while (taken.has(free)) free = free === LAST_PORT ? HTTPS_PORTS_ABOVE : free + 1;
    const enabled = await invoke('tailscale.serveEnable', { port, httpsPort: free });
    if (!enabled.ok) throw new Error(enabled.message);
    return { address: new URL(EnabledSchema.parse(enabled.result).address).origin, httpsPort: free };
  };
}
