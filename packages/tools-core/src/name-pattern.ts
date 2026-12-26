/** What is between two stars: a text as it is, or a regular expression for a fixed number of letters that Python reads as well. */
export type NamePart = string | { readonly like: string };

const plainly = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** Puts the parts of a pattern together, from its beginning to its end. */
export class NameParts {
  private readonly before: NamePart[] = [];
  private text = '';
  /** The same as a regular expression, once a text alone doesn't say it. */
  private like: string | undefined;

  letters(text: string): void {
    this.text += text;
    if (this.like !== undefined) this.like += plainly(text);
  }

  anyOf(like: string): void {
    this.like = (this.like ?? plainly(this.text)) + like;
  }

  star(): void {
    this.before.push(this.last());
    [this.text, this.like] = ['', undefined];
  }

  all(): readonly NamePart[] {
    return [...this.before, this.last()];
  }

  private last(): NamePart {
    return this.like === undefined ? this.text : { like: this.like };
  }
}

/**
 * What a name has to be like when stars in it stand for anything. Each part between two stars is looked for where it comes
 * first after the one before. That is always as good as any later place, so nothing is tried a second time, however many
 * stars there are.
 */
export class NamePattern {
  private readonly inTurn: ReadonlyArray<string | RegExp>;

  constructor(readonly parts: readonly NamePart[], flags = '') {
    const last = parts.length - 1;
    this.inTurn = parts.map((part, i) => (typeof part === 'string' ? part : new RegExp(`${i === 0 ? '^' : ''}${part.like}${i === last ? '$' : ''}`, `sg${flags}`)));
  }

  fits(name: string): boolean {
    const last = this.inTurn.length - 1;
    let at = 0;
    for (const [i, part] of this.inTurn.entries()) {
      if (typeof part !== 'string') {
        part.lastIndex = at;
        const found = part.exec(name);
        if (!found) return false;
        at = found.index + found[0].length;
        continue;
      }
      const from = i === 0 ? 0 : i === last ? name.length - part.length : name.indexOf(part, at);
      if (from < at || !name.startsWith(part, from) || (i === last && from + part.length !== name.length)) return false;
      at = from + part.length;
    }
    return true;
  }
}
