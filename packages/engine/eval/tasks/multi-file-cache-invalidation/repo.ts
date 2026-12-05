import { TaggedCache } from './cache.ts';

export interface Item {
  readonly id: string;
  readonly name: string;
  readonly category: string;
}

export class ItemRepository {
  private readonly store = new Map<string, Item>();
  private readonly cache = new TaggedCache<unknown>();
  public dbReads = 0;

  constructor(initial: readonly Item[]) {
    for (const item of initial) {
      this.store.set(item.id, item);
    }
  }

  getById(id: string): Item | undefined {
    const key = `item:${id}`;
    const cached = this.cache.get(key) as Item | undefined;
    if (cached) return cached;
    this.dbReads += 1;
    const item = this.store.get(id);
    if (item) this.cache.set(key, item, [`item:${id}`, `cat:${item.category}`]);
    return item;
  }

  listByCategory(category: string): Item[] {
    const key = `list:${category}`;
    const cached = this.cache.get(key) as Item[] | undefined;
    if (cached) return cached;
    this.dbReads += 1;
    const list = [...this.store.values()].filter((it) => it.category === category);
    this.cache.set(key, list, [`cat:${category}`]);
    return list;
  }

  update(id: string, patch: Partial<Omit<Item, 'id'>>): Item | undefined {
    const existing = this.store.get(id);
    if (!existing) return undefined;
    const next: Item = { ...existing, ...patch };
    this.store.set(id, next);
    this.cache.invalidateTag(`item:${id}`);
    return next;
  }
}
