/** What Codex still runs, also after its reply: commands, and helpers in threads of their own. */
import {
  backgroundWorkLabel,
  LEFT_RUNNING,
  ShellCommands,
  type DriverBackgroundWork,
  type DriverCallResult,
  type DriverOpenCall,
  type DriverSessionOptions,
} from '@goodvibes/driver-core';
import { endedCommand, endedHelper, type EndedWork } from './ended-work.ts';
import { list, record, words, type Fields } from './fields.ts';
import { ENDED_WITH_CODEX, leftCommandResult } from './tool-display.ts';

interface RunningCommand {
  readonly threadId: string;
  readonly turnId: unknown;
  readonly processId: unknown;
  readonly label: string;
}

/** A command of the conversation itself whose turn is over. */
interface LeftCommand {
  readonly turnId: unknown;
  /** Its turn was stopped or failed: Codex is not told of its end. */
  readonly isUnwanted: boolean;
}

/** A helper thread, whether it is at work or not. */
interface Helper {
  readonly name?: string | undefined;
  readonly parentId?: string | undefined;
  /** The call that started it. */
  readonly callId?: string | undefined;
  readonly said?: string | undefined;
}

export interface CodexRunningWorkInput {
  readonly cwd: string;
  /** Asks Codex for the terminals of a thread, one page at a time. */
  readonly listTerminals: (params: Fields) => Promise<unknown>;
  readonly onChange: () => void;
  /** Told when something ended that Codex does not go on for by itself. */
  readonly onEnded: (ended: EndedWork) => void;
  /** Told what the row of a command says from now on whose reply is over. */
  readonly onLateResult: (result: DriverCallResult) => void;
  /** Whether Codex is in a turn, in which it sees for itself what its helpers do. */
  readonly isReplying: () => boolean;
  /** Whether Codex is being ended, and with it all it runs. */
  readonly isEnding: () => boolean;
  readonly onShellCommand?: DriverSessionOptions['onShellCommand'];
}

const commandLabel = (command: unknown): string => backgroundWorkLabel(words(command)?.split('\n', 1)[0], 'command', '');

/** The thread that started this one. */
function parentOf(thread: Fields | undefined): string | undefined {
  const spawn = record(record(record(thread?.['source'])?.['subAgent'])?.['thread_spawn']);
  return words(thread?.['parentThreadId']) ?? words(spawn?.['parent_thread_id']);
}

export class CodexRunningWork {
  /** By item id. */
  private readonly commands = new Map<string, RunningCommand>();
  /** Until Codex reports their end, by item id. */
  private readonly left = new Map<string, LeftCommand>();
  /** The newest turn of the conversation itself. */
  private turnId: unknown;
  /** The helper threads that are at work, with the turn they began in. */
  private readonly busyHelpers = new Map<string, unknown>();
  /** Turns that were stopped or failed. Nothing they left is reported. */
  private readonly unwantedTurns = new Set<unknown>();
  private readonly helpers = new Map<string, Helper>();
  private readonly shell: ShellCommands;

  constructor(private readonly input: CodexRunningWorkInput) {
    this.shell = new ShellCommands(input.onShellCommand);
  }

  helperName(threadId: string): string | undefined {
    return this.helpers.get(threadId)?.name;
  }

  list(): readonly DriverBackgroundWork[] {
    return [
      ...[...this.commands].map(([id, { label }]): DriverBackgroundWork => ({ id, kind: 'shell', label })),
      ...[...this.busyHelpers.keys()].map((id): DriverBackgroundWork => ({
        id,
        kind: 'subagent',
        label: backgroundWorkLabel(this.helperName(id), 'helper', ''),
      })),
    ];
  }

  /** The commands whose rows wait for a result although their reply is over. */
  openCalls(): readonly DriverOpenCall[] {
    return [...this.left].flatMap(([callId, { turnId }]) => (this.commands.has(callId) ? { callId, nativeId: words(turnId) } : []));
  }

  /** Codex has ended, and everything with it. */
  clear(): void {
    const open = this.openCalls();
    this.change(() => {
      this.commands.clear();
      this.left.clear();
      this.busyHelpers.clear();
    });
    this.shell.endAll();
    for (const { callId } of open) this.input.onLateResult({ callId, ...ENDED_WITH_CODEX });
  }

  /** Takes a notice of Codex about the thread `inThread`. */
  note(method: string, params: Fields, inThread: string, isHelper: boolean): void {
    const item = record(params['item']);
    let ended: EndedWork | undefined;
    this.change(() => {
      switch (method) {
        case 'thread/started':
          this.noteHelper(record(params['thread']));
          return;
        case 'item/started':
          if (item?.['type'] !== 'commandExecution') return;
          this.commands.set(String(item['id']), {
            threadId: inThread,
            turnId: params['turnId'],
            processId: item['processId'],
            label: commandLabel(item['command']),
          });
          this.shell.note(String(item['id']), { text: item['command'], folder: item['cwd'] });
          return;
        case 'item/completed':
          if (item) ended = this.noteItemEnd(item, inThread, isHelper);
          return;
        case 'turn/started':
          if (isHelper) this.busyHelpers.set(inThread, this.turnId);
          else this.turnId = record(params['turn'])?.['id'];
          return;
        case 'turn/completed':
          if (isHelper) ended = this.noteHelperEnd(inThread, record(params['turn']));
          this.noteTurnEnd(inThread, record(params['turn']), isHelper);
          return;
        case 'thread/closed':
          this.busyHelpers.delete(inThread);
          this.helpers.delete(inThread);
          this.forget((command) => command.threadId === inThread);
      }
    });
    if (ended) this.input.onEnded(ended);
  }

