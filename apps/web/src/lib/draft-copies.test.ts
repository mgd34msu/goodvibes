import { afterEach, expect, test } from 'bun:test';
import { keepFields, keepText } from './draft-autosave.ts';
import { keptText } from './draft-copies.ts';

const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
afterEach(() => {
  if (before) Object.defineProperty(globalThis, 'window', before);
  else Reflect.deleteProperty(globalThis, 'window');
});

function storage(): Storage {
  const kept = new Map<string, string>();
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => { kept.set(key, value); },
    removeItem: (key: string) => { kept.delete(key); },
  } as Storage;
}

/** Goes to a window of one browser. All of them share the one storage and have the other for themselves. */
function browser(): (own: Storage) => void {
  const localStorage = storage();
  return (sessionStorage) => {
    Object.defineProperty(globalThis, 'window', { value: { localStorage, sessionStorage }, configurable: true, writable: true });
  };
}

test('two windows on one chat and one form keep their own words, and a new window has the newest that is left', () => {
  const goTo = browser();
  const [first, second, later] = [storage(), storage(), storage()];
  goTo(first);
  keepText('chat', 'written first', '');
  keepFields('form', { title: 'A title' }, {});
  goTo(second);
  keepText('chat', 'written second', '');
  keepFields('form', { text: 'A text' }, {});

  goTo(first);
  expect([keptText('chat'), keptText('form')]).toEqual(['written first', '{"title":"A title"}']);
  goTo(later);
  expect([keptText('chat'), keptText('form')]).toEqual(['written second', '{"title":"A title","text":"A text"}']);

  // The first one sends its own.
  goTo(first);
  keepText('chat', '', 'written first');
  keepFields('form', {}, { title: 'A title' });
  goTo(second);
  expect([keptText('chat'), keptText('form')]).toEqual(['written second', '{"text":"A text"}']);
  goTo(later);
  expect([keptText('chat'), keptText('form')]).toEqual(['written second', '{"text":"A text"}']);

  // The first one writes over what the second wrote, and sends that after the second was closed.
  goTo(first);
  keepText('chat', 'n', '');
  keepText('chat', 'newer', 'n');
  keepFields('form', { text: 'Newer' }, {});
  goTo(later);
  expect([keptText('chat'), keptText('form')]).toEqual(['newer', '{"text":"Newer"}']);
  goTo(first);
  keepText('chat', '', 'newer');
  keepFields('form', {}, { text: 'Newer' });
  goTo(later);
  expect([keptText('chat'), keptText('form')]).toEqual(['written second', '{"text":"A text"}']);
  keepText('chat', '', 'written second');
  expect(keptText('chat')).toBeNull();
});
