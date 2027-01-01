/** What the person has saved under Keys and Passwords, for the agent to type into pages by its name. */
export interface SavedTexts {
  /** Without the names of what GoodVibes itself uses. */
  readonly names: () => readonly string[];
  /** Says, for a person to read, why there is none. */
  readonly find: (name: string) => Promise<string>;
}

/** Beside a page with a field for a password: what can be typed there, and how. */
export function describeSaved(names: readonly string[]): string {
  return names.length === 0 ? '' : `\n\nSaved by the user: ${names.join(', ')}. To type or paste one, give its name as \`saved\` in place of \`text\`.`;
}
