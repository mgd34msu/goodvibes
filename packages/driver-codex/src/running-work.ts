/** What Codex still runs, also after its reply: commands, and helpers in threads of their own. */
import { backgroundWorkLabel, ShellCommands, type DriverBackgroundWork, type DriverSessionOptions } from '@goodvibes/driver-core';
import { endedCommand, endedHelper, type EndedWork } from './ended-work.ts';
import { list, record, words, type Fields } from './fields.ts';

interface RunningCommand {
  readonly threadId: string;
  readonly turnId: unknown;
  readonly processId: unknown;
  readonly label: string;
}

/** A helper thread, whether it is at work or not. */
interface Helper {
  readonly name?: string | undefined;
  readonly parentId?: string | undefined;
  /** The call that started it. */
  readonly callId?: string | undefined;
  readonly said?: string | undefined;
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
  /** Commands of the conversation itself whose turn is over, until Codex reports their end. */
  private readonly leftRunning = new Set<string>();
  /** The newest turn of the conversation itself. */
  private turnId: unknown;
  /** The helper threads that are at work, with the turn they began in. */
  private readonly busyHelpers = new Map<string, unknown>();
  /** Turns that were stopped or failed. Nothing they left is reported. */
  private readonly unwantedTurns = new Set<unknown>();
  private readonly helpers = new Map<string, Helper>();
  private readonly shell: ShellCommands;

  constructor(
    /** Asks Codex for the terminals of a thread, one page at a time. */
    private readonly listTerminals: (params: Fields) => Promise<unknown>,
    private readonly onChange: () => void,
    /** Told when something ended that Codex does not go on for by itself. */
    private readonly onEnded: (ended: EndedWork) => void,
    /** Whether Codex is in a turn, in which it sees for itself what its helpers do. */
    private readonly isReplying: () => boolean,
    onShellCommand?: DriverSessionOptions['onShellCommand'],
  ) {
    this.shell = new ShellCommands(onShellCommand);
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

  /** Codex has ended, and everything with it. */
  clear(): void {
    this.change(() => {
      this.commands.clear();
      this.leftRunning.clear();
      this.busyHelpers.clear();
    });
    this.shell.endAll();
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
    if (ended) this.onEnded(ended);
  }

  private change(apply: () => void): void {
    const ids = (): string => JSON.stringify([...this.commands.keys(), ...this.busyHelpers.keys()]);
    const before = ids();
    apply();
    if (ids() !== before) this.onChange();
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
    if (this.leftRunning.delete(id)) return endedCommand(item);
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
    if (!wasBusy || isUnwanted || (parentId !== undefined && this.helpers.has(parentId)) || this.isReplying()) return undefined;
    return endedHelper({ name, turn, said, callId });
  }

  private noteTurnEnd(threadId: string, turn: Fields | undefined, isHelper: boolean): void {
    const isOfTurn = (command: RunningCommand): boolean => command.threadId === threadId && command.turnId === turn?.['id'];
    // A turn that is stopped or fails takes its commands along; a finished one can leave some running.
    if (turn?.['status'] === 'interrupted' || turn?.['status'] === 'failed') {
      this.forget(isOfTurn);
      if (!isHelper) this.unwantedTurns.add(turn['id']);
      return;
    }
    const left = [...this.commands].filter(([, command]) => isOfTurn(command));
    for (const [id] of left) this.shell.leave(id);
    if (!isHelper) for (const [id] of left) this.leftRunning.add(id);
    if (left.length > 0) void this.forgetExited(threadId, isOfTurn);
  }

  /** Codex does not always report the end of a command, so it is asked which terminals are left. */
  private async forgetExited(threadId: string, isOfTurn: (command: RunningCommand) => boolean): Promise<void> {
    const live = new Set<unknown>();
    try {
      let cursor: unknown;
      do {
        const page = record(await this.listTerminals({ threadId, ...(cursor ? { cursor } : {}) }));
        for (const terminal of list(page?.['data'])) live.add(record(terminal)?.['processId']);
        cursor = page?.['nextCursor'];
      } while (cursor);
    } catch {
      return;
    }
    this.change(() => {
      this.forget((command) => isOfTurn(command)
        && (typeof command.processId === 'string' ? !live.has(command.processId) : live.size === 0));
    });
  }
}
