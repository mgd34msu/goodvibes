import { z } from 'zod';
import { DriverIdSchema, type ConversationImport, type ConversationPage, type ConversationSource, type ModuleContext } from '@goodvibes/contracts';
import type { DaemonContext } from './daemon-context.ts';
import { ProgramConversations } from './program-conversations.ts';

const PROGRAM = {
  driverId: DriverIdSchema,
  acpAgentId: z.string().trim().min(1).max(64).optional(),
  profileId: z.string().min(1).optional(),
};
const CONVERSATION = {
  id: z.string().min(1).max(1024),
  cwd: z.string().min(1).max(4096),
  title: z.string().max(4096).optional(),
  lastUsedAt: z.number().int().nonnegative().optional(),
};

/** The conversations other programs have: listing them, importing some, deleting one. */
export function registerConversationRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const { sink } = daemon;
  const conversations = new ProgramConversations(daemon);

  ctx.registerRpc({
    method: 'conversations.programs',
    riskClass: 'read',
    description: 'Name the programs that can be asked for their own conversations, without starting any',
    inputSchema: z.object({}).optional(),
    handler: async (): Promise<readonly ConversationSource[]> => conversations.programs(),
  });

  ctx.registerRpc({
    method: 'conversations.list',
    riskClass: 'read',
    description: 'List the conversations a program has in the folder of a project, or in all folders, newest first',
    inputSchema: z.object({
      ...PROGRAM,
      projectId: z.string().min(1).optional(),
      search: z.string().max(200).optional(),
      cursor: z.string().max(65_536).optional(),
    }),
    handler: async ({ projectId, search, cursor, ...program }): Promise<ConversationPage> => {
      const project = projectId === undefined ? undefined : sink.listProjects().find(({ id }) => id === projectId);
      if (projectId !== undefined && !project) throw new Error(`Project not found: ${projectId}`);
      return conversations.list(program, { cwd: project?.path, search, cursor });
    },
  });

  ctx.registerRpc({
    method: 'conversations.import',
    riskClass: 'admin',
    description: 'Import conversations of a program, as it lists them, to read them and go on in them',
    inputSchema: z.object({ ...PROGRAM, conversations: z.array(z.object(CONVERSATION)).min(1).max(1000) }),
    handler: async ({ conversations: picked, ...program }): Promise<ConversationImport> => conversations.import(program, picked),
  });

  ctx.registerRpc({
    method: 'conversations.delete',
    riskClass: 'admin',
    description: 'Delete a conversation in the program that has it',
    inputSchema: z.object({ ...PROGRAM, id: CONVERSATION.id }),
    handler: async ({ id, ...program }): Promise<{ readonly deleted: true }> => {
      await conversations.delete(program, id);
      return { deleted: true };
    },
  });
}
