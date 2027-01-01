/** The calls with which the apps show the pages of the browser to the user, and take what the user does in them. */
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import type { BrowserAct, BrowserActs, BrowserFilePiece, BrowserLook, DownloadAsked } from '@goodvibes/contracts/browser-view';
import type { BrowserViews } from './browser-views.ts';
import type { PageDownloads } from './page-downloads.ts';

const viewId = z.string().min(1).max(100);
const chat = z.string().trim().min(1).optional();
const keys = z.object({ alt: z.boolean().optional(), ctrl: z.boolean().optional(), meta: z.boolean().optional(), shift: z.boolean().optional() }).optional();
const button = z.enum(['left', 'middle', 'right', 'back', 'forward']);
const place = { x: z.number(), y: z.number() };
/** Nobody has more fingers, and nobody deletes more at once. */
const MAX_POINTS = 20;
const MAX_DELETED = 100_000;

const act: z.ZodType<BrowserAct> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('move'), ...place, held: button.optional(), keys }),
  z.object({ kind: z.literal('press'), ...place, button, clicks: z.number().int().positive(), keys }),
  z.object({ kind: z.literal('release'), ...place, button, clicks: z.number().int().positive(), keys }),
  z.object({ kind: z.literal('wheel'), ...place, dx: z.number(), dy: z.number(), keys }),
  z.object({ kind: z.literal('touch'), type: z.enum(['start', 'move', 'end', 'cancel']), points: z.array(z.object({ id: z.number().int(), ...place })).max(MAX_POINTS) }),
  z.object({
    kind: z.literal('key'), type: z.enum(['down', 'up']), key: z.string(), code: z.string(), keyCode: z.number().int(),
    location: z.number().int().optional(), isRepeat: z.boolean().optional(), keys, isMac: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('compose'), text: z.string() }),
  z.object({ kind: z.literal('delete'), count: z.number().int().positive().max(MAX_DELETED) }),
  z.object({ kind: z.literal('paste'), text: z.string(), html: z.string().optional() }),
  z.object({ kind: z.literal('copy') }),
  z.object({ kind: z.literal('cut') }),
  z.object({ kind: z.literal('choose'), value: z.union([z.string(), z.number().int().nonnegative()]).optional() }),
  z.object({ kind: z.literal('files'), fileIds: z.array(z.string().min(1)) }),
  z.object({ kind: z.literal('box'), accept: z.boolean(), text: z.string().optional() }),
  z.object({ kind: z.literal('go'), address: z.string().trim().min(1) }),
  z.object({ kind: z.literal('back') }),
  z.object({ kind: z.literal('forward') }),
  z.object({ kind: z.literal('reload') }),
  z.object({ kind: z.literal('stop') }),
  z.object({ kind: z.literal('closeTab'), pageId: z.string().min(1) }),
]);

const actsSchema: z.ZodType<BrowserActs> = z.object({ viewId, chat, pageId: z.string().min(1), number: z.number().int().positive(), acts: z.array(act).min(1) });

const lookSchema: z.ZodType<BrowserLook> = z.object({
  viewId,
  chat,
  chosen: z.object({ pageId: z.string().min(1), at: z.number() }).optional(),
  width: z.number().positive(),
  height: z.number().positive(),
  density: z.number().positive(),
  isTouch: z.boolean().optional(),
  state: z.number().optional(),
  picture: z.number().optional(),
  kept: z.array(z.number()).optional(),
  took: z.number().nonnegative().optional(),
});

const pieceSchema: z.ZodType<BrowserFilePiece> = z.object({
  viewId, pageId: z.string().min(1), fileId: z.string().min(1), name: z.string(),
  sizeBytes: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), dataBase64: z.string(),
});

const askedSchema: z.ZodType<DownloadAsked> = z.object({ viewId, chat, id: z.string().min(1), offset: z.number().int().nonnegative() });

export const VIEW_METHODS = [
  'browser.view.chats', 'browser.view.next', 'browser.view.leave', 'browser.view.takeOver', 'browser.view.handBack', 'browser.view.act', 'browser.view.addFile',
  'browser.view.download', 'browser.view.dropDownload',
] as const;

export function registerViewCalls(
  ctx: Pick<ModuleContext, 'registerRpc'>,
  views: () => BrowserViews,
  downloads: () => PageDownloads,
  /** The chat a call is about, when the one who calls may name it. */
  chatOf: (named: string | undefined) => string | undefined,
): void {
  ctx.registerRpc({
    method: 'browser.view.chats',
    riskClass: 'read',
    description: 'List the chats that have pages open in the browser, whether the user has taken it over there, and what an agent asks the user to do in it',
    inputSchema: z.object({}).optional(),
    handler: async () => ({ chats: views().list() }),
  });
  ctx.registerRpc({
    method: 'browser.view.next',
    riskClass: 'read',
    description: 'Wait for the next picture of the page that a window shows, or for a change around it',
    inputSchema: lookSchema,
    handler: async (p, call) => views().next({ ...p, chat: chatOf(p.chat) }, call?.signal),
  });
  ctx.registerRpc({
    method: 'browser.view.leave',
    riskClass: 'write',
    description: 'Tell that a window no longer shows the browser. When it had taken over, the agent goes on',
    inputSchema: z.object({ viewId, isGone: z.boolean().optional() }),
    handler: async (p) => {
      views().leave(p.viewId, p.isGone === true);
      return { left: true };
    },
  });
  ctx.registerRpc({
    method: 'browser.view.takeOver',
    riskClass: 'admin',
    description: 'Take over the browser of a chat: the user clicks and types in its pages, and the agent\'s next step there waits',
    inputSchema: z.object({ viewId, chat }),
    handler: async (p) => views().takeOver(p.viewId, chatOf(p.chat)),
  });
  ctx.registerRpc({
    method: 'browser.view.handBack',
    riskClass: 'write',
    description: 'Give the browser of a chat back to its agent, which goes on',
    inputSchema: z.object({ chat }),
    handler: async (p) => {
      views().handBack(chatOf(p.chat));
      return { handedBack: true };
    },
  });
  ctx.registerRpc({
    method: 'browser.view.act',
    riskClass: 'admin',
    description: 'Do in a page what the user did in the picture of it: mouse, touch, keys, text, a choice in a list, files, the answer to a box',
    inputSchema: actsSchema,
    handler: async (p) => views().act({ ...p, chat: chatOf(p.chat) }),
  });
  ctx.registerRpc({
    method: 'browser.view.addFile',
    riskClass: 'write',
    description: 'Take in a piece of a file that the user gives to a page',
    inputSchema: pieceSchema,
    handler: async (p) => views().addFile(p),
  });
  ctx.registerRpc({
    method: 'browser.view.download',
    riskClass: 'read',
    description: 'Get a piece of a file that a page of a chat has downloaded',
    inputSchema: askedSchema,
    handler: async (p) => downloads().read(chatOf(p.chat) ?? '', p.id, p.offset),
  });
  ctx.registerRpc({
    method: 'browser.view.dropDownload',
    riskClass: 'write',
    description: 'Delete a file that a page of a chat has downloaded, or end its download',
    inputSchema: z.object({ viewId, chat, id: z.string().min(1) }),
    handler: async (p) => ({ dropped: await downloads().drop(chatOf(p.chat) ?? '', p.id) }),
  });
}
