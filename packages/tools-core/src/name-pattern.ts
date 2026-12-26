/**
 * What a name has to be like when stars in it stand for anything. Each part between two stars is looked for where it comes
 * first after the one before. That is always as good as any later place, so nothing is tried a second time, however many
 * stars there are.
 */
export class NamePattern {
  private readonly inTurn: readonly RegExp[];

  /**
   * `parts`: what is before, between and after the stars, as regular expressions in a form that Python reads as well. Each
   * of them stands for a fixed number of letters.
   */
  constructor(readonly parts: readonly string[], flags = '') {
    const last = parts.length - 1;
    this.inTurn = parts.map((part, i) => new RegExp(`${i === 0 ? '^' : ''}${part}${i === last ? '$' : ''}`, `sg${flags}`));
  }

  fits(name: string): boolean {
    let at = 0;
    for (const part of this.inTurn) {
      part.lastIndex = at;
      const found = part.exec(name);
      if (!found) return false;
      at = found.index + found[0].length;
    }
    return true;
  }
}
