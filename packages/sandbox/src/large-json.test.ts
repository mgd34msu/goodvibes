import { expect, test } from 'bun:test';
import { parseLongJson } from './large-json.ts';

test('a long answer read in steps is what JSON.parse gives, and what is no JSON fails', async () => {
  const text = ` {"result" : {"turns":[${Array.from({ length: 50 }, (_, i) => JSON.stringify({
    id: i,
    said: `"${'\\'.repeat(i)}" [{]} \n ü 😀`,
    [`key "${i}" \\`]: [[], {}, null, true, -1.5e3, '', ['}']],
  })).join(' ,\n')}], "__proto__": {"a":[ 1 , 2 ]}, "7":[], "end":{} } ,"id":3} `;
  for (const atOnce of [1, 40, 500, 100_000]) {
    const read = await parseLongJson(text, JSON.parse, atOnce);
    expect(JSON.stringify(read)).toBe(JSON.stringify(JSON.parse(text)));
  }
  for (const wrong of ['', '[1,]', '[1 2]', '{"a"}', '{"a":1,}', '{a:1}', '[[1]', '{"a":"b}', '[1]]', '["a" "b"]', '[,1]']) {
    expect(() => JSON.parse(wrong)).toThrow();
    await expect(parseLongJson(wrong, JSON.parse, 1)).rejects.toThrow(SyntaxError);
  }
});
