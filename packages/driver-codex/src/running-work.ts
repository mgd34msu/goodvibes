/** What Codex still runs, also after its reply: commands, and helpers in threads of their own. */
import { backgroundWorkLabel, type DriverBackgroundWork } from '@goodvibes/driver-core';
import { list, record, words, type Fields } from './fields.ts';

interface RunningCommand {
  readonly threadId: string;
  readonly turnId: unknown;
  readonly processId: unknown;
  readonly label: string;
}

const commandLabel = (command: unknown): string => backgroundWorkLabel(words(command)?.split('\n', 1)[0], 'command', '');

export class CodexRunningWork {
  /** By item id. */
  private readonly commands = new Map<string, RunningCommand>();
  /** The helper threads that are at work. */
  private readonly busyHelpers = new Set<string>();
  /** What Codex calls the helper threads, whether they are at work or not. */
  private readonly helperNames = new Map<string, string>();

  constructor(
    /** Asks Codex for the terminals of a thread, one page at a time. */
    private readonly listTerminals: (params: Fields) => Promise<unknown>,
    private readonly onChange: () => void,
  ) {}

  helperName(threadId: string): string | undefined {
    return this.helperNames.get(threadId);
  }

  list(): readonly DriverBackgroundWork[] {
    return [
      ...[...this.commands].map(([id, { label }]): DriverBackgroundWork => ({ id, kind: 'shell', label })),
      ...[...this.busyHelpers].map((id): DriverBackgroundWork => ({
        id,
        kind: 'subagent',
        label: backgroundWorkLabel(this.helperNames.get(id), 'helper', ''),
      })),
    ];
  }

  /** Codex has ended, and everything with it. */
  clear(): void {
    this.change(() => {
      this.commands.clear();
      this.busyHelpers.clear();
    });
  }

  /** Takes a notice of Codex about the thread `inThread`. */
  note(method: string, params: Fields, inThread: string, isHelper: boolean): void {
    const item = record(params['item']);
    this.change(() => {
      switch (method) {
        case 'thread/started':
          this.noteName(record(params['thread']));
          return;
        case 'item/started':
          if (item?.['type'] !== 'commandExecution') return;
          this.commands.set(String(item['id']), {
            threadId: inThread,
            turnId: params['turnId'],
            processId: item['processId'],
            label: commandLabel(item['command']),
          });
          return;
        case 'item/completed':
          if (item) this.commands.delete(String(item['id']));
          return;
        case 'turn/started':
          if (isHelper) this.busyHelpers.add(inThread);
          return;
        case 'turn/completed':
          this.busyHelpers.delete(inThread);
          this.noteTurnEnd(inThread, record(params['turn']));
          return;
        case 'thread/closed':
          this.busyHelpers.delete(inThread);
          this.forget((command) => command.threadId === inThread);
      }
    });
  }

  private change(apply: () => void): void {
    const ids = (): string => JSON.stringify([...this.commands.keys(), ...this.busyHelpers]);
    const before = ids();
    apply();
    if (ids() !== before) this.onChange();
  }

  private forget(isGone: (command: RunningCommand) => boolean): void {
    for (const [itemId, command] of this.commands) {
      if (isGone(command)) this.commands.delete(itemId);
    }
  }

  private noteName(thread: Fields | undefined): void {
    const name = words(thread?.['agentNickname']) ?? words(thread?.['name']) ?? words(thread?.['agentRole']);
    if (name && typeof thread?.['id'] === 'string') this.helperNames.set(thread['id'], name);
  }

  private noteTurnEnd(threadId: string, turn: Fields | undefined): void {
    const isOfTurn = (command: RunningCommand): boolean => command.threadId === threadId && command.turnId === turn?.['id'];
    // A turn that is stopped or fails takes its commands along; a finished one can leave some running.
    if (turn?.['status'] === 'interrupted' || turn?.['status'] === 'failed') this.forget(isOfTurn);
    else if ([...this.commands.values()].some(isOfTurn)) void this.forgetExited(threadId, isOfTurn);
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
