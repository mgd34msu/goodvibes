/**
 * URL path-segment validation and encoding helpers.
 *
 * `encodeURIComponent` leaves `.` and `..` intact because they are RFC 3986
 * unreserved characters, so interpolating an unchecked identifier into a URL
 * path lets `.` / `..` traverse out of the intended route. These helpers
 * reject empty segments, dot segments, and control characters before encoding.
 */

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validate and percent-encode a single URL path segment.
 * Rejects empty strings, `.`, `..`, and ASCII control characters (including NUL).
 */
export function encodeSafePathSegment(value: string, label: string): string {
  if (value.length === 0 || value === '.' || value === '..' || hasControlChar(value)) {
    throw new Error(`Invalid ${label}: must be a non-empty path segment without '.', '..' or control characters.`);
  }
  return encodeURIComponent(value);
}

/**
 * Validate and percent-encode a slash-separated relative path (such as a model
 * slug like `elevenlabs/tts`). Every segment must satisfy {@link encodeSafePathSegment},
 * so leading/trailing slashes, empty segments (`//`), `.`, `..`, and control
 * characters are all refused.
 */
export function encodeSafeMultiSegmentPath(value: string, label: string): string {
  if (value.length === 0) {
    throw new Error(`Invalid ${label}: must not be empty.`);
  }
  return value
    .split('/')
    .map((segment) => encodeSafePathSegment(segment, label))
    .join('/');
}
