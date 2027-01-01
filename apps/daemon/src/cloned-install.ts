/**
 * An installation that was copied from one that goes on. What came with the copy and runs by itself does so on both
 * computers. None of it is stopped by itself: the apps say how it is, and the user stops it here or lets both run.
 */
import {
  ASSISTANT_CHAT_ID,
  COPIED_PARTS,
  isScheduleOver,
  isSwitchOn,
  SCHEDULES_AND_WATCHERS,
  type CopiedHome,
  type CopiedPart,
  type ModuleContext,
} from '@goodvibes/contracts';
import { ChangeNotice, importedHome, onceAfterImport, type EventSink } from '@goodvibes/kernel';
import type { Assistant } from '@goodvibes/mod-assistant';
import type { ChannelManager } from '@goodvibes/mod-channels';
import type { CiWatchService } from '@goodvibes/mod-ci-watch';
import type { ScheduleSwitches } from '@goodvibes/mod-schedules';
import type { WatcherRegistry } from '@goodvibes/mod-watchers';
import { z } from 'zod';

const CAME_ALONG_SETTING = 'copy.cameAlong';
/** A watched folder can change many times a second. */
const LOOK_EVERY_MS = 1_000;

/** What can come along, and what the apps call it. */
const PART_OF = {
  assistant: 'assistant', schedules: 'schedules', watchers: 'watches', checks: 'watches', channels: 'channels',
} as const satisfies Record<string, CopiedPart>;
type Kind = keyof typeof PART_OF;
const KINDS = Object.keys(PART_OF) as Kind[];

/** What the user has said about one of them: nothing yet, that it may run on both computers, or that it is stopped here. */
const SaidSchema = z.array(z.tuple([z.string(), z.enum(['open', 'both', 'stopped'])]));
type Said = z.infer<typeof SaidSchema>[number][1];
type CameAlong = Readonly<Record<Kind, Map<string, Said>>>;
const CameAlongSchema = z.object({
  /** Missing in what 4.7.1 has written. */
  assistant: SaidSchema.optional(),
  schedules: SaidSchema,
  watchers: SaidSchema,
  checks: SaidSchema,
  channels: SaidSchema,
});

/** Those of one kind, while their module is on. */
export interface SelfRunning {
  /** `begins`: that is still under way. `waits`: something it needs is missing. `off`: the user can turn it on. */
  look(): ReadonlyArray<{ readonly id: string; readonly state: 'runs' | 'begins' | 'waits' | 'off' }>;
  turn(id: string, isOn: boolean): void;
}

const runsOr = (isOn: boolean): 'runs' | 'off' => (isOn ? 'runs' : 'off');

export const schedulesOf = (schedules: ScheduleSwitches): SelfRunning => ({
  look: () => schedules.list().filter((schedule) => !isScheduleOver(schedule)).map(({ id, enabled }) => ({ id, state: runsOr(enabled) })),
  turn: (id, isOn) => schedules.turn(id, isOn),
});

export const watchersOf = (watchers: WatcherRegistry): SelfRunning => ({
  look: () => watchers.list().map(({ id, state }) => ({ id, state: runsOr(state === 'running' || state === 'degraded') })),
  turn: (id, isOn) => void (isOn ? watchers.resume(id) : watchers.pause(id)),
});

export const checksOf = (checks: CiWatchService): SelfRunning => ({
  look: () => checks.list(true).filter(({ retiredAt, endedBy }) => retiredAt === undefined || endedBy === 'stopped')
    .map(({ id, retiredAt }) => ({ id, state: runsOr(retiredAt === undefined) })),
  turn: (id, isOn) => (isOn ? checks.startAgain(id) : checks.stop(id)),
});

export const channelsOf = (channels: ChannelManager): SelfRunning => ({
  look: () => channels.listeners().map(({ id, isWanted, isAtWork, isBeginning }) => ({
    id, state: !isWanted ? 'off' : isAtWork ? 'runs' : isBeginning ? 'begins' : 'waits',
  })),
  turn: (id, isOn) => channels.turnListener(id, isOn),
});

/** Paused, it only answers. `isHere`: no other machine of the group has it. */
export const assistantOf = (assistant: Assistant, isHere: () => boolean): SelfRunning => ({
  look: () => (assistant.chat ? [{ id: ASSISTANT_CHAT_ID, state: assistant.settings.isPaused ? 'off' : isHere() ? 'runs' : 'waits' }] : []),
  turn: (_id, isOn) => void assistant.change({ isPaused: !isOn }),
});

export class CopiedHomeState {
  private readonly there = new Map<Kind, SelfRunning>();
  /** Missing in an installation that isn't a copy. */
  private came: CameAlong | undefined;
  private told = '';
  private readonly notice = new ChangeNotice(() => { if (!this.sink.isClosed()) this.tell(); }, LOOK_EVERY_MS);

  constructor(
    private readonly sink: EventSink,
    private readonly onChanged: (copiedHome: CopiedHome | undefined) => void,
  ) {}

