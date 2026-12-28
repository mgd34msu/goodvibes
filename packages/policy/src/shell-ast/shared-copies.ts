/**
 * A walk keeps how things stood before each line and in each branch. A copy of all variables and functions for each of them would
 * take longer and longer with the script, so two that are alike share one, until one of them is changed.
 */

export class SharedMap<K, V> {
  constructor(private all = new Map<K, V>(), private isShared = false) {}

  copy(): SharedMap<K, V> {
    this.isShared = true;
    return new SharedMap(this.all, true);
  }

  /** Nothing was changed in either since one was copied from the other. */
  isSameAs(other: SharedMap<K, V>): boolean {
    return this.all === other.all;
  }

  get size(): number {
    return this.all.size;
  }

  get(key: K): V | undefined {
    return this.all.get(key);
  }

  has(key: K): boolean {
    return this.all.has(key);
  }

  set(key: K, value: V): void {
    if (this.all.get(key) === value && this.all.has(key)) return;
    this.own().set(key, value);
  }

  delete(key: K): void {
    if (this.all.has(key)) this.own().delete(key);
  }

  keys(): Iterable<K> {
    return this.all.keys();
  }

  [Symbol.iterator](): Iterator<[K, V]> {
    return this.all[Symbol.iterator]();
  }

  private own(): Map<K, V> {
    if (this.isShared) {
      this.all = new Map(this.all);
      this.isShared = false;
    }
    return this.all;
  }
}

export class SharedSet<T> {
  constructor(private all = new Set<T>(), private isShared = false) {}

  copy(): SharedSet<T> {
    this.isShared = true;
    return new SharedSet(this.all, true);
  }

  get size(): number {
    return this.all.size;
  }

  has(value: T): boolean {
    return this.all.has(value);
  }

  add(value: T): void {
    if (!this.all.has(value)) this.own().add(value);
  }

  addAll(other: SharedSet<T>): void {
    if (other.all === this.all) return;
    for (const value of other.all) this.add(value);
  }

  delete(value: T): void {
    if (this.all.has(value)) this.own().delete(value);
  }

  clear(): void {
    this.all = new Set();
    this.isShared = false;
  }

  [Symbol.iterator](): Iterator<T> {
    return this.all[Symbol.iterator]();
  }

  private own(): Set<T> {
    if (this.isShared) {
      this.all = new Set(this.all);
      this.isShared = false;
    }
    return this.all;
  }
}
