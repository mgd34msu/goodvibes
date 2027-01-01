import { folderAfter, ShellCommands, type DriverSessionOptions } from '@goodvibes/driver-core';
import { asPlainRecord, plainRecords } from './approval-guard.ts';

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The commands that Claude and its helpers run, as one running `claude` reports them. */
export class ClaudeShellCommands {
  private readonly commands: ShellCommands;
  /** The calls of those that go on in the background, by the task they have become. */
  private readonly calls = new Map<string, string>();
  /** Where the next command starts: it stays where the last one went. */
  private folder: string;

  constructor(tell: DriverSessionOptions['onShellCommand'], folder: string) {
    this.commands = new ShellCommands(tell);
    this.folder = folder;
  }

  note(frame: Readonly<Record<string, unknown>>): void {
    const blocks = plainRecords(asPlainRecord(frame['message'])?.['content']);
    // Those of a helper all start in the folder of the conversation.
    const isRoot = !frame['parent_tool_use_id'];
    if (frame['type'] === 'assistant') {
      for (const { type, name, id, input } of blocks) {
        if (type !== 'tool_use' || name !== 'Bash' || typeof id !== 'string') continue;
        const { command, run_in_background: isBackground } = asPlainRecord(input) ?? {};
        this.commands.note(id, { text: command, folder: isRoot ? this.folder : undefined, isBackground: isBackground === true });
      }
    } else if (frame['type'] === 'user') {
      const results = blocks.filter(({ type }) => type === 'tool_result');
      // A command that took long can have become one in the background.
      const task = results.length === 1 ? text(asPlainRecord(frame['tool_use_result'])?.['backgroundTaskId']) : undefined;
      for (const { tool_use_id: id, is_error: isError, content } of results) {
        if (typeof id !== 'string') continue;
        if (task !== undefined) {
          this.commands.leave(id);
          this.calls.set(task, id);
        }
        if (isError !== true && this.commands.isLeft(id)) continue;
        const ended = this.commands.end(id, isError !== true);
        if (isRoot && isError !== true && ended?.text !== undefined) this.goOnAt(folderAfter(ended.text, this.folder), content);
      }
    } else if (frame['type'] === 'system' && frame['subtype'] === 'task_notification') {
      const task = text(frame['task_id']) ?? '';
      const id = text(frame['tool_use_id']) ?? this.calls.get(task);
      this.calls.delete(task);
      if (id !== undefined) this.commands.end(id, frame['status'] === 'completed');
    }
  }

  /** The command a task runs. `callId`: the call that has started it, as far as Claude said. */
  textOf(taskId: string, callId: string | undefined): string | undefined {
    const id = callId ?? this.calls.get(taskId);
    return id === undefined ? undefined : this.commands.textOf(id);
  }

  private goOnAt(folder: string, output: unknown): void {
    // Claude goes back by itself from a folder that is none of the conversation's.
    if (folder !== this.folder && !JSON.stringify(output ?? '').includes('Shell cwd was reset to')) this.folder = folder;
  }

  /** The program is gone, and all of them with it. */
  endAll(): void {
    this.calls.clear();
    this.commands.endAll();
  }
}
