import { COMPACT_COMMAND, programCommand, type DriverCommand } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { messagePages } from './message-pages.ts';
import { discardBody, requestOpenCode, type OpenCodeGeneration, type OpenCodeServer } from './session-controls.ts';

const MAX_COMMAND_LIST_JSON_BYTES = 8 * 1024 * 1024;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

async function readCommands(server: OpenCodeServer, path: string): Promise<readonly unknown[]> {
  const resp = await requestOpenCode(server, 'GET', path);
  if (!resp.ok) {
    await discardBody(resp);
    return [];
  }
  const body = await readBoundedJsonStrict(resp, MAX_COMMAND_LIST_JSON_BYTES, 'OpenCode commands');
  const list = Array.isArray(body) ? body : asRecord(body)?.['data'];
  return Array.isArray(list) ? list : [];
}

/** OpenCode's commands in this folder, its own and the user's. */
export async function listOpenCodeCommands(
  server: OpenCodeServer,
  generation: OpenCodeGeneration,
  directory: string,
): Promise<readonly DriverCommand[]> {
  const path = generation === 'v2'
    ? `/api/command?${new URLSearchParams({ 'location[directory]': directory }).toString()}`
    : '/command';
  const listed = await readCommands(server, path).catch(() => []);
  return [COMPACT_COMMAND, ...listed.flatMap((entry) => {
    const { name, description } = asRecord(entry) ?? {};
    if (typeof name !== 'string' || !name || name === COMPACT_COMMAND.name) return [];
    return [{ name, ...(typeof description === 'string' && description ? { description } : {}) }];
  })];
}

/** The command of OpenCode's a message is, with what stands after its name. */
export async function openCodeCommandOf(
  prompt: string,
  list: () => Promise<readonly DriverCommand[]>,
): Promise<{ readonly name: string; readonly rest: string } | undefined> {
  const typed = programCommand(prompt);
  if (!typed) return undefined;
  return (await list()).some(({ name }) => name === typed.name) ? typed : undefined;
}

/** The model of the conversation's last reply, for a conversation that none was chosen for. */
export async function openCodeLastModel(
  server: OpenCodeServer,
  encodedSessionId: string,
  signal: AbortSignal,
): Promise<{ readonly providerID: string; readonly modelID: string } | undefined> {
  for await (const { messages } of messagePages(server, encodedSessionId, { atOnce: 10, signalOf: () => signal })) {
    for (const { info: { providerID, modelID } } of messages.toReversed()) {
      if (typeof providerID === 'string' && typeof modelID === 'string') return { providerID, modelID };
    }
  }
  return undefined;
}
