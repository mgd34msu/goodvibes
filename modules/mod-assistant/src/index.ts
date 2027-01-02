import type { Database } from 'bun:sqlite';
import {
  ASSISTANT_CALLS,
  ASSISTANT_COLORS,
  ASSISTANT_EXTRAS,
  ASSISTANT_EYES,
  ASSISTANT_MANNERS,
  ASSISTANT_MODULE,
  ASSISTANT_SHAPES,
  AssistantPictureSchema,
  AssistantSettingsSchema,
  defineModule,
  FIRST_LOOK,
  MAX_ASSISTANT_NAME,
  projectCalled,
  SaveItemSchema,
  StartAssistantSchema,
  type AssistantPicture,
  type AssistantSettings,
  type AssistantState,
  type GoodVibesModule,
  type ModuleContext,
  type OpenedFile,
  type StartAssistant,
} from '@goodvibes/contracts';
import { z } from 'zod';
import { Assistant, type AssistantHost } from './assistant.ts';
import { ASSISTANT_TABLES, AssistantStore, type StoreClock } from './store.ts';
import { channelText, listText, settingsText, type ListAround } from './prompts.ts';

export { Assistant, NOT_SET_UP, type AssistantChat, type AssistantHost, type LookState, type UnaskedMessage } from './assistant.ts';
export { assistantDecisionBatteries, newThingBattery } from './batteries.ts';
export { AssistantStore, type Kept, type LiveKind, type LiveRows, type StoreClock } from './store.ts';
export type { OutsideSource, OutsideText } from './external-text.ts';
export type { NewThing, Thing } from './inbox-items.ts';

/** What the module asks of the service for its calls and tools, besides what the assistant itself does. */
export interface AssistantModuleHost extends AssistantHost {
  /** The channels that are set up. */
  readonly channels: () => readonly { readonly id: string; readonly name: string }[];
  /** Makes a picture small enough to be shown everywhere. */
  readonly smallPicture: (bytes: Uint8Array) => Promise<AssistantPicture>;
  /** The chat of an agent, as an app on this machine can open it. Fails when it is only on machines that can't be reached. */
  readonly chatOf: (agentSessionId: string) => Promise<{ readonly sessionId: string }>;
}

export interface AssistantModuleOptions {
  /** Names this machine in each change. */
  readonly origin: string;
  /** What time it is for the assistant, and for the list of its files. */
  readonly clock: StoreClock & { now(): number };
  readonly clockOfFiles: StoreClock;
  /** `changed` tells the open screens. */
  readonly host: (changed: () => void) => AssistantModuleHost;
  /** The assistant and the list of its files when the module comes on, and null when it goes off. */
  readonly onReady: (made: { readonly assistant: Assistant; readonly files: AssistantStore } | null) => void;
  /** Resolves when the start of the service is over. */
  readonly whenStarted: () => Promise<void>;
}

const NOT_HERE = 'This is only for the assistant.';
const OWN_TEXT = z.string().max(100_000);

const ChangeInput = z.object({
  name: z.string().trim().min(1).max(MAX_ASSISTANT_NAME).optional().describe('What you are called'),
  shape: z.enum(ASSISTANT_SHAPES).optional(),
  color: z.enum(ASSISTANT_COLORS).optional(),
  eyes: z.enum(ASSISTANT_EYES).optional(),
  extra: z.enum(ASSISTANT_EXTRAS).optional(),
  file: z.string().min(1).optional().describe('A picture to look like instead of the figure: its path, or the name of one the user has attached'),
  manner: z.enum(ASSISTANT_MANNERS).optional().describe('How you talk'),
  character: OWN_TEXT.optional().describe('How you are, in the user\'s own words. It replaces what is written there'),
  instructions: OWN_TEXT.optional().describe('How you work, in the user\'s own words: what you tell them of, what you do without being asked, what you ask first. It replaces what is written there'),
  voice: z.object({ service: z.string().min(1).optional(), voice: z.string().min(1).optional(), speed: z.number().min(0.5).max(2).optional() })
    .nullable().optional().describe('The voice you speak with. What you leave out stays. Null for that of all other chats'),
  paused: z.boolean().optional().describe('Paused, you only answer'),
  briefingTime: AssistantSettingsSchema.shape.briefingTime.optional().describe('`HH:MM` on the user\'s clock, null for no briefing'),
  looksAt: z.object({
    mail: z.boolean(), calendar: z.boolean(), dates: z.boolean(), checks: z.boolean(), automation: z.boolean(),
  }).partial().optional().describe('What you look through by yourself. What you leave out stays'),
  channels: z.array(z.object({ id: z.string().min(1), gets: z.enum(['everything', 'urgent', 'nothing']) })).optional()
    .describe('What you write to which channel by yourself: everything, only what can\'t wait or go on without the user, or nothing. Channels you leave out stay'),
});

