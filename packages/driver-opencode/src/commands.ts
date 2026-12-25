import { COMPACT_COMMAND, programCommand, type DriverCommand } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import type { OpenCodeGeneration, OpenCodeServer } from './session-controls.ts';

const COMMAND_LIST_TIMEOUT_MS = 5_000;
const MAX_COMMAND_LIST_JSON_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_LIST_JSON_BYTES = 32 * 1024 * 1024;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

async function readList(server: OpenCodeServer, path: string, maxBytes: number, what: string): Promise<readonly unknown[]> {
  const resp = await server.fetchImpl(`${server.baseClean}${path}`, {
    method: 'GET',
    redirect: 'error',
    headers: server.headers,
    signal: AbortSignal.timeout(COMMAND_LIST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return [];
  }
  const body = await readBoundedJsonStrict(resp, maxBytes, what);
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
  const listed = await readList(server, path, MAX_COMMAND_LIST_JSON_BYTES, 'OpenCode commands').catch(() => []);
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
): Promise<{ readonly providerID: string; readonly modelID: string } | undefined> {
  const messages = await readList(server, `/session/${encodedSessionId}/message`, MAX_MESSAGE_LIST_JSON_BYTES, 'OpenCode messages');
  for (const message of [...messages].reverse()) {
    const { providerID, modelID } = asRecord(asRecord(message)?.['info']) ?? {};
    if (typeof providerID === 'string' && typeof modelID === 'string') return { providerID, modelID };
  }
  return undefined;
}
