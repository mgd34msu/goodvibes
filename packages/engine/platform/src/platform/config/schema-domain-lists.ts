/**
 * The list-valued settings, as ordinary settings: each is one value holding an
 * array, with a validator and a hint, exactly as `judgment.fallbacks` is. Being
 * rows of the one settings table is what lets `goodvibes-daemon config
 * get|set|list`, ownership walks, write admission and the settings screens see
 * them without a hand-kept list per layer.
 *
 * Defaults are the domain defaults the settings tree already holds, so the two
 * tables cannot disagree. Validators check the shape. `contract.gates` is
 * checked by the same rule the contract runner reports at contract start, so a
 * gate that cannot run is refused when it is saved, with the rule as the hint.
 * The two sandbox lists are checked strictly: a malformed list there widens
 * what a command may reach, so it is refused whole.
 */
import { isAbsolute } from 'node:path';
import { CONTRACT_GATE_LIST_HINT, contractGateListProblems } from './contract-gate-list.js';
import type { ConfigSetting } from './schema-types.js';
import type { ListConfigKey } from './schema-types-lists.js';
import { clusterConfigDefaults } from './schema-domain-cluster.js';
import { conversationGateConfigDefaults } from './schema-domain-conversation-gate.js';
import { contractConfigDefaults } from './schema-domain-contract.js';
import { coreConfigDefaults } from './schema-domain-core.js';
import { runtimeConfigDefaults } from './schema-domain-runtime.js';
import { daemonMailboxConfigDefaults } from './schema-domain-daemon-mailbox.js';

export interface ListConfigSetting extends Omit<ConfigSetting, 'key' | 'type' | 'default'> {
  readonly key: ListConfigKey;
  readonly type: 'object';
}

const EGRESS_DOMAIN_RE =
  /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const EGRESS_BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'] as const;
const SECRET_INJECTION_FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade',
]);

function egressDomainPattern(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 253 || !EGRESS_DOMAIN_RE.test(s)) return false;
  const base = s.startsWith('*.') ? s.slice(2) : s;
  if (base === 'localhost' || EGRESS_BLOCKED_SUFFIXES.some((suffix) => base.endsWith(suffix))) return false;
  const labels = base.split('.');
  return /[a-z]/.test(labels[labels.length - 1] ?? '');
}

function secretInjectionEntry(raw: string): boolean {
  const parts = raw.split('|');
  if (parts.length !== 3 && parts.length !== 4) return false;
  if (!egressDomainPattern(parts[0] ?? '')) return false;
  const header = (parts[1] ?? '').trim();
  if (!/^[A-Za-z0-9-]+$/.test(header) || SECRET_INJECTION_FORBIDDEN_HEADERS.has(header.toLowerCase())) return false;
  if (parts.length === 4 && /[\r\n\0]/.test(parts[2] ?? '')) return false;
  const key = (parts.length === 4 ? parts[3] : parts[2])?.trim() ?? '';
  if (!key || /[\r\n\0\s]/.test(key)) return false;
  return key.startsWith('goodvibes://secrets/') ? key.length > 'goodvibes://secrets/'.length : true;
}

/**
 * A notification webhook list member: a `goodvibes://secrets/` reference to
 * the stored URL (the form the `notify.add` capability writes), or an http or https URL, the
 * only kind a webhook can post to. A literal URL is refused at the write
 * (write-admission.ts): the list is declared secret-bearing.
 */
