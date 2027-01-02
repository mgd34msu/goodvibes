import { decodeHTMLAttribute } from 'entities/decode';

/** `name="value"`, with or without quotes, or only a name. The first one is that of the tag. */
export const ATTRIBUTES = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** What an attribute of a tag says; empty when only its name stands there. */
export function attribute(tag: string, name: string): string | undefined {
  for (const [, found, a, b, c] of tag.matchAll(ATTRIBUTES)) {
    if (found!.toLowerCase() === name) return decodeHTMLAttribute(a ?? b ?? c ?? '');
  }
  return undefined;
}