  /** To be called when a module that has some of them has started, or with `null` when it has ended. */
  has(kind: Kind, those: SelfRunning | null): void {
    if (those) this.there.set(kind, those);
    else this.there.delete(kind);
    this.changed();
  }

  /** To be called when one of them may have started or stopped, or is gone. */
  readonly changed = (): void => {
    if (this.came) this.notice.changed();
  };

  /** To be called once the modules have started, and before anything new can be made. */
  begin(): void {
    onceAfterImport(this.sink.db, 'runs-by-itself', ({ isClone }) => {
      if (!isClone) return;
      // What was stopped in a copy that this one was made of runs at neither of the two, and can be started here too.
      const before = this.read();
      this.came = this.each((kind) => new Map(this.look(kind).flatMap(({ id, state }): [string, Said][] => (
        state !== 'off' ? [[id, 'open']] : before?.[kind].get(id) === 'stopped' ? [[id, 'stopped']] : []
      ))));
      this.save();
    });
    this.came = this.read();
    this.tell();
  }

  /** Stops here what runs on both computers, or lets it run on both, also what was stopped before. */
  decide(runsHere: boolean): void {
    const { came } = this;
    if (!came) return;
    this.sink.db.transaction(() => {
      for (const kind of KINDS) {
        for (const { id, state } of this.look(kind)) {
          const said = came[kind].get(id);
          if (said === undefined) continue;
          if (!runsHere) {
            if (state !== 'runs' && state !== 'begins') continue;
            this.there.get(kind)?.turn(id, false);
            came[kind].set(id, 'stopped');
          } else if (state !== 'off') {
            came[kind].set(id, 'both');
          } else if (said === 'stopped') {
            this.there.get(kind)?.turn(id, true);
            came[kind].set(id, 'both');
          }
        }
      }
      this.save();
    })();
    this.tell();
  }

  private look(kind: Kind): ReturnType<SelfRunning['look']> {
    const isOff = (kind === 'schedules' || kind === 'watchers')
      && !isSwitchOn(SCHEDULES_AND_WATCHERS, this.sink.getSetting<unknown>(SCHEDULES_AND_WATCHERS.key, undefined));
    return isOff ? [] : this.there.get(kind)?.look() ?? [];
  }

  private tell(): void {
    const { came } = this;
    if (!came) return;
    const running = new Set<CopiedPart>();
    const stopped = new Set<CopiedPart>();
    let isOpen = false;
    let isNew = false;
    for (const kind of KINDS) {
      for (const { id, state } of this.look(kind)) {
        const said = came[kind].get(id);
        if (said === undefined) continue;
        // Turned on or off in its list, it was decided on there.
        if (said === (state === 'off' ? 'open' : 'stopped')) {
          came[kind].set(id, 'both');
          isNew = true;
        }
        if (state === 'runs') {
          running.add(PART_OF[kind]);
          isOpen ||= said === 'open';
        } else if (state === 'off' && said === 'stopped') {
          stopped.add(PART_OF[kind]);
        }
      }
    }
    if (isNew) this.save();
    const listed = (parts: ReadonlySet<CopiedPart>): CopiedPart[] => COPIED_PARTS.filter((part) => parts.has(part));
    const copiedHome: CopiedHome | undefined = running.size + stopped.size === 0
      ? undefined
      : { running: listed(running), stopped: listed(stopped), isOpen };
    const text = copiedHome ? JSON.stringify(copiedHome) : '';
    if (text === this.told) return;
    this.told = text;
    this.onChanged(copiedHome);
  }

  private each<T>(of: (kind: Kind) => T): Readonly<Record<Kind, T>> {
    return { assistant: of('assistant'), schedules: of('schedules'), watchers: of('watchers'), checks: of('checks'), channels: of('channels') };
  }

  private read(): CameAlong | undefined {
    const { data } = CameAlongSchema.safeParse(this.sink.getSetting<unknown>(CAME_ALONG_SETTING, undefined));
    return data && this.each((kind) => new Map(data[kind] ?? this.assistantOfBefore()));
  }

  /** In a copy that was made when nothing was said of the assistant yet: it came along if its chat is from before the copy. */
  private assistantOfBefore(): [string, Said][] {
    const copiedAt = importedHome(this.sink.db)?.at ?? 0;
    return this.look('assistant')
      .filter(({ id, state }) => state !== 'off' && (this.sink.getSession(id)?.createdAt ?? Infinity) <= copiedAt)
      .map(({ id }) => [id, 'open']);
  }

  private save(): void {
    const { came } = this;
    if (came) this.sink.setSetting(CAME_ALONG_SETTING, this.each((kind) => [...came[kind]]));
  }
}

export function registerCopiedHomeRpcs(ctx: ModuleContext, copiedHome: CopiedHomeState): void {
  ctx.registerRpc({
    method: 'daemon.copy.decide',
    riskClass: 'admin',
    description: 'In a copied installation, stop the assistant, schedules, watches and chat listeners that came with it, or let them run on both computers',
    inputSchema: z.object({ runsHere: z.boolean() }),
    handler: async ({ runsHere }) => {
      copiedHome.decide(runsHere);
      return { ok: true };
    },
  });
}
