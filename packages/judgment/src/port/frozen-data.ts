/**
 * Makes an answer and everything in it unchangeable. Throws, and changes
 * nothing, when it holds anything but plain data: a getter, a function, an
 * object of a class.
 */
export function freezeData<T extends object>(data: T): T {
  const pending: unknown[] = [data], visited = new Set<object>(), freeze: object[] = [];
  while (pending.length) {
    const node = pending.pop();
    if (typeof node === 'function' || typeof node === 'symbol' || typeof node === 'bigint') throw new TypeError('Invalid native judgment data');
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    const prototype: unknown = Object.getPrototypeOf(node);
    if (Array.isArray(node) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new TypeError('Invalid native judgment data');
    visited.add(node); freeze.push(node);
    for (const key of Reflect.ownKeys(node)) {
      const slot = Object.getOwnPropertyDescriptor(node, key);
      if (typeof key !== 'string' || !slot || !('value' in slot)) throw new TypeError('Invalid native judgment data');
      pending.push(slot.value);
    }
  }
  for (const node of freeze.reverse()) Object.freeze(node);
  return data;
}
