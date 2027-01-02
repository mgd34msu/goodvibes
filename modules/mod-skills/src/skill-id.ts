const withoutOuterDashes = (id: string): string => id.replace(/^-+|-+$/g, '');

/** The ID of a skill, from its name: the letters and digits of every script. Empty when the name has nothing of that. */
export function skillIdOf(name: string): string {
  return withoutOuterDashes(name.normalize('NFC').trim().replace(/[^\p{L}\p{M}\p{N}._-]/gu, '-'));
}

/** The ID up to 4.7.1, which had only letters from A to Z. */
export function formerSkillIdOf(name: string): string {
  return withoutOuterDashes(name.trim().replace(/[^a-zA-Z0-9._-]/g, '-'));
}
