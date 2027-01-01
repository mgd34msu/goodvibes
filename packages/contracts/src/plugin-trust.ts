export const PLUGINS_INTRODUCTION = "A plugin adds tools, commands or pages to GoodVibes. It doesn't run until you choose how far you trust it. A limited one can read the files of your projects if it asks for that. Only a trusted one can also write files, go online and run programs.";

/** What only a trusted one may do, by the name it has in the manifest. One that asks for it doesn't run with less trust. */
const ONLY_TRUSTED: Readonly<Record<string, string>> = {
  'filesystem.write': 'write files',
  'network.outbound': 'go online',
  'shell.exec': 'run programs',
  'events:read': 'follow everything that goes on in GoodVibes',
};

const inOneLine = (parts: readonly string[], word: 'and' | 'or'): string =>
  [parts.slice(0, -1).join(', '), parts.at(-1)].filter(Boolean).join(` ${word} `);

/** What it asks for that only a trusted one may do, such as "write files and go online". Nothing when there is no such thing. */
export function asksForTrust(capabilities: readonly string[]): string | undefined {
  const asked = Object.entries(ONLY_TRUSTED).flatMap(([name, words]) => (capabilities.includes(name) ? [words] : []));
  return asked.length === 0 ? undefined : inOneLine(asked, 'and');
}

/** What an installed one asks for, by what is noted at its installation. */
export const askedCapabilities = ({ grantedCapabilities, revokedCapabilities = [] }: {
  readonly grantedCapabilities?: { readonly runtime?: readonly string[] | undefined } | undefined;
  readonly revokedCapabilities?: readonly string[] | undefined;
}): readonly string[] => [...(grantedCapabilities?.runtime ?? []), ...revokedCapabilities];

/** What one that asks for these capabilities waits for, as long as nobody has set its trust. */
export function runsOnce(capabilities: readonly string[]): string {
  const asked = asksForTrust(capabilities);
  return asked ? `It runs once it is trusted, because it asks to ${asked}.` : 'It runs once it is limited or trusted.';
}

/** What the trust in one means: in general, or for one that asks for these capabilities. */
export function trustMeans(tier: 'untrusted' | 'limited' | 'trusted', capabilities?: readonly string[]): string {
  if (tier === 'untrusted') return "It doesn't run.";
  const asked = capabilities && asksForTrust(capabilities);
  if (tier === 'limited' && !capabilities) return `It runs, unless it asks to ${inOneLine(Object.values(ONLY_TRUSTED), 'or')}.`;
  if (tier === 'limited' && asked) return `It doesn't run, because it asks to ${asked}.`;
  return 'It runs, and can do everything it asks for.';
}
