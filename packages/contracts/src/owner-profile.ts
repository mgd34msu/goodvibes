/** What stands on the user's profile beside their name: a few words about themselves, where else they are found, and a picture. */

const SITES: ReadonlyArray<readonly [host: string, name: string]> = [
  ['github.com', 'GitHub'], ['gitlab.com', 'GitLab'], ['codeberg.org', 'Codeberg'], ['bitbucket.org', 'Bitbucket'],
  ['linkedin.com', 'LinkedIn'], ['x.com', 'X'], ['twitter.com', 'X'], ['bsky.app', 'Bluesky'], ['threads.net', 'Threads'], ['threads.com', 'Threads'],
  ['instagram.com', 'Instagram'], ['facebook.com', 'Facebook'], ['youtube.com', 'YouTube'], ['twitch.tv', 'Twitch'], ['discord.gg', 'Discord'],
  ['discord.com', 'Discord'], ['reddit.com', 'Reddit'], ['stackoverflow.com', 'Stack Overflow'], ['huggingface.co', 'Hugging Face'],
  ['npmjs.com', 'npm'], ['medium.com', 'Medium'], ['substack.com', 'Substack'], ['dev.to', 'DEV'], ['dribbble.com', 'Dribbble'], ['behance.net', 'Behance'],
];

// `URL.parse` is missing in Safari 17
function parsed(address: string): URL | undefined {
  try {
    return new URL(address);
  } catch {
    return undefined;
  }
}

/** The address of a link as the user wrote it, also without `https://`; nothing when it is none. */
export function linkAddress(written: string): string | undefined {
  const text = written.trim();
  const url = parsed(/^[a-z][a-z\d+.-]*:\/\//iu.test(text) ? text : `https://${text}`);
  if (!url || !/^https?:$/u.test(url.protocol) || /\s/u.test(text) || !/^(?:localhost|.+\..+)$/u.test(url.hostname)) return undefined;
  return url.href;
}

/** `GitHub` for a site many know, otherwise the name of its host. */
export function linkName(address: string): string {
  const host = (parsed(address)?.hostname ?? address).replace(/^www\./u, '');
  return SITES.find(([site]) => host === site || host.endsWith(`.${site}`))?.[1] ?? host;
}
