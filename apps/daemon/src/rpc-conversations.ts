import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  DriverIdSchema,
  MAX_ADDITIONAL_FOLDERS,
  type ConversationImport,
  type ConversationPage,
  type ConversationSource,
  type ModuleContext,
} from '@goodvibes/contracts';
import type { DaemonContext } from './daemon-context.ts';
import { ProgramConversations } from './program-conversations.ts';

const PROGRAM = {
  driverId: DriverIdSchema,
  acpAgentId: z.string().trim().min(1).max(64).optional(),
};
const CONVERSATION = {
  id: z.string().min(1).max(1024),
  cwd: z.string().min(1).max(4096),
  additionalFolders: z.array(z.string().max(4096).refine(isAbsolute, 'A folder must be a full path')).max(MAX_ADDITIONAL_FOLDERS).optional(),
  title: z.string().max(4096).optional(),
  lastUsedAt: z.number().int().nonnegative().optional(),
};

/** The conversations other programs have: listing them, importing some, deleting one. */
export function registerConversationRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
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
    description: 'List the conversations a program has in a folder, or in all folders, newest first',
    inputSchema: z.object({
      ...PROGRAM,
      cwd: CONVERSATION.cwd.refine(isAbsolute, 'The folder must be a full path').optional(),
      search: z.string().max(200).optional(),
      cursor: z.string().max(65_536).optional(),
      isAnew: z.boolean().optional().describe('Ends a program that does not answer, and starts it again'),
    }),
    handler: async ({ cwd, search, cursor, isAnew, ...program }): Promise<ConversationPage> => conversations.list(program, { cwd, search, cursor, isAnew }),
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
