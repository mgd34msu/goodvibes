/** Which module is behind each page. A page is there while its module is switched on. */

export const LIBRARY_MODULES = {
  memory: 'mod-memory', knowledge: 'mod-knowledge', skills: 'mod-skills', templates: 'mod-templates', bookmarks: 'mod-bookmarks',
} as const;

export const PERSONAL_MODULES = {
  calendar: 'mod-calendar', mail: 'mod-email', occasions: 'mod-occasions', checkins: 'mod-checkins', payments: 'mod-payments',
  home: 'mod-homeassistant', profile: 'mod-owner-profile',
} as const;

export const AUTOMATION_MODULES = {
  workflows: 'mod-workflows', schedules: 'mod-schedules', triggers: 'mod-triggers', watchers: 'mod-watchers', ci: 'mod-ci-watch', hooks: 'mod-hooks',
  gitlab: 'forge-gitlab', forgejo: 'forge-forgejo', bitbucket: 'forge-bitbucket', 'azure-devops': 'forge-azure-devops',
  linear: 'tracker-linear', jira: 'tracker-jira',
} as const;

/** Automation is there as soon as one of its own pages is. */
export const WORK_MODULES = { contracts: 'mod-contracts', automation: Object.values(AUTOMATION_MODULES) } as const;

export const PLACES_MODULES = { schedules: 'mod-schedules', channels: 'mod-channels', remote: 'mod-remote-access', power: 'mod-power' } as const;

export const MACHINE_PAGE_MODULES = {
  ssh: 'mod-ssh', links: 'mod-peer-links', tailscale: 'mod-tailscale', cloudflare: 'mod-cloudflare', browser: 'mod-browser', voice: 'mod-voice',
  onepassword: 'secrets-1password',
} as const;

const TABS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  library: LIBRARY_MODULES, personal: PERSONAL_MODULES, places: PLACES_MODULES, work: AUTOMATION_MODULES,
};

/** The module behind a tab that another part of the app leads to. */
export const moduleBehind = (page: string, tab: string): string | undefined => TABS[page]?.[tab];
