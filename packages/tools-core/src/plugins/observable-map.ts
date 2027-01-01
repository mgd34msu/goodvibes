/** A map that says so whenever something is put into it. */
export class ToldMap<V> extends Map<string, V> {
  private readonly tell: () => void;

  constructor(tell: () => void) {
    super();
    this.tell = tell;
  }

  override set(key: string, value: V): this {
    super.set(key, value);
    this.tell();
    return this;
  }
}