  private change(apply: () => void): void {
    const ids = (): string => JSON.stringify([...this.commands.keys(), ...this.busyHelpers.keys()]);
    const before = ids();
    apply();
    if (ids() !== before) this.input.onChange();
  }

  private forget(isGone: (command: RunningCommand) => boolean): void {
    for (const [itemId, command] of this.commands) {
      if (!isGone(command)) continue;
      this.commands.delete(itemId);
      this.shell.end(itemId, false);
    }
  }

  private noteItemEnd(item: Fields, inThread: string, isHelper: boolean): EndedWork | undefined {
    const id = String(item['id']);
    this.commands.delete(id);
    if (item['type'] === 'commandExecution') {
      const tookMs = typeof item['durationMs'] === 'number' ? item['durationMs'] : 0;
      this.shell.note(id, { text: item['command'], folder: item['cwd'] }, Date.now() - tookMs);
      this.shell.end(id, item['status'] === 'completed');
    }
    const left = this.left.get(id);
    if (left) {
      const { cwd, isEnding, onLateResult } = this.input;
      this.left.delete(id);
      onLateResult({ callId: id, ...leftCommandResult(item, cwd, isEnding()) });
      return left.isUnwanted ? undefined : endedCommand(item);
    }
    if (isHelper && item['type'] === 'agentMessage') this.learn(inThread, { said: words(item['text']) });
    if (!isHelper && item['type'] === 'collabAgentToolCall' && item['tool'] === 'spawnAgent') {
      for (const helper of list(item['receiverThreadIds'])) if (typeof helper === 'string') this.learn(helper, { callId: id });
    }
    return undefined;
  }

  private noteHelper(thread: Fields | undefined): void {
    const id = words(thread?.['id']);
    const name = words(thread?.['agentNickname']) ?? words(thread?.['name']) ?? words(thread?.['agentRole']);
    if (id) this.learn(id, { name, parentId: parentOf(thread) });
  }

  private learn(threadId: string, more: Helper): void {
    const known = Object.fromEntries(Object.entries(more).filter(([, value]) => value !== undefined));
    this.helpers.set(threadId, { ...this.helpers.get(threadId), ...known });
  }

  /** What there is to tell when a helper of the conversation itself ends; one of a helper reports to that helper. */
  private noteHelperEnd(threadId: string, turn: Fields | undefined): EndedWork | undefined {
    const isUnwanted = this.unwantedTurns.has(this.busyHelpers.get(threadId));
    const wasBusy = this.busyHelpers.delete(threadId);
    const { name, parentId, callId, said } = this.helpers.get(threadId) ?? {};
    if (!wasBusy || isUnwanted || (parentId !== undefined && this.helpers.has(parentId)) || this.input.isReplying()) return undefined;
    return endedHelper({ name, turn, said, callId });
  }

  private noteTurnEnd(threadId: string, turn: Fields | undefined, isHelper: boolean): void {
    const isOfTurn = (command: RunningCommand): boolean => command.threadId === threadId && command.turnId === turn?.['id'];
    const isUnwanted = turn?.['status'] === 'interrupted' || turn?.['status'] === 'failed';
    if (isUnwanted && !isHelper) this.unwantedTurns.add(turn['id']);
    // Codex goes on with a command it no longer waits for, also after a turn that was stopped or failed.
    const left = [...this.commands].filter(([, command]) => isOfTurn(command));
    for (const [id, { turnId }] of left) {
      this.shell.leave(id);
      if (!isHelper) this.left.set(id, { turnId, isUnwanted });
    }
    if (left.length > 0) void this.forgetExited(threadId, isOfTurn, isUnwanted);
  }

  /** Codex does not always report the end of a command, so it is asked which terminals are left. */
  private async forgetExited(threadId: string, isOfTurn: (command: RunningCommand) => boolean, isUnwanted: boolean): Promise<void> {
    const live = new Set<unknown>();
    try {
      let cursor: unknown;
      do {
        const page = record(await this.input.listTerminals({ threadId, ...(cursor ? { cursor } : {}) }));
        for (const terminal of list(page?.['data'])) live.add(record(terminal)?.['processId']);
        cursor = page?.['nextCursor'];
      } while (cursor);
    } catch {
      // One that cannot say it took the commands of such a turn along.
      if (isUnwanted) this.change(() => { this.forget(isOfTurn); });
      return;
    }
    const isGone = (command: RunningCommand): boolean => isOfTurn(command)
      && (typeof command.processId === 'string' ? !live.has(command.processId) : live.size === 0);
    const ofReply = [...this.commands].filter(([id, command]) => this.left.has(id) && isOfTurn(command));
    this.change(() => { this.forget(isGone); });
    // The row of a stopped reply says already that its commands were stopped, and one that finished says that they still run.
    for (const [callId, command] of ofReply) {
      if (isUnwanted && !isGone(command)) this.input.onLateResult({ callId, ...LEFT_RUNNING });
      if (!isUnwanted && isGone(command)) this.input.onLateResult({ callId, status: 'done', detail: 'Ended. Codex did not say how.' });
    }
  }
}