function webhookUrl(entry: string): boolean {
  if (entry.trim().startsWith('goodvibes://secrets/')) return true;
  try {
    const url = new URL(entry);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/** A worktree setup list: the list itself, or `{ mode: 'auto' | 'none' }` (runtime/worktree/setup.ts). */
function worktreeSetupList(value: unknown): boolean {
  if (stringList(value)) return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const mode = (value as { readonly mode?: unknown }).mode;
  return keys.length === 1 && (mode === 'auto' || mode === 'none');
}

export const listConfigSettings: readonly ListConfigSetting[] = [
  {
    key: 'provider.fallbackModels', valueKind: 'request-target',
    label: 'Backup models, in order',
    appliesWhen: 'next-answer',
    type: 'object',
    description: 'Your fallback order: the models a turn moves to, in order, when the selected model fails on every sign-in of its provider (OpenAI tries the same model through the API key after the subscription first). Empty (default): the turn stops and says so; no other model is chosen for you. Applies from the next failure, in every program that runs a turn: the terminal app, `goodvibes run`, the Agent, the daemon\'s hosted sessions and its agents. The model that answers instead is named in a [Failover] line, and the next turn starts on the selected model again. A provider may be named by its id or display name.',
    validate: (value) => stringList(value) && value.every((entry) => /^[^:]+:\S/.test(entry.trim())),
    closedShape: true,
    validationHint: 'list of provider-qualified model ids, for example ["anthropic:claude-sonnet-5"]',
  },
  {
    key: 'cluster.peers', valueKind: 'endpoint',
    label: 'Machines to contact directly',
    type: 'object',
    description: 'Static list of cluster peers (host or host:port) contacted directly as well as over multicast. Set it on a network that drops multicast, so the nodes still find each other',
    validate: stringList,
    closedShape: true,
    validationHint: 'list of host or host:port strings, for example ["10.0.0.2", "10.0.0.3:4000"]',
  },
  {
    key: 'conversationGate.gatedSurfaces', valueKind: 'trusted-list',
    label: 'Chat apps whose messages are screened',
    type: 'object',
    description: 'Channel surfaces whose inbound messages pass the conversation gate before a session sees them',
    validate: stringList,
    closedShape: true,
    validationHint: 'list of surface names, for example ["slack", "telegram"]',
  },
  {
    key: 'contract.gates', valueKind: 'command',
    label: 'Quality checks before work counts as done',
    type: 'object',
    description: 'Quality gates a contract runs before it reports work done: each is { name, command, enabled } with optional required and verification. Any gate passes or fails on its command\'s exit code. A list with a gate that cannot run is refused when saved',
    validate: (value) => contractGateListProblems(value).length === 0,
    validationHint: CONTRACT_GATE_LIST_HINT,
  },
  {
    // Declared a credential (secret-bearing-config-keys.ts): an incoming webhook
    // URL carries its key, so the list holds references and the URLs are in the secret store.
    key: 'notifications.webhookUrls', valueKind: 'endpoint',
    label: 'Webhooks that receive notifications',
    type: 'object',
    description: 'Webhook URLs that receive the notifications this machine sends (turn ends, approvals waiting, budget alerts). Each URL carries its own key, so it is kept in the secret store and this list holds a goodvibes://secrets/ reference to each; add one with "add an address" on the Notifications tab of Mail, calendar and channels. One list, the daemon\'s, for every program on this machine. Screens show only each URL\'s host. Applies at the next start',
    validate: (value) => stringList(value) && value.every(webhookUrl),
    closedShape: true,
    validationHint: 'list of goodvibes://secrets/ references to stored webhook URLs; add a URL with "add an address" on the Notifications tab of Mail, calendar and channels',
  },
  {
    key: 'sandbox.egressAllowlist',
    label: 'Commands allowed on the network in the sandbox',
    type: 'object',
    description: 'Commands the exec sandbox lets reach the network, by base name; every other sandboxed command runs with the network off. The entry * lets every command reach the network. Applies from the next command',
    validate: (value) => stringList(value) && value.every((entry) => entry.trim().length > 0),
    closedShape: true,
    validationHint: 'list of non-empty command names, for example ["git", "npm"]',
  },
  {
    key: 'sandbox.egressDomains',
    label: 'Domains allowed through the sandbox egress proxy',
    type: 'object',
    description: 'Domain patterns (exact or *.domain) reachable from sandboxed commands through the host-side egress proxy while keeping direct network access off. Rejects wildcards (*), IP literals, localhost, and private/SSRF targets. Applies from the next command',
    validate: (value) => stringList(value) && value.every(egressDomainPattern),
    closedShape: true,
    validationHint: 'list of domain names or *.domain wildcards, for example ["api.github.com", "*.npmjs.org"]',
  },
  {
    key: 'sandbox.secretInjections',
    label: 'Host-injected secret headers for sandboxed egress',
    type: 'object',
    description: 'Rules of the form "domain|Header-Name|secretKey" or "domain|Header-Name|prefix|secretKey" resolved strictly on the host from the secret store and injected only into matching egress-proxy requests, so sandboxed processes never see raw credentials. Applies from the next command',
    validate: (value) => stringList(value) && value.every(secretInjectionEntry),
    closedShape: true,
    validationHint: 'list of "domain|Header|secretKey" or "domain|Header|prefix|secretKey" rules',
  },
  {
    key: 'sandbox.workspaceWritable',
    label: 'Extra folders commands may write in the sandbox',
    type: 'object',
    description: 'Extra absolute paths the exec sandbox lets commands write besides the workspace. Applies from the next command',
    validate: (value) => stringList(value) && value.every((entry) => isAbsolute(entry)),
    closedShape: true,
    validationHint: 'list of absolute paths',
  },
  {
    key: 'surfaces.email.imap.authservIds', valueKind: 'trusted-list',
    label: "Your mail server's names in sender checks",
    type: 'object',
    description: 'Authserv-ids the mailbox\'s own receiving server writes in Authentication-Results, for a provider whose id is not built in (Gmail, Fastmail, Zoho, Yahoo and AOL are). Only a top-most header naming one of these is read as a sender verdict; with none, senders on such a mailbox read as unverified. An entry starting with "." matches the hosts under that domain',
    validate: (value) => stringList(value) && value.every((entry) => /^\*?\.?[a-z0-9-]+(\.[a-z0-9-]+)+\.?$/i.test(entry.trim())),
    closedShape: true,
    validationHint: 'list of host names, for example ["mx.example.com"] or [".mail.example.net"]',
  },
  {
    key: 'worktree.setup.commands', valueKind: 'command',
    label: 'Commands run in a new worktree',
    type: 'object',
    description: 'Commands run in a new worktree before an isolated agent starts in it. auto (the default, an empty list) runs the install command each lockfile in the repository names (bun install, npm ci, pnpm, yarn, uv sync, cargo fetch, go mod download; pip install -r requirements.txt only inside an active virtual environment). none runs nothing. A list runs exactly those commands, in order; one that exits non-zero marks the worktree setup failed',
    validate: worktreeSetupList,
    closedShape: true,
    validationHint: 'a list of shell commands, [] for auto, or {"mode":"none"}',
  },
  {
    key: 'worktree.setup.carryOverGlobs',
    label: 'Files copied into a new worktree',
    type: 'object',
    description: 'Untracked files copied from the main checkout into a new worktree, as glob patterns. auto (the default, an empty list) copies .env and .env.* when the repository root has them. none copies nothing. A list copies exactly the files those patterns match. Copies stay in the worktree until it is removed',
    validate: worktreeSetupList,
    closedShape: true,
    validationHint: 'a list of glob patterns such as [".env", "config/*.local.json"], [] for auto, or {"mode":"none"}',
  },
];
