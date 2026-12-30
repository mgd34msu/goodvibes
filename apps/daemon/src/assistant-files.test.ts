import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { AssistantStore } from '@goodvibes/mod-assistant';
import { assistantFolder } from '@goodvibes/sandbox';
import { AssistantFiles } from './assistant-files.ts';
import { runDaemonMigrations } from './daemon-migrations.ts';

const dir = mkdtempSync(join(tmpdir(), 'gv-assistant-files-'));
const ends: (() => void)[] = [];
afterAll(() => {
  for (const end of ends) end();
  rmSync(dir, { recursive: true, force: true });
});

function machine(name: string) {
  const dataDir = join(dir, name);
  mkdirSync(assistantFolder(dataDir), { recursive: true, mode: 0o700 });
  const sink = new EventSink(join(dataDir, 'goodvibes.db'));
  runDaemonMigrations(sink);
  const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
  const files = new AssistantFiles({
    sink, engine, dataDir, assistantMachines: { where: () => undefined, onMachineBack: () => () => {} },
  } as unknown as ConstructorParameters<typeof AssistantFiles>[0], new AssistantStore(sink.db, name, 'files'));
  ends.push(() => {
    files.dispose();
    engine.dispose();
    sink.close();
  });
  const at = (file: string): string => join(assistantFolder(dataDir), file);
  let cursor: string | undefined;
  return {
    files,
    write: (file: string, text: string): void => writeFileSync(at(file), text),
    remove: (file: string): void => rmSync(at(file)),
    read: (file: string): string | undefined => (existsSync(at(file)) ? readFileSync(at(file), 'utf8') : undefined),
    /** Gives the other one what it doesn't have yet, and waits until that is in its place there. */
    giveTo: async (to: AssistantFiles): Promise<void> => {
      for (;;) {
        const { changes, cursor: next } = files.changesSince(cursor, 300_000);
        cursor = next;
        if (changes.length === 0) break;
        to.take(changes);
      }
      while (to.atWork()) await to.atWork();
    },
  };
}

test('a file that was changed on this disk is neither overwritten nor deleted by what another machine did with it', async () => {
  const [laptop, desktop] = [machine('laptop'), machine('desktop')];
  const large = 'So much text goes in several pieces. '.repeat(20_000);
  for (const [file, text] of [['notes.md', 'one'], ['plan.md', 'plan'], ['old.md', 'old'], ['large.txt', large]] as const) laptop.write(file, text);
  await laptop.files.lookThrough();
  await laptop.giveTo(desktop.files);
  expect(['notes.md', 'plan.md', 'old.md'].map(desktop.read)).toEqual(['one', 'plan', 'old']);
  expect(desktop.read('large.txt') === large).toBe(true);

  laptop.write('notes.md', 'one, and more from the laptop');
  laptop.remove('plan.md');
  laptop.remove('old.md');
  await laptop.files.lookThrough();
  // Nobody has looked at these yet when that comes.
  desktop.write('notes.md', 'one, and mine');
  desktop.write('plan.md', 'plan, and mine');
  await laptop.giveTo(desktop.files);
  const kept = ['one, and mine', 'plan, and mine', undefined];
  expect(['notes.md', 'plan.md', 'old.md'].map(desktop.read)).toEqual(kept);

  await desktop.files.lookThrough();
  await desktop.giveTo(laptop.files);
  await laptop.giveTo(desktop.files);
  expect(['notes.md', 'plan.md', 'old.md'].map(laptop.read)).toEqual(kept);
  expect(['notes.md', 'plan.md', 'old.md'].map(desktop.read)).toEqual(kept);
});
