import type { DriverSessionOptions } from '@goodvibes/driver-core';

type Fields = Readonly<Record<string, unknown>>;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

/** Whether a part of a message is a command of OpenCode 1 that has ended. */
export function isEndedCommand({ type, tool, state }: Fields): boolean {
  return type === 'tool' && tool === 'bash' && /^(?:completed|error)$/.test(String(record(state)['status']));
}

/** Tells of each command that OpenCode 1 or a helper of it has run. Its end can be reported more than once. */
export class OpenCodeShellCommands {
  private readonly told = new Set<unknown>();

  constructor(private readonly tell: DriverSessionOptions['onShellCommand']) {}

  note(part: Fields): void {
    if (!isEndedCommand(part) || this.told.has(part['id'])) return;
    this.told.add(part['id']);
    const { status, input, time, metadata } = record(part['state']);
    const { command, workdir } = record(input);
    const { start } = record(time);
    const { exit } = record(metadata);
    if (typeof start !== 'number') return;
    try {
      this.tell?.({
        text: words(command),
        folder: words(workdir),
        startedAt: start,
        isDone: status === 'completed' && (typeof exit !== 'number' || exit === 0),
      });
    } catch {
      // Its own affair.
    }
  }
}
