export class LruCache {
  constructor(capacity) {
    this.capacity = capacity;
    this.map = new Map();
  }
  get(key) { return this.map.get(key); }
  set(key, value) { this.map.set(key, value); }
  delete(key) { return this.map.delete(key); }
  get size() { return this.map.size; }
}
