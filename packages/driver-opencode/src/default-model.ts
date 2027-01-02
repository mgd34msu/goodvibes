/** Which model OpenCode 1 takes by itself when none was chosen in a conversation. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { modelsOfProvider, refusalOf, requestOpenCode, type OpenCodeServer } from './session-controls.ts';
import { runsOnThisComputer } from './user-server-mcp.ts';

const MAX_JSON_BYTES = 16 * 1024 * 1024;

type Fields = Readonly<Record<string, unknown>>;

const fields = (value: unknown): Fields => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {});
const list = (value: unknown): readonly Fields[] => (Array.isArray(value) ? value.map(fields) : []);
const word = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

function modelNamed(value: unknown): string | undefined {
  const { providerID, modelID } = fields(value);
  return word(providerID) && word(modelID) ? `${providerID}/${modelID}` : undefined;
}

async function read(server: OpenCodeServer, path: string): Promise<unknown> {
  const response = await requestOpenCode(server, 'GET', path);
  if (!response.ok) throw new Error(`OpenCode did not say which model it takes (${await refusalOf(response)}).`);
  return readBoundedJsonStrict(response, MAX_JSON_BYTES, 'OpenCode');
}

/** The models that were used last in OpenCode's own app, the newest first. Only its file has them. */
async function usedLast(server: OpenCodeServer): Promise<readonly string[]> {
  if (!(await runsOnThisComputer(server.baseClean))) return [];
  const folder = word(fields(await read(server, '/path'))['state']);
  if (!folder) return [];
  const kept: unknown = JSON.parse(await readFile(join(folder, 'model.json'), 'utf8'));
  return list(fields(kept)['recent']).flatMap((entry) => modelNamed(entry) ?? []);
}

/**
 * OpenCode 1 has no answer to this, so it is looked up where OpenCode looks, in the same order: the agent, the settings, what was
 * used last, and then the best model of the first provider. Undefined when there is none.
 */
export async function openCodeDefaultModel(server: OpenCodeServer, agentName: string | undefined): Promise<string | undefined> {
  const [agents, settings] = await Promise.all([read(server, '/agent').then(list), read(server, '/config').then(fields)]);
  const wanted = agentName ?? settings['default_agent'];
  const agent = agents.find(({ name }) => name === wanted) ?? agents.find(({ mode, hidden }) => mode !== 'subagent' && hidden !== true);
  const set = modelNamed(agent?.['model']) ?? word(settings['model']);
  if (set) return set;
  const offer = fields(await read(server, '/config/providers'));
  const providers = list(offer['providers']);
  const there = new Set(providers.flatMap((provider) => modelsOfProvider(provider)).map(({ id }) => id));
  const used = (await usedLast(server).catch(() => [])).find((model) => there.has(model));
  if (used) return used;
  const own = settings['provider'];
  const first = providers.find(({ id }) => own === undefined || Object.hasOwn(fields(own), String(id)));
  return modelNamed({ providerID: first?.['id'], modelID: fields(offer['default'])[String(first?.['id'])] });
}
