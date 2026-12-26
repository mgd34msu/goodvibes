import { describe, expect, test } from 'bun:test';
import { fromSlack, toSlack } from './slack-text.ts';

describe('texts in Slack', () => {
  test('a text comes back as it was sent, and nothing in it is a link or a call', () => {
    const text = 'Array<string> && a > b, &amp; stays. <!channel> <@U0ANN> <https://example.org|here>';
    expect(toSlack(text)).not.toMatch(/[<>]/);
    expect(fromSlack(toSlack(text))).toBe(text);
    // Slack makes links of the addresses in it
    expect(fromSlack('See <https://example.org/?a=1&amp;b=2>, <http://example.org|example.org> or <mailto:a@example.org|a@example.org>'))
      .toBe('See https://example.org/?a=1&b=2, example.org or a@example.org');
  });

  test('what somebody writes there arrives as he sees it', () => {
    const names: Record<string, string> = { U0ANN: 'Ann' };
    expect(fromSlack('<@U0ANN>, <@U0BOB>, <!here>, <!subteam^S1|@devs>: <#C1|general> has <https://example.org|the docs>, <!date^1^{date}|today>', (id) => names[id]))
      .toBe('@Ann, @U0BOB, @here, @devs: #general has the docs (https://example.org), today');
  });
});
