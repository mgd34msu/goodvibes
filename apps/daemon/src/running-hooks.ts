/** The hooks that run right now. One that takes long is shown where the user waits for it, and can be stopped. */
import { randomUUID } from 'node:crypto';
import {
  HOOKS_RUNNING,
  unrefTimer,
  waitRowId,
  type HookRun,
  type HookRunWatcher,
  type HooksThatCannotRun,
  type ModuleContext,
  type RunningHook,
  type RunningHooksAnswer,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import { z } from 'zod';

/** One that ends sooner is not shown: nobody could read it. */
const SHOWN_AFTER_MS = 1_000;
/** An app that was opened later learns of it then. */
const SAID_AGAIN_MS = 30_000;

/** These belong to no reply, also when one runs in their session. */
const OUTSIDE_REPLIES: ReadonlySet<string> = new Set(['pre-session', 'post-session', 'post-turn']);

interface Run extends RunningHook {
  readonly stop: () => void;
  /** The reply that waits for it. */
  readonly reply?: { readonly sessionId: string; readonly turnId: string } | undefined;
}

export interface RunningHooksDeps {
  /** The reply that runs in a session. */
  readonly turnOf: (sessionId: string) => string | undefined;
  readonly showInReply: (sessionId: string, turnId: string, row: ToolActivitySummary) => void;
  readonly tell: (event: Readonly<Record<string, unknown>> & { readonly type: string }) => void;
}

export class RunningHooks {
  private readonly runs = new Map<string, Run>();
  private readonly shown = new Set<Run>();
  private repeating: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: RunningHooksDeps) {}

  readonly watch: HookRunWatcher = (begun) => {
    const { name, stage, target, sessionId, isBackground, stop } = begun;
    const run: Run = { id: randomUUID(), name, stage, target, sessionId, isBackground, startedAt: Date.now(), stop, reply: this.replyOf(begun) };
    this.runs.set(run.id, run);
    const timer = setTimeout(() => {
      this.shown.add(run);
      this.show(run, 'running', 'runs');
    }, SHOWN_AFTER_MS);
    unrefTimer(timer);
    return (wasStopped = false) => {
      clearTimeout(timer);
      this.runs.delete(run.id);
      if (this.shown.delete(run)) this.show(run, wasStopped ? 'cancelled' : 'done', wasStopped ? 'was stopped' : 'ran');
    };
  };

  list(): readonly RunningHook[] {
    return [...this.runs.values()].map(({ stop: _stop, reply: _reply, ...run }) => run);
  }

  /** Whether it still ran. */
  stop(id: string): boolean {
    const run = this.runs.get(id);
    run?.stop();
    return run !== undefined;
  }

  private replyOf({ stage, target, sessionId, isBackground }: HookRun): Run['reply'] {
    if (isBackground || sessionId === undefined || OUTSIDE_REPLIES.has(stage) || (stage === 'on-error' && target === 'turn')) return undefined;
    const turnId = this.deps.turnOf(sessionId);
    return turnId === undefined ? undefined : { sessionId, turnId };
  }

  /** One of a reply stands in its chat. The others are said at the top of both apps. */
  private show({ id, name, reply, startedAt }: Run, status: 'running' | 'done' | 'cancelled', does: string): void {
    this.deps.tell({ type: HOOKS_RUNNING, hooks: this.list() });
    if (reply) {
      this.deps.showInReply(reply.sessionId, reply.turnId, {
        callId: waitRowId(reply.turnId, `hook_${id}`),
        toolName: 'wait',
        label: `The hook “${name}” ${does}`,
        status,
        startedAt,
        ...(status === 'running' ? {} : { finishedAt: Date.now() }),
      });
      return;
    }
    this.sayOutside();
    clearInterval(this.repeating);
    if (this.outside().length === 0) return;
    this.repeating = setInterval(() => this.sayOutside(), SAID_AGAIN_MS);
    unrefTimer(this.repeating);
  }

  private outside(): readonly Run[] {
    return [...this.shown].filter(({ reply }) => !reply);
  }

  private sayOutside(): void {
    const [first, ...others] = this.outside();
    const minutes = first ? Math.floor((Date.now() - first.startedAt) / 60_000) : 0;
    this.deps.tell({
      type: 'plugin.notify',
      pluginId: 'hooks',
      kind: 'status',
      key: 'Automation',
      message: first ? `hook ${first.name} is running${minutes > 0 ? `, ${minutes} min` : ''}${others.length > 0 ? `, ${others.length} more` : ''}` : '',
    });
  }
}

export function registerRunningHooksRpcs(ctx: ModuleContext, hooks: RunningHooks, thoseThatCannotRun: () => readonly HooksThatCannotRun[]): void {
  ctx.registerRpc({
    method: 'hooks.running',
    riskClass: 'admin',
    description: 'List the hooks that run right now, those of plugins too, and the plugins whose hooks can\'t run on this computer',
    inputSchema: z.object({}).optional(),
    handler: async (): Promise<RunningHooksAnswer> => ({ hooks: hooks.list(), cannotRun: thoseThatCannotRun() }),
  });
  ctx.registerRpc({
    method: 'hooks.stop',
    riskClass: 'admin',
    description: 'Stop a hook that runs right now. What waited for it goes on as after a hook that failed.',
    inputSchema: z.object({ id: z.string().min(1) }),
    handler: async ({ id }) => ({ stopped: hooks.stop(id) }),
  });
}
