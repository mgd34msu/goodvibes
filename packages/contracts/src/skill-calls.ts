/** The calls with which an agent takes in a skill, in the words their rows have in the chat. */

const READING = 'Reading skill ';
/** What GoodVibes and the outside programs call the tool for it. */
const SKILL_TOOLS: ReadonlySet<string> = new Set(['skills_read', 'skill', 'activate_skill']);
/** The folder of a skill that is read as a file, as Codex does. */
const READ_AS_FILE = /([^\\/\s'"`]+)[\\/]SKILL\.md\b/u;

/** The row of a skill, or of one of the files that belong to it. */
export const skillLabel = (skill: string, file?: string): string => `${READING}${skill}${file ? `: ${file}` : ''}`;

/** The same for a call as an outside program shows it; nothing when it takes in no skill. */
export function skillCallLabel(toolName: string, input: unknown): string | undefined {
  if (!SKILL_TOOLS.has(toolName.toLowerCase()) || typeof input !== 'object' || input === null) return undefined;
  const { id, skill, name } = input as Readonly<Record<string, unknown>>;
  const named = [id, skill, name].find((value) => typeof value === 'string' && value.trim() !== '');
  return named === undefined ? undefined : skillLabel(String(named).trim());
}

/** The skill a call takes in, told by its row. A further file of a skill is none. */
export function skillOfCall({ toolName, label }: { readonly toolName: string; readonly label: string }): string | undefined {
  if (label.startsWith(READING)) {
    const skill = label.slice(READING.length);
    return skill === '' || skill.includes(': ') ? undefined : skill;
  }
  return toolName === 'commandExecution' ? READ_AS_FILE.exec(label)?.[1] : undefined;
}
