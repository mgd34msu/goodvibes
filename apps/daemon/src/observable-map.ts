/** A map that says when something in it has become different. A value that is the same as before is no change. */
export class TellingMap<K, V> extends Map<K, V> {
  constructor(
    private readonly tell: () => void,
    private readonly isSame: (now: V, before: V) => boolean = Object.is,
  ) {
    super();
  }

  override set(key: K, value: V): this {
    const before = this.get(key);
    const isNew = before === undefined || !this.isSame(value, before);
    super.set(key, value);
    if (isNew) this.tell();
    return this;
  }

  override delete(key: K): boolean {
    const wasThere = super.delete(key);
    if (wasThere) this.tell();
    return wasThere;
  }

  override clear(): void {
    const { size } = this;
    super.clear();
    if (size > 0) this.tell();
  }
}
