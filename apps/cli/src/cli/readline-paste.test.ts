import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { isLineEditor, PastesInLine } from './readline-paste.ts';

/** A line of `--inline` as it is in a terminal, and what was sent from it. */
function lineInTerminal() {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
  const output = new Writable({ write: (_chunk, _encoding, done) => { done(); } });
  const rl = createInterface({ input, output, terminal: true });
  if (!isLineEditor(rl)) throw new Error('readline has no methods to put a text into its line any more');
  const pastes = new PastesInLine(rl, input, 0, () => {});
  const sent: string[] = [];
  rl.on('line', (line) => { sent.push(pastes.unfold(line)); });
  const type = async (typed: string): Promise<void> => {
    const arrives = once(input, 'data');
    input.write(typed);
    await arrives;
  };
  return { rl, sent, type };
}

describe('a paste in the line of --inline', () => {
  const five = 'one\r\ttwo\r\r/three\rfive';

  test('waits for Enter and goes out as one message', async () => {
    const { rl, sent, type } = lineInTerminal();
    await type('A ');
    await type(`\x1b[200~${five}\x1b[201~`);
    await type(' B');
    expect(rl.line).toBe('A [Pasted 5 lines #1] B');
    expect(sent).toEqual([]);
    await type('\r');
    expect(sent).toEqual(['A one\n\ttwo\n\n/three\nfive B']);
    await type('\x1b[200~two\rlines\x1b[201~');
    expect(rl.line).toBe('two\nlines');
    expect(sent).toHaveLength(1);
    rl.close();
  });

  test('waits for Enter too in a terminal that does not mark it', async () => {
    const { rl, sent, type } = lineInTerminal();
    await type(five);
    await type(' B');
    expect(rl.line).toBe('[Pasted 5 lines #1] B');
    expect(sent).toEqual([]);
    rl.close();
  });
});
