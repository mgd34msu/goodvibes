import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState } from '@goodvibes/client-runtime';
import { JoinedOutput, sessionFolder } from '@goodvibes/sandbox';
import { SendingStoppedError } from './send-message.ts';
import { ShellOutputs, SHOWN_TO_MODEL } from './shell-outputs.ts';
import { EnteredLines, type EnteredLine } from './tui/entered-lines.ts';

const client = { getState: createInitialClientState, subscribeState: () => () => {} };

describe('commands typed with !', () => {
  it('has the output of every command go along with the next message of its chat, the end of a long one too', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'typed-commands-'));
    const folder = join(sessionFolder('chat', dataDir) ?? '', 'tmp');
    const outputs = new ShellOutputs(dataDir);
    const ranAs = async (command: string, text: string): Promise<void> => {
      const output = new JoinedOutput(256 * 1024, { folder, shownAs: folder, from: 4096 });
      await output.addFrom(0, Buffer.from(text));
      await output.endOf(0);
      await output.finish();
      await outputs.add('chat', { command, exit: '0', output, asText: (all) => all }, async () => undefined);
    };
    const long = `first line\n${'in between\n'.repeat(20_000)}the error\n`;
    await ranAs('long', long);
    for (let i = 1; i <= 6; i += 1) await ranAs(`command ${i}`, `output ${i}\n`);

    expect(outputs.take('another chat', 'own-agent', () => [])).toEqual([]);
    // The message that takes them fails, and GoodVibes is closed before it is sent again.
    outputs.putBack('chat', outputs.take('chat', 'own-agent', () => []));
    const taken = new ShellOutputs(dataDir).take('chat', 'own-agent', () => []);
    expect(taken.map(({ command }) => command)).toEqual(['long', ...[1, 2, 3, 4, 5, 6].map((i) => `command ${i}`)]);
    const [first] = taken;
    expect(first?.text.startsWith('first line\n')).toBe(true);
    expect(first?.text.endsWith('the error\n')).toBe(true);
    expect(first?.text.length).toBeLessThan(SHOWN_TO_MODEL + 1024);
    expect(readFileSync(first?.file ?? '', 'utf8')).toBe(long);
    expect(outputs.take('chat', 'own-agent', () => [])).toEqual([]);
  });

  it('sends a message to the chat it was written in, after the command that runs there', async () => {
    const lines = new EnteredLines(client);
    const done: string[] = [];
    const lineIn = (sessionId: string): EnteredLine => ({ sessionId, modeOverride: undefined });
    const message = (line: EnteredLine, text: string): Promise<void> =>
      lines.add(line, async () => { done.push(`${text} in ${line.sessionId}`); }, () => 'after-commands');

    const command = Promise.withResolvers<void>();
    const runs = lines.add(lineIn('one'), async (hasBegun) => {
      hasBegun();
      await command.promise;
      done.push('command');
    }, () => 'command');
    const held = message(lineIn('one'), 'held');
    const opens = lineIn('one');
    const opened = lines.add(opens, async () => { lines.moveTo(opens, 'two'); });
    // Typed while the first chat was still on screen, for the one that was about to open.
    await Promise.all([opened, message(lineIn('one'), 'next')]);
    expect(done).toEqual(['next in two']);
    expect(lines.hasWaiting('one')).toBe(true);
    command.resolve();
    await Promise.all([runs, held]);
    expect(done).toEqual(['next in two', 'command', 'held in one']);
  });

  it('gives a message back that still waits for a command when GoodVibes is closed', async () => {
    const lines = new EnteredLines(client);
    const begun = Promise.withResolvers<void>();
    const command = Promise.withResolvers<void>();
    const runs = lines.add({ sessionId: 'one', modeOverride: undefined }, (hasBegun) => {
      hasBegun();
      begun.resolve();
      return command.promise;
    }, () => 'command');
    await begun.promise;
    let isSent = false;
    const failed = lines
      .add({ sessionId: 'one', modeOverride: undefined }, async () => { isSent = true; }, () => 'after-commands')
      .catch((err: unknown) => err);
    while (!lines.hasWaiting('one')) await Promise.resolve();
    lines.close();
    command.resolve();
    await Promise.all([runs, lines.settled()]);
    expect(await failed).toBeInstanceOf(SendingStoppedError);
    expect(isSent).toBe(false);
  });
});
