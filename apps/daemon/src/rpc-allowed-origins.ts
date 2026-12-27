/** The addresses of the person's own web server as a list in the apps. Each call changes one, so two apps at once don't undo each other. */
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import type { DaemonContext } from './daemon-context.ts';
import { isPreviewOrigin } from './preview-addresses.ts';
import { ALLOWED_ORIGINS_SETTING, allowedOrigins, parseAllowedOrigin } from './remote-origins.ts';

const AddressSchema = z.object({ address: z.string().trim().min(1) });

export function registerAllowedOriginRpcs(ctx: ModuleContext, { sink, notifySettingChanged }: Pick<DaemonContext, 'sink' | 'notifySettingChanged'>): void {
  const isPreview = (address: string): boolean => URL.canParse(address) && isPreviewOrigin(sink, new URL(address));
  const keep = (addresses: readonly string[]): void => {
    sink.setSetting(ALLOWED_ORIGINS_SETTING, addresses);
    notifySettingChanged(ALLOWED_ORIGINS_SETTING, addresses);
  };

  ctx.registerRpc({
    method: 'settings.allowedOrigins.list',
    riskClass: 'read',
    description: 'List the addresses of your own web server that GoodVibes may be opened at',
    inputSchema: z.object({}).optional(),
    handler: async () => ({ addresses: allowedOrigins(sink).map((address) => ({ address, isPreview: isPreview(address) })) }),
  });

  ctx.registerRpc({
    method: 'settings.allowedOrigins.add',
    riskClass: 'admin',
    description: 'Let GoodVibes be opened at an address of your own web server',
    inputSchema: AddressSchema,
    handler: async (p) => {
      const address = parseAllowedOrigin(p.address);
      if (isPreview(address)) throw new Error(`The preview of a dev server is at ${address}, so GoodVibes can't be opened there. Use another name or port.`);
      const before = allowedOrigins(sink);
      const isNew = !before.includes(address);
      if (isNew) keep([...before, address]);
      return { address, isNew };
    },
  });

  ctx.registerRpc({
    method: 'settings.allowedOrigins.remove',
    riskClass: 'admin',
    description: 'Stop letting GoodVibes be opened at an address of your own web server',
    inputSchema: AddressSchema,
    handler: async (p) => {
      const before = allowedOrigins(sink);
      const left = before.filter((address) => address !== p.address);
      const wasThere = left.length < before.length;
      if (wasThere) keep(left);
      return { wasThere };
    },
  });
}
