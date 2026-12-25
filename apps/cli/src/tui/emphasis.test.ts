import { expect, test } from 'bun:test';
import { formatMarkdownInline } from './markdown-table.ts';
import { resolveTuiTheme } from './themes.ts';

/** Bold as <b>, italic as <i>, other styles left out. */
function drawn(text: string): string {
  const theme = { ...resolveTuiTheme('goodvibes-dark', { COLORTERM: 'truecolor' }), code: '' };
  let end = '';
  return formatMarkdownInline(text, theme).replace(/\x1b\[(\d+)m/g, (_m, code: string) => {
    if (code === '1') { end = `</b>${end}`; return '<b>'; }
    if (code === '3') { end = `</i>${end}`; return '<i>'; }
    const closing = end;
    end = '';
    return closing;
  });
}

test('stars go away only around bold and italic text', () => {
  const texts = [
    'a * b * c', '2*3*4=24', '2**8 is 256 and 2**10 is 1024', '(a+b)*(c+d)*(e)', 'n*(n-1)*(n-2)', 'f(x)**2 + g(y)**2',
    '*.ts and *.js', '*.ts and foo*', 'src/**/*.ts, src/**/*.js', '**/*.ts and src/**', '**/dist/**, **/build/**', 'src/* and lib/*',
    'COUNT(*) and SUM(*)', '"*" or "**"', "'*', '*'", '*args, **kwargs', '**kwargs and a*', 'int *p, *q', 'char* a, b*', '*/5 * * * *',
    '5* hotel, 4* hotel', 'one * two', '**not closed', '*',
  ];
  for (const text of texts) expect(drawn(text)).toBe(text);

  expect(drawn('**bold** and *italic*')).toBe('<b>bold</b> and <i>italic</i>');
  expect(drawn('***both***')).toBe('<b><i>both</i></b>');
  expect(drawn('**bold *both* bold**')).toBe('<b>bold </b><b><i>both</i></b><b> bold</b>');
  expect(drawn('**Yes**/**No**, (**a**) "**b**"')).toBe('<b>Yes</b>/<b>No</b>, (<b>a</b>) "<b>b</b>"');
  expect(drawn('**R**ead **E**val, re**Act**')).toBe('<b>R</b>ead <b>E</b>val, re<b>Act</b>');
  expect(drawn('**`rm *.ts`** and **see `a * b`:** x')).toBe('<b>rm *.ts</b> and <b>see </b><b>a * b</b><b>:</b> x');
  expect(drawn('**2 * 3** is *2 * 3*')).toBe('<b>2 * 3</b> is <i>2 * 3</i>');
  expect(drawn('**中文（说明）**中文')).toBe('<b>中文（说明）</b>中文');
  expect(drawn('2 \\* 3 \\* 4')).toBe('2 * 3 * 4');
});
