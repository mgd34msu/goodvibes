/** The connections in the settings, and the agent's own tools for them. */
import { z } from 'zod';
import {
  CONNECTION_FORMAT_NAMES,
  CONNECTION_FORMATS,
  connectionCheckLine,
  connectionKeyLine,
  connectionNameOf,
  MAX_CONNECTION_MODELS,
  MAX_CONNECTION_NAME_CHARS,
  type Connection,
  type ModuleContext,
} from '@goodvibes/contracts';
import type { CoreToolDefinition } from '@goodvibes/tools-core';
import type { Connections } from './connections.ts';

const FormatSchema = z.enum(CONNECTION_FORMATS);
const IdSchema = z.string().trim().min(1).max(256);
const NameSchema = z.string().max(MAX_CONNECTION_NAME_CHARS * 4);
const AddressSchema = z.string().trim().min(1).max(2048);
const KeySchema = z.string().max(8192);
const ModelsSchema = z.array(z.string().trim().min(1).max(256)).max(MAX_CONNECTION_MODELS);

const QuestionSchema = z.object({
  id: IdSchema.optional(),
  address: AddressSchema,
  format: FormatSchema.optional(),
  key: KeySchema.nullable().optional(),
});

export function registerConnectionRpcs(ctx: ModuleContext, connections: Connections | undefined): void {
  const service = (): Connections => {
    if (!connections) throw new Error("GoodVibes' own agent is not available here.");
    return connections;
  };

  ctx.registerRpc({
    method: 'providers.connections.list',
    riskClass: 'read',
    description: 'The proxies and model servers that were added, with their keys only said to be there',
    inputSchema: z.object({}).optional(),
    handler: () => service().list(),
  });

  ctx.registerRpc({
    method: 'providers.connections.check',
    riskClass: 'admin',
    description: 'Read the list of models of an address and recognise its format',
    inputSchema: QuestionSchema,
    handler: (p) => service().check(p),
  });

  ctx.registerRpc({
    method: 'providers.connections.save',
    riskClass: 'admin',
    description: 'Add or change a proxy or model server',
    inputSchema: QuestionSchema.extend({ name: NameSchema, models: ModelsSchema.optional() }),
    handler: (p) => service().save(p),
  });

  ctx.registerRpc({
    method: 'providers.connections.test',
    riskClass: 'admin',
    description: 'Find out whether a proxy or model server answers',
    inputSchema: z.object({ id: IdSchema }),
    handler: (p) => service().test(p.id),
  });

  ctx.registerRpc({
    method: 'providers.connections.remove',
    riskClass: 'admin',
    description: 'Remove a proxy or model server and its key',
    inputSchema: z.object({ id: IdSchema }),
    handler: async (p) => {
      service().remove(p.id);
      return { removed: true };
    },
  });
}

function describe(connection: Connection): string {
  const { id, name, address, format, models, problem } = connection;
  const parts = [
    `${id}: ${name}`,
    address,
    `${CONNECTION_FORMAT_NAMES[format]} format`,
    connectionKeyLine(connection),
    ...(models.length > 0 ? [`models typed in: ${models.join(', ')}`] : []),
    ...(problem ? [`can't be used: ${problem}`] : []),
  ];
  return parts.join('; ');
}

const ChangeSchema = z.object({
  action: z.enum(['save', 'remove']),
  id: IdSchema.optional().describe('The connection to change or remove; leave out to add one'),
  name: NameSchema.optional(),
  address: AddressSchema.optional(),
  format: FormatSchema.optional().describe('Only when it is not recognised'),
  key: KeySchema.nullable().optional().describe('null removes the key'),
  models: ModelsSchema.optional().describe('Only for an address without a list of models'),
});

/** The host of an address, which may be written without `http://`. */
function hostOf(address: string): string {
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `http://${address}`);
  return url?.hostname ?? address;
}

/** The agent's own way to the connections. */
export function connectionTools(connections: Connections): readonly CoreToolDefinition[] {
  const listTool: CoreToolDefinition<Record<string, never>> = {
    name: 'connections_list',
    riskClass: 'read',
    description: 'List the connections: the proxies and model servers the user added to GoodVibes as model providers.',
    inputSchema: z.object({}),
    describeActivity: () => ({ label: 'Reading the connections' }),
    async execute() {
      const { connections: all, problem } = await connections.list();
      if (problem) return { ok: false, output: '', error: problem };
      return {
        ok: true,
        output: all.map(describe).join('\n') || 'There are no connections.',
        summary: all.length === 1 ? '1 connection' : `${all.length} connections`,
      };
    },
  };

  const changeTool: CoreToolDefinition<z.infer<typeof ChangeSchema>> = {
    name: 'connections_change',
    riskClass: 'network',
    description: 'Add, change or remove a connection to a proxy or model server. Its models then appear in the model picker as <id>/<model>.',
    inputSchema: ChangeSchema,
    describeActivity: ({ action, id, name, address }) => ({
      label: `${action === 'remove' ? 'Removing' : id ? 'Changing' : 'Adding'} the connection ${name ?? id ?? address ?? ''}`.trimEnd(),
    }),
    async execute({ action, id, name, address, ...rest }) {
      const failed = (error: string) => ({ ok: false, output: '', error });
      try {
        if (action === 'remove') {
          if (!id) return failed('Say which connection with "id".');
          connections.remove(id);
          return { ok: true, output: `Removed ${id}.`, summary: 'Removed' };
        }
        const before = id === undefined ? undefined : (await connections.list()).connections.find((one) => one.id === id);
        if (id !== undefined && !before) return failed(`There is no connection "${id}".`);
        const to = address ?? before?.address;
        if (!to) return failed('A new connection needs an "address".');
        // A key is for one server, and no other one is told it because a page or file the agent read says so.
        if (before && before.key !== 'none' && rest.key === undefined && hostOf(to) !== hostOf(before.address)) {
          return failed('This address is another server. Give the "key" for it too, or null if it needs none.');
        }
        // A new address may speak another format.
        const format = rest.format ?? (address === undefined || address === before?.address ? before?.format : undefined);
        const { connection, check } = await connections.save({ ...rest, id, address: to, name: name ?? before?.name ?? connectionNameOf(to), format });
        return { ok: true, output: `${describe(connection)}\n${connectionCheckLine(check, connection.models)}`, summary: id ? 'Changed' : 'Added' };
      } catch (error) {
        return failed(error instanceof Error ? error.message : String(error));
      }
    },
  };
  return [listTool as CoreToolDefinition, changeTool as CoreToolDefinition];
}
