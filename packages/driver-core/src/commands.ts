/** A command an outside program offers, typed as `/name` at the start of a message. */
export interface DriverCommand {
  readonly name: string;
  readonly description?: string | undefined;
  /** What the program expects after the name, in its own words. */
  readonly argumentHint?: string | undefined;
}

/**
 * The command a message to an outside program begins with. A program takes one of its own commands only
 * when nothing stands before it.
 */
export function programCommand(message: string): { readonly name: string; readonly rest: string } | undefined {
  const text = message.trim();
  const [typed = ''] = text.split(/\s/u, 1);
  const name = typed.slice(1);
  // `/home/me/x` is a path.
  if (!typed.startsWith('/') || !name || name.includes('/')) return undefined;
  return { name, rest: text.slice(typed.length).trimStart() };
}

/** `/compact`, for the programs that shorten their conversation by a request instead of a message. */
export const COMPACT_COMMAND: DriverCommand = { name: 'compact', description: 'Shorten the conversation to a summary' };

export function isCompactCommand(message: string): boolean {
  return programCommand(message)?.name === COMPACT_COMMAND.name;
}
