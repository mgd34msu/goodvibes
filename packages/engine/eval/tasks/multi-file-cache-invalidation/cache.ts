import { TagIndex } from './tags.ts';

export class TaggedCache<V> {
  private readonly entries = new Map<string, V>();
  private readonly tags = new TagIndex();

  get(key: string): V | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: V, tags: readonly string[] = []): void {
    this.entries.set(key, value);
    this.tags.add(key, tags);
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  invalidateTag(tag: string): number {
    const keys = this.tags.keysForTag(tag);
    for (const key of keys) {
      this.entries.delete(key);
    }
    this.tags.deleteTag(tag);
    return keys.length;
  }

  size(): number {
    return this.entries.size;
  }
}
