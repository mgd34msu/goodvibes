import { describe, expect, test } from 'bun:test';
import { dropLinkTracking, readHistoryUrl } from './index.ts';

describe('links from bookmarks and the browser history', () => {
  test('dropLinkTracking takes out the tracking parts and nothing else', () => {
    expect(dropLinkTracking('https://example.com/a?utm_source=mail&id=7&fbclid=Iw1&gclid=2#part')).toBe('https://example.com/a?id=7#part');
    expect(dropLinkTracking('https://example.com/?utm_medium=x')).toBe('https://example.com/');
    for (const url of [
      'https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1',
      'https://example.com/a%2fb?x=%20&&flag&y=b+c#?utm_source=1',
      'https://mega.example.com/file/aBcD1234#k9QzR7tLw2XvB5nYp8Ha3S',
    ]) {
      expect(dropLinkTracking(url)).toBe(url);
    }
  });

  test('readHistoryUrl gives the whole link of a web page and nothing for other links', () => {
    expect(readHistoryUrl(' https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1#start ')).toEqual({
      url: 'https://us02web.zoom.us/j/123456?pwd=S0m3Pa55w0rd.1#start',
      domain: 'us02web.zoom.us',
    });
    expect(readHistoryUrl('javascript:alert(1)')).toBeNull();
    expect(readHistoryUrl('no link')).toBeNull();
  });
});
