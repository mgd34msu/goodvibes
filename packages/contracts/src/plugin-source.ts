export const PLUGIN_SOURCE_KINDS = ['file', 'url', 'git'] as const;
export type PluginSourceKind = (typeof PLUGIN_SOURCE_KINDS)[number];

/** Where a repository would be got from over SSH. */
export const isAddressForSsh = (location: string): boolean => /^(?:git\+ssh|ssh\+git|ssh):\/\/|^[^\s/:@]+@[^\s/:]+:/i.test(location.trim());

/** What a plugin is got from when nobody says it: a Git repository, an archive on the web, or a file. */
export function pluginSourceKind(location: string, ref?: string): PluginSourceKind {
  const at = location.trim();
  if (ref?.trim() || isAddressForSsh(at) || /^(?:https?:\/\/[^?#]+\.git\/?$|git:\/\/)/i.test(at)) return 'git';
  return /^https?:\/\//i.test(at) ? 'url' : 'file';
}
