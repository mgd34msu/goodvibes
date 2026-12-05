export class TagIndex {
  private readonly tagToKeys = new Map<string, Set<string>>();

  add(key: string, tags: readonly string[]): void {
    for (const tag of tags) {
      let set = this.tagToKeys.get(tag);
      if (!set) {
        set = new Set<string>();
        this.tagToKeys.set(tag, set);
      }
      set.add(key);
    }
  }

  keysForTag(tag: string): string[] {
    return [...(this.tagToKeys.get(tag) ?? [])];
  }

  deleteTag(tag: string): void {
    this.tagToKeys.delete(tag);
  }
}