/** What the tool was given, as the settings have it. `there` are the channels that are set up. */
function wantedSettings(input: z.infer<typeof ChangeInput>, before: AssistantSettings, there: ReturnType<AssistantModuleHost['channels']>): StartAssistant {
  const { name, shape, color, eyes, extra, manner, character, instructions, voice, paused, briefingTime, looksAt, channels } = input;
  const unknown = channels?.filter(({ id }) => ![...there, ...before.channels].some((channel) => channel.id === id)) ?? [];
  if (unknown.length > 0) {
    throw new Error([
      `There is no channel ${unknown.map(({ id }) => `"${id}"`).join(' or ')}, so nothing was changed.`,
      there.length > 0 ? `Set up are: ${there.map(channelText).join('; ')}.` : 'None is set up yet. The user does that under Channels, in the web app or the terminal app.',
    ].join(' '));
  }
  const figure = before.look.kind === 'figure' ? before.look : FIRST_LOOK;
  const isLookedAt = (name: keyof AssistantSettings['looksAt']): boolean => looksAt?.[name] ?? before.looksAt[name];
  const { service, voice: speaker, speed } = voice ? { ...before.voice, ...voice } : {};
  if (voice && !(service && speaker)) {
    throw new Error('You speak with the voice of all other chats. To change it for you alone, name a `service` and a `voice` too.');
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(shape || color || eyes || extra ? {
      look: { ...figure, ...(shape ? { shape } : {}), ...(color ? { color } : {}), ...(eyes ? { eyes } : {}), ...(extra ? { extra } : {}) },
    } : {}),
    ...(manner !== undefined ? { manner } : {}),
    ...(character !== undefined ? { character } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(voice === null ? { voice } : service && speaker ? { voice: { service, voice: speaker, ...(speed !== undefined ? { speed } : {}) } } : {}),
    ...(paused !== undefined ? { isPaused: paused } : {}),
    ...(briefingTime !== undefined ? { briefingTime } : {}),
    ...(looksAt ? {
      looksAt: { mail: isLookedAt('mail'), calendar: isLookedAt('calendar'), dates: isLookedAt('dates'), checks: isLookedAt('checks'), automation: isLookedAt('automation') },
    } : {}),
    ...(channels ? {
      channels: [
        ...before.channels.filter(({ id }) => !channels.some((channel) => channel.id === id)),
        ...channels.flatMap(({ id, gets }) => (gets === 'nothing' ? [] : [{ id, gets }])),
      ],
    } : {}),
  };
}

async function bytesOf(file: OpenedFile): Promise<Uint8Array> {
  try {
    const bytes = new Uint8Array(file.sizeBytes);
    for (let at = 0; at < file.sizeBytes;) {
      const piece = await file.read(at, Math.min(at + 1_048_576, file.sizeBytes));
      if (piece.length === 0) throw new Error(`"${file.name}" ended before all of it was read.`);
      bytes.set(piece, at);
      at += piece.length;
    }
    return bytes;
  } finally {
    file.close();
  }
}

/** Without `options` it only says what it offers. */
export function createAssistantModule(db: Database, options: AssistantModuleOptions | undefined): GoodVibesModule {
  let assistant: Assistant | null = null;
  let around: AssistantModuleHost | undefined;
  const off = (): Error => new Error('The assistant was switched off meanwhile, or GoodVibes stopped.');
  const active = (): Assistant => {
    if (!assistant) throw off();
    return assistant;
  };
  const host = (): AssistantModuleHost => {
    if (!around) throw off();
    return around;
  };

  const registerCalls = (ctx: ModuleContext): void => {
    /** What changes something is done where the assistant works, so that no two machines change the same thing at once. */
    const passedOn = async <T>(method: string, params: unknown, signal: AbortSignal | undefined, here: () => T | Promise<T>): Promise<T> => {
      const { machines } = host();
      return machines.isHere() ? here() : await machines.passOn(method, params, signal) as T;
    };
    /** The answer of another machine, with the machine as this one sees it, and with what the user has chosen for this one. */
    const stateAfter = async (method: string, params: unknown, signal: AbortSignal | undefined, here: () => AssistantState | Promise<AssistantState>, chosen: StartAssistant = {}): Promise<AssistantState> => {
      const { machine: _machine, settings, ...state } = await passedOn(method, params, signal, here);
      const machine = host().machines.where();
      const { voice, answering } = active().settings;
      return {
        ...state,
        settings: { ...settings, voice: chosen.voice === undefined ? voice : chosen.voice, answering: chosen.answering === undefined ? answering : chosen.answering },
        ...(machine ? { machine } : {}),
      };
    };
    ctx.registerRpc({
      method: 'assistant.state',
      riskClass: 'admin',
      description: 'How the assistant is set up, what is new in its chat, and what it does right now',
      inputSchema: z.object({}).optional(),
      handler: () => active().state(),
    });
    ctx.registerRpc({
      method: 'assistant.start',
      riskClass: 'admin',
      description: 'Make the chat of the assistant, or take it up again',
      inputSchema: StartAssistantSchema,
      handler: (p, call) => {
        const wanted = active().forAll(p);
        return stateAfter(ASSISTANT_CALLS.start, wanted, call?.signal, () => active().start(wanted), wanted);
      },
    });
    ctx.registerRpc({
      method: 'assistant.change',
      riskClass: 'admin',
      description: 'Change how the assistant is called, looks, talks and works',
      inputSchema: StartAssistantSchema,
      handler: (p, call) => {
        const wanted = active().forAll(p);
        // The other machines have nothing to do with it, and needn't be reached for it.
        if (Object.keys(p).length > 0 && Object.keys(wanted).every((name) => name === 'isForAll')) return active().state();
        return stateAfter(ASSISTANT_CALLS.change, wanted, call?.signal, () => active().change(wanted), wanted);
      },
    });
    ctx.registerRpc({
      method: 'assistant.picture',
      riskClass: 'admin',
      description: 'The picture of the assistant, or null when it has a figure',
      inputSchema: z.object({}).optional(),
      handler: () => active().picture(),
    });
    ctx.registerRpc({
      method: 'assistant.setPicture',
      riskClass: 'admin',
      description: 'Give the assistant a picture',
      inputSchema: AssistantPictureSchema,
      handler: (p, call) => stateAfter(ASSISTANT_CALLS.setPicture, p, call?.signal, () => active().setPicture(p)),
    });
    ctx.registerRpc({
      method: 'assistant.markRead',
      riskClass: 'admin',
      description: 'Take note that the user has seen the messages of the assistant up to one of them',
      inputSchema: z.object({ upTo: z.string().min(1).max(256) }),
      handler: (p, call) => stateAfter(ASSISTANT_CALLS.markRead, p, call?.signal, () => active().markRead(p.upTo)),
    });
    ctx.registerRpc({
      method: 'assistant.briefNow',
      riskClass: 'admin',
      description: 'Have the assistant write a briefing now',
      inputSchema: z.object({}).optional(),
      handler: (_p, call) => stateAfter(ASSISTANT_CALLS.briefNow, {}, call?.signal, () => active().briefNow()),
    });
    ctx.registerRpc({
      method: 'assistant.items',
      riskClass: 'admin',
      description: 'What the assistant has an eye on, or with `over` what is done or let go',
      inputSchema: z.object({
        over: z.boolean().optional(),
        limit: z.number().int().positive().max(1_000).optional(),
        offset: z.number().int().nonnegative().optional(),
      }).optional(),
      handler: (p) => active().items(p?.over ?? false, p?.limit ?? 50, p?.offset ?? 0),
    });
    ctx.registerRpc({
      method: 'assistant.saveItem',
      riskClass: 'admin',
      description: 'Put something on the list of the assistant, or change an entry of it',
      inputSchema: SaveItemSchema,
      handler: (p, call) => passedOn(ASSISTANT_CALLS.saveItem, p, call?.signal, () => active().saveItem(p)),
    });
    ctx.registerRpc({
      method: 'assistant.setItemState',
      riskClass: 'admin',
      description: 'Settle an entry of the list, let it go, or open it again',
      inputSchema: z.object({ id: z.string().min(1).max(256), state: z.enum(['open', 'done', 'dropped']) }),
      handler: (p, call) => passedOn(ASSISTANT_CALLS.setItemState, p, call?.signal, () => active().setItemState(p.id, p.state)),
    });
    ctx.registerRpc({
      method: 'assistant.chatOf',
      riskClass: 'admin',
      description: 'Find the chat of an agent of the assistant, on whichever of the user\'s machines it is',
      inputSchema: z.object({ id: z.string().min(1).max(256) }),
      handler: ({ id }) => host().chatOf(id),
    });
  };

  const registerTools = (ctx: ModuleContext): void => {
    const forAssistant = (sessionId: string): string | undefined => (assistant?.isChat(sessionId) || assistant?.isLook(sessionId) ? undefined : NOT_HERE);
    const forLooks = (sessionId: string): string | undefined => (
      assistant?.isLook(sessionId) ? undefined : assistant?.isChat(sessionId) ? 'The user reads what you write in this chat, so write it here.' : NOT_HERE);
    const forChat = (sessionId: string): string | undefined => (
      assistant?.isChat(sessionId) ? undefined : assistant?.isLook(sessionId) ? 'This is only for your chat with the user.' : NOT_HERE);
    const listAround = async (): Promise<ListAround> => ({ zone: host().timeZone(), projects: await host().machines.projects() });
    ctx.registerTool?.({
      name: 'assistant_list',
      description: 'Your list: what you have an eye on for the user, each entry with its ID. With `over` it is what is done or was let go, the last first.',
      riskClass: 'read',
      inputSchema: z.object({ over: z.boolean().optional() }),
      whyWithheld: forAssistant,
      activityLabel: () => 'Looking at its list',
      execute: async (input, toolCtx) => {
        const { over = false } = input as { over?: boolean };
        const { items, total } = active().items(over, 200, 0);
        const rest = total > items.length ? `\n(${total - items.length} more that are older)` : '';
        const output = `${listText(items, await listAround())}${rest}`;
        active().noteRead(toolCtx.sessionId, items);
        return { output, detail: total === 1 ? '1 entry' : `${total} entries` };
      },
    });
    ctx.registerTool?.({
      name: 'assistant_keep',
      description: 'Put something on your list, or with the `id` of an entry change it: what you leave out stays, and null takes it away.',
      riskClass: 'read',
      inputSchema: z.object({
        id: z.string().min(1).optional(),
        title: z.string().trim().min(1).optional().describe('What it is about, in a few words. The user reads it'),
        note: z.string().nullable().optional().describe('What you need to know later. The user reads it too'),
        due: z.string().nullable().optional().describe('The day it is about, `2027-01-01`, or the moment, `2027-01-01 09:30` on the user\'s clock'),
        lookAt: z.string().nullable().optional().describe('When you look at it next by yourself, `2026-12-28 09:00` on the user\'s clock'),
        project: z.string().min(1).nullable().optional().describe('The project of the user it belongs to'),
        state: z.enum(['open', 'needsYou', 'done', 'dropped']).optional().describe('`needsYou` when it can\'t go on without the user'),
        about: z.number().int().positive().optional().describe('While you look at new things: the number of the one it comes from'),
      }),
      whyWithheld: forAssistant,
      activityLabel: (input) => {
        const { title, state } = input as { title?: string; state?: string };
        return state === 'done' || state === 'dropped' ? 'Settling an entry of its list' : title ? `Keeping an eye on: ${title}` : 'Changing its list';
      },
      execute: async (input, toolCtx) => {
        const wanted = input as Parameters<Assistant['keepAsAssistant']>[1];
        await active().beforeStep(toolCtx.sessionId);
        const around = await listAround();
        const item = active().keepAsAssistant(toolCtx.sessionId, wanted.project ? { ...wanted, project: projectCalled(around.projects, wanted.project).key } : wanted);
        active().noteRead(toolCtx.sessionId, [item]);
        return { output: `It stands on your list now:\n${listText([item], around)}`, detail: item.title };
      },
    });
    ctx.registerTool?.({
      name: 'assistant_tell',
      description: 'Write to the user: the text comes into your chat with them as your message, on their phone, and into the channels they have chosen.',
      riskClass: 'read',
      inputSchema: z.object({
        text: z.string().trim().min(1).describe('The message, as the user reads it'),
        about: z.number().int().positive().optional().describe('The number of the thing it is about'),
        items: z.array(z.string().min(1)).optional().describe('The IDs of the entries of your list it tells of'),
        urgent: z.boolean().optional().describe('True when it can\'t wait until the user looks by themselves, or when something can\'t go on without them'),
      }),
      whyWithheld: forLooks,
      activityLabel: () => 'Writing to you',
      execute: async (input, toolCtx) => {
        const { text, about, items = [], urgent = false } = input as { text: string; about?: number; items?: string[]; urgent?: boolean };
        await active().beforeStep(toolCtx.sessionId);
        active().say(toolCtx.sessionId, { text, about, items, isUrgent: urgent });
        return { output: 'The message is on its way into your chat with the user.' };
      },
    });
    ctx.registerTool?.({
      name: 'assistant_change',
      description: 'Change how you are called, look, talk and work, when the user asks for it. Without input it says how you are set up.',
      riskClass: 'read',
      inputSchema: ChangeInput,
      whyWithheld: forChat,
      activityLabel: (input) => (Object.keys(input as object).length === 0 ? 'Looking at how it is set up' : 'Changing how it is set up'),
      execute: async (input, toolCtx) => {
        const { file: path, ...chosen } = input as z.infer<typeof ChangeInput>;
        const { openFile } = toolCtx;
        await active().beforeStep(toolCtx.sessionId);
        const wanted = wantedSettings(chosen, active().settings, host().channels());
        if (path !== undefined && openFile) {
          const file = await openFile(path);
          // One that was attached can be named as the user sees it, with nothing around its name.
          const opened = 'error' in file ? await openFile(`attachment:${path}`) : file;
          if ('error' in opened) return { output: 'error' in file ? file.error : opened.error, isError: true };
          active().setPicture(await host().smallPicture(await bytesOf(opened)));
        }
        const { settings } = Object.keys(wanted).length > 0 ? active().change(wanted) : active();
        return { output: settingsText(settings, host().channels()) };
      },
    });
  };

  return defineModule({
    manifest: {
      id: ASSISTANT_MODULE,
      name: 'Assistant',
      version: '4.7.2',
      kind: 'tool-pack',
      description: 'One lasting chat with an agent that also works between your messages: it looks at new mail, your calendar, dates, checks and schedules, keeps a list, writes a daily briefing and hands work to other agents',
      capabilities: Object.values(ASSISTANT_CALLS),
    },
    setup(ctx) {
      ctx.getStorageNamespace?.()?.registerOwnedTables([...ASSISTANT_TABLES]);
      assistant?.dispose();
      registerCalls(ctx);
      registerTools(ctx);
      if (!options) return;
      around = options.host(() => ctx.listChanged?.('assistant'));
      const { origin, clock, clockOfFiles } = options;
      const mine = new Assistant(new AssistantStore(db, origin, 'assistant', clock), around, () => clock.now());
      assistant = mine;
      options.onReady({ assistant: mine, files: new AssistantStore(db, origin, 'files', clockOfFiles) });
      void options.whenStarted().then(() => mine.begin(), () => {});
    },
    dispose() {
      if (!assistant) return;
      assistant.dispose();
      assistant = null;
      around = undefined;
      options?.onReady(null);
    },
  });
}
