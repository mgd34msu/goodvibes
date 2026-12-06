/**
 * credential-scope-registry.ts, every credential this platform stores, and
 * whether the daemon needs it.
 *
 * The rule, in one sentence, and it is the owner's:
 *
 *   Anything configured on one surface is available to the daemon, even after
 *   that surface has closed. So any credential a daemon-side capability needs
 *   in order to function is written at DAEMON scope, no matter which surface
 *   captured it.
 *
 * What went wrong without this. `daemon-secret-keys.ts` already derives daemon
 * ownership from daemon-owned CONFIG paths, and that works, for credentials a
 * config path names. It cannot see the others. `SLACK_BOT_TOKEN`,
 * `CLOUDFLARE_API_TOKEN`, `GOODVIBES_CALENDAR_GOOGLE_TOKENS`, the relay identity
 * keypair, the per-subscription calendar feed keys: bare names an operator or a
 * subsystem invented, that nothing derives, so nothing filed them in the daemon
 * tier. Each went to whichever silo the capturing surface happened to use, and
 * the daemon, the process that actually sends the Slack message, opens the
 * tunnel, reads the calendar, could not read any of them. The symptom is always
 * the same and always looks like something else: a capability that reports
 * itself unconfigured while working credentials sit on the same disk.
 *
 * It appeared once with Google mail (taking up the Google credentials succeeded in the agent, and
 * the daemon answering Telegram said no email integration was available), once
 * with payment card fields (the settings modal wrote at user scope while the
 * command wrote at daemon scope), and once with the Telegram bot username. Three
 * incidents, one defect.
 *
 * ── How this file makes the wrong thing hard ────────────────────────────────
 *
 * 1. Every credential key is DECLARED here with a typed scope and a reason.
 *    `daemon-needed` or `surface-local`, there is no third answer and no
 *    default, so "which is it" is a question someone answered on purpose.
 *
 * 2. `isDaemonNeededSecretKey` consults this registry, and `SecretsManager.set`
 *    consults that. A `daemon-needed` key requested at any other scope is
 *    RELOCATED to the daemon tier and the relocation is logged. The write is
 *    never dropped: refusing it would put a wall in front of the credentials
 *    people most need to set, and the caller's scope argument is nearly always
 *    a default it never thought about rather than an intent.
 *
 * 3. `packages/engine/scripts/check-credential-scope.ts` walks every `secrets.set(...)` call
 *    site in the platform and fails the build on a credential key that is not
 *    declared here. Adding a credential without classifying it does not compile
 *    past the gate, which is the part that stops this recurring.
 *
 * ── What counts as surface-local ────────────────────────────────────────────
 *
 * A credential is surface-local ONLY when the daemon can never be the thing
 * that uses it. That is a narrow set: state that is meaningless off the machine
 * or the process that made it. It is NOT "the surface captured it", and it is
 * NOT "only that surface has UI for it", the daemon does the work whichever
 * surface set it up.
 */

import { daemonSecretKeyFor, listDaemonOwnedSecretKeys } from './daemon-secret-keys.js';
import { BUILTIN_PROVIDER_ENV_KEYS } from './provider-credential-catalog.js';

/** Whether the daemon is ever the process that uses this credential. */
export type CredentialScopeClass =
  /** The daemon executes with it. Daemon tier, whichever surface captured it. */
  | 'daemon-needed'
  /** Only the capturing process can ever use it. Stays in that surface's store. */
  | 'surface-local';

/** One declared credential. */
export interface CredentialScopeDeclaration {
  /** The secret-store key, or a prefix when the suffix is user-chosen (see `match`). */
  readonly key: string;
  /**
   * `exact`, the key is this literal string.
   * `prefix`, the key starts with this string; the rest is a name a person or
   *            a provider chose (a calendar subscription's name, a provider id).
   */
  readonly match: 'exact' | 'prefix';
  readonly scope: CredentialScopeClass;
  /** Which daemon-side capability needs it, or why the daemon can never want it. */
  readonly why: string;
}

/**
 * The declarations.
 *
 * Grouped by the capability that reads them, because that grouping is the
 * argument: if the daemon performs the capability, the credential is the
 * daemon's, and the group makes it obvious when one member has been left behind.
 */
export const CREDENTIAL_SCOPE_DECLARATIONS: readonly CredentialScopeDeclaration[] = [
  // ── Chat and notification channels ────────────────────────────────────────
  // The daemon is the process that holds the socket, receives the inbound
  // message and sends the reply. A client silo can only hold a stale copy.
  //
  // These are the BARE names the channel account actions store under
  // (channels/builtin/account-actions.ts). Their `surfaces.<channel>.<field>`
  // config twins are already daemon-owned by prefix; the bare names were not,
  // so the same logical token landed in the daemon tier or a project store
  // depending purely on which route an operator took to set it.
  // The BARE names channel account setup stores under
  // (channels/builtin/account-actions.ts). Their `surfaces.<channel>.<field>`
  // config twins are daemon-owned by prefix and so derive automatically; these
  // do not derive from anything, which is exactly how they were missed.
  //
  // TELEGRAM_BOT_TOKEN is the one that proved it. The derived spelling
  // GOODVIBES_SURFACES_TELEGRAM_BOT_TOKEN migrated fine, while the bare name,
  // the spelling the config reference actually points at, and the one on the
  // owner's disk, was declared nowhere, so the registry answered "not a
  // declared platform credential" and it never moved from any surface. The
  // migration would have reported success having moved a different key.
  //
  // The set is kept honest by packages/engine/scripts/check-credential-scope.ts, which reads
  // the names out of the channel account surface and fails the build on any
  // that is not declared here.
  { key: 'SLACK_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon runs the Slack surface: it holds the socket and posts the reply.' },
  { key: 'SLACK_SIGNING_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Slack requests with it.' },
  { key: 'SLACK_APP_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon opens the Slack socket-mode connection with it.' },
  { key: 'SLACK_WEBHOOK_URL', match: 'exact', scope: 'daemon-needed', why: 'The daemon posts to this Slack webhook; anyone holding the URL can post as the app.' },
  { key: 'DISCORD_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon runs the Discord gateway connection.' },
  { key: 'DISCORD_PUBLIC_KEY', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Discord interactions with it.' },
  { key: 'DISCORD_WEBHOOK_URL', match: 'exact', scope: 'daemon-needed', why: 'The daemon posts to this Discord webhook; the URL is the credential.' },
  { key: 'NTFY_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon publishes to ntfy, including when no client is running.' },
  { key: 'TELEGRAM_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon runs the Telegram bot: it long-polls for messages and sends every reply.' },
  { key: 'TELEGRAM_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Telegram webhook calls with it.' },
  { key: 'GOOGLE_CHAT_VERIFICATION_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Google Chat requests with it.' },
  { key: 'GOOGLE_CHAT_WEBHOOK_URL', match: 'exact', scope: 'daemon-needed', why: 'The daemon posts to this Google Chat webhook; the URL is the credential.' },
  { key: 'MATRIX_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon holds the Matrix session and sends as that account.' },
  { key: 'MATTERMOST_BOT_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon runs the Mattermost bot connection.' },
  { key: 'MSTEAMS_APP_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to Microsoft Teams with it.' },
  { key: 'MSTEAMS_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies calls from a Microsoft Teams relay with it.' },
  { key: 'WHATSAPP_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon sends WhatsApp messages with it.' },
  { key: 'WHATSAPP_VERIFY_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon answers Meta\'s webhook verification challenge with it.' },
  { key: 'SIGNAL_BRIDGE_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to the Signal bridge with it.' },
  { key: 'IMESSAGE_BRIDGE_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to the iMessage bridge with it.' },
  { key: 'BLUEBUBBLES_PASSWORD', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to the BlueBubbles server with it.' },
  { key: 'TELEPHONY_BRIDGE_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to the telephony bridge with it.' },
  { key: 'TWILIO_ACCOUNT_SID', match: 'exact', scope: 'daemon-needed', why: 'Identifies the Twilio account the daemon places and answers calls through.' },
  { key: 'TWILIO_AUTH_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to Twilio with it.' },
  { key: 'TWILIO_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Twilio webhook calls with it.' },
  { key: 'TELEPHONY_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound telephony webhook calls with it.' },
  { key: 'WHATSAPP_BRIDGE_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to the WhatsApp bridge with it.' },
  { key: 'WHATSAPP_SIGNING_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound WhatsApp callbacks with it.' },
  // Home Assistant accepts several spellings for the same credential, and each
  // is a name a real installation may have on disk. Declaring only the tidiest
  // would leave the others un-migratable, which is the defect in miniature.
  { key: 'HOMEASSISTANT_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon calls Home Assistant with it.' },
  { key: 'HOME_ASSISTANT_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon calls Home Assistant with it; alternate spelling of the same credential.' },
  { key: 'HA_ACCESS_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon calls Home Assistant with it; short spelling of the same credential.' },
  { key: 'HOMEASSISTANT_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Home Assistant webhook calls with it.' },
  { key: 'HOME_ASSISTANT_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Home Assistant webhook calls with it; alternate spelling.' },
  { key: 'HA_GOODVIBES_WEBHOOK_SECRET', match: 'exact', scope: 'daemon-needed', why: 'The daemon verifies inbound Home Assistant webhook calls with it; short spelling.' },

  // ── Reachability: tunnels, workers, relay ────────────────────────────────
  // All of it exists so the daemon is reachable while nothing else is running.
  // Stored at user scope by the provisioning flow and at project scope by the
  // onboarding wizard, so which one the daemon found depended on its working
  // directory.
  // Names taken from cloudflare/constants.ts rather than retyped: a
  // declaration that names a key nothing writes protects nothing.
  { key: 'CLOUDFLARE_API_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon provisions and re-provisions its own tunnel and worker with it. Written at user scope by the provisioning flow and at project scope by the onboarding wizard, so which copy the daemon found depended on its working directory.' },
  { key: 'GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon runs the tunnel that makes it reachable.' },
  { key: 'GOODVIBES_CLOUDFLARE_OPERATOR_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon authenticates to its own edge worker with it.' },
  { key: 'GOODVIBES_CLOUDFLARE_WORKER_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'Issued by the daemon for clients; the daemon is the authority that mints and checks it.' },
  { key: 'GOODVIBES_CLOUDFLARE_ACCESS_SERVICE_TOKEN', match: 'exact', scope: 'daemon-needed', why: 'The daemon presents it to Cloudflare Access on its own behalf.' },
  { key: 'relay.identity', match: 'exact', scope: 'daemon-needed', why: 'The relay identity IS the daemon\'s identity. Written with no scope, it defaulted to the project tier, so one machine grew a different identity per directory the daemon happened to start in.' },
  { key: 'controlPlane.lanHttps.authority', match: 'exact', scope: 'daemon-needed', why: 'The daemon signs its LAN https listener\'s certificate with this authority\'s key at each start and bind; every phone that installed the authority trusts that one key, so a second one in another tier would make those phones refuse the listener.' },
  { key: 'secureAddress.acmeAccount', match: 'exact', scope: 'daemon-needed', why: 'The daemon asks Let\'s Encrypt for the https address\'s certificate and renews it unattended, signing each request with this account key; one account per machine (the lead of a group), so it lives where the daemon reads it.' },
  { key: 'secureAddress.groupCertificate', match: 'exact', scope: 'daemon-needed', why: 'A machine that joined a group keeps here the certificate and key its lead sent it (sealed to this machine over the group\'s channel) and serves them at each listener start and bind; dropped at once when it leaves or is forgotten.' },
  { key: 'secureAddress.certificate', match: 'exact', scope: 'daemon-needed', why: 'The certificate and private key the daemon\'s https listener serves (issued by Let\'s Encrypt here, or received sealed from the lead of this machine\'s group); read at every listener start and bind, with no client running.' },
  { key: 'push.vapid.keypair', match: 'exact', scope: 'daemon-needed', why: 'The daemon signs web-push notifications with it, and every subscription already registered is bound to that one public key, a second keypair in another tier silently invalidates them all.' },

  // ── Calendar ─────────────────────────────────────────────────────────────
  // The daemon answers "what is on my calendar" and creates events on a
  // schedule, with no client running. The connector's own client secret and
  // refresh token were already daemon-owned by config derivation; the OAuth
  // TOKEN STORE that the `/calendar connect` flow writes was not, so the two
  // halves of the same connection lived in different tiers.
  //
  // Google has one connection now: the refresh token under
  // `google.oauth.refreshToken` and the account it belongs to under
  // `google.oauth.account`, both daemon-owned by config derivation
  // (config-ownership.ts), so neither needs a row here. The two Google rows
  // below are what `/calendar connect google` wrote up to 3.4.4; the daemon
  // reads them once at start to carry that connection into the one place, then
  // removes them (calendar/oauth-token-store.ts).
  { key: daemonSecretKeyFor('calendar.google.tokens'), match: 'exact', scope: 'daemon-needed', why: 'A Google connection made with /calendar connect up to 3.4.4; the daemon carries it into the one Google connection at start.' },
  { key: daemonSecretKeyFor('calendar.google.status'), match: 'exact', scope: 'daemon-needed', why: 'The reconnect marker of that earlier Google connection; removed when the connection is carried forward.' },
  { key: daemonSecretKeyFor('calendar.microsoft.tokens'), match: 'exact', scope: 'daemon-needed', why: 'The daemon reads and writes the Microsoft calendar with this refresh token.' },
  { key: daemonSecretKeyFor('calendar.microsoft.status'), match: 'exact', scope: 'daemon-needed', why: 'The connection health the daemon reports and refreshes from.' },
  {
    key: 'GOODVIBES_CALENDAR_SUB_',
    match: 'prefix',
    scope: 'daemon-needed',
    why: 'A subscribed feed URL grants read access to a calendar the daemon polls on a schedule; the suffix is an upper-snake slug of the name the person gave the subscription (calendar-subscription-registry.ts).',
  },

  // ── Provider subscriptions ───────────────────────────────────────────────
  {
    key: 'GOODVIBES_SUBSCRIPTION_TOKENS_',
    match: 'prefix',
    scope: 'daemon-needed',
    why: 'The access and refresh tokens of a provider sign-in; the daemon hosts the turns that send them and renews them. The suffix is the provider id in upper case, with a digest of the id appended when it is not plain lowercase letters and digits, so two ids never share a key (subscriptions.ts subscriptionTokensKey); the record that names them is in the shared subscriptions file.',
  },

  // ── MCP OAuth tokens ─────────────────────────────────────────────────────
  {
    key: 'GOODVIBES_MCP_OAUTH_',
    match: 'prefix',
    scope: 'daemon-needed',
    why: 'OAuth access and refresh tokens for remote HTTP MCP servers; the daemon connects to MCP servers and refreshes their tokens across surfaces (mcp/oauth-discovery.ts mcpOAuthSecretKey).',
  },

  // ── Notification webhooks ────────────────────────────────────────────────
  {
    key: 'GOODVIBES_NOTIFY_WEBHOOK_',
    match: 'prefix',
    scope: 'daemon-needed',
    why: 'A notification webhook URL carries its key or topic, so notifications.webhookUrls holds only references to these; the daemon sends its own notices (memory pressure) to the same list and every client reads this tier. The suffix is a random id per URL (integrations/notification-webhooks.ts).',
  },
  {
    key: 'GOODVIBES_CHANNEL_DRAFT_WEBHOOK_',
    match: 'prefix',
    scope: 'daemon-needed',
    why: 'A channel draft webhook URL is a bearer secret stored separately from the draft file; drafts are synced through the daemon and can be finished or sent from another surface. The suffix is the upper-snake draft id (products/agent/src/agent/channel-draft.ts).',
  },

  // ── Payments ─────────────────────────────────────────────────────────────
  {
    key: 'GOODVIBES_PAYMENTS_CARD_',
    match: 'prefix',
    scope: 'daemon-needed',
    why: 'The daemon types a stored card into the checkout it drives, with no client running; the suffix is the card id and the field (number, expiry, security code, cardholder name).',
  },

  // Model-provider credentials are DERIVED from the provider catalog below
  // rather than listed here, so a new provider brings its key names along.

  // ── Judgment ─────────────────────────────────────────────────────────────
  { key: 'TYPESAFE_API_KEY', match: 'exact', scope: 'daemon-needed', why: 'The decision model key: read from the environment when judgment.keySource is env (the default) and judgment.keyName names it (the default); with keySource secret the secret-store entry of that name is used instead, and with none no key is needed. The daemon asks the decision model for every engine judgment with it.' },

  // ── Cluster ──────────────────────────────────────────────────────────────
  { key: daemonSecretKeyFor('cluster.groupMaterial'), match: 'exact', scope: 'daemon-needed', why: 'Daemons authenticate to each other with it; it is meaningless to a client.' },
  { key: daemonSecretKeyFor('cluster.pendingAction'), match: 'exact', scope: 'daemon-needed', why: 'A group action the owner asked for while sharing was off (a join with its join key, a removal, a key rotation, a rename, a shared-setting decision) that finishes after the daemon restarts: read and cleared by the daemon at its next start.' },

  // ── Genuinely surface-local ──────────────────────────────────────────────
  // The whole list. Each is state only the process that created it can use,
  // and none is a credential for a capability the daemon performs.
  {
    key: 'relay.stepup.state',
    match: 'exact',
    scope: 'surface-local',
    why: 'In-flight WebAuthn step-up challenge state for ONE verification attempt in ONE process. It expires in seconds and means nothing to another process; sharing it would widen a challenge, not a capability.',
  },
];

/**
 * Model-provider credentials, derived from the provider catalog.
 *
 * The daemon runs the model. Without a provider credential it cannot answer at
 * all, which is why this one stayed hidden: the key usually resolves from the
 * environment, so the STORED copy only matters when it does not, and by then
 * the daemon is the one that needs it and the TUI is the one that has it.
 *
 * Derived rather than hand-listed for the same reason daemon-secret-keys.ts
 * derives: a provider added to the catalog is covered without anyone
 * remembering, and a name here that no provider declares cannot exist.
 *
 * A CUSTOM provider's key name is chosen by the operator and is not in this
 * catalog, so it is not covered. Those call sites pass `scope: 'daemon'`
 * explicitly; see the credential-scope check script, which requires it.
 */
function providerCredentialDeclarations(): readonly CredentialScopeDeclaration[] {
  const seen = new Set<string>();
  const declarations: CredentialScopeDeclaration[] = [];
  for (const [providerId, envVars] of Object.entries(BUILTIN_PROVIDER_ENV_KEYS)) {
    for (const envVar of envVars) {
      if (seen.has(envVar)) continue;
      seen.add(envVar);
      declarations.push({
        key: envVar,
        match: 'exact',
        scope: 'daemon-needed',
        why: `The daemon calls the ${providerId} provider with it; a copy in one client's store is unreadable to the process that runs the model.`,
      });
    }
  }
  return declarations;
}

/** Declarations plus the derived provider set. The registry's real contents. */
function allDeclarations(): readonly CredentialScopeDeclaration[] {
  return [...CREDENTIAL_SCOPE_DECLARATIONS, ...providerCredentialDeclarations()];
}

interface CompiledDeclaration {
  readonly declaration: CredentialScopeDeclaration;
  readonly ordinal: number;
}

interface CompiledRegistry {
  readonly exact: ReadonlyMap<string, CompiledDeclaration>;
  readonly prefixes: readonly CompiledDeclaration[];
}

let compiled: CompiledRegistry | null = null;

function compile(): CompiledRegistry {
  if (compiled) return compiled;
  const exact = new Map<string, CompiledDeclaration>();
  const prefixes: CompiledDeclaration[] = [];
  for (const [ordinal, declaration] of allDeclarations().entries()) {
    const entry = { declaration: { ...declaration }, ordinal };
    if (declaration.match === 'exact') {
      if (!exact.has(declaration.key)) exact.set(declaration.key, entry);
    } else prefixes.push(entry);
  }
  compiled = { exact, prefixes };
  return compiled;
}

/** The declaration covering `key`, or null when nothing declares it. */
export function findCredentialScopeDeclaration(key: string): CredentialScopeDeclaration | null {
  const registry = compile();
  const exact = registry.exact.get(key);
  for (const prefix of registry.prefixes) {
    if (exact && prefix.ordinal >= exact.ordinal) break;
    if (key.length > prefix.declaration.key.length && key.startsWith(prefix.declaration.key)) {
      return prefix.declaration;
    }
  }
  return exact?.declaration ?? null;
}

/**
 * True when the daemon is the reader-of-record for this credential.
 *
 * Two sources, deliberately: a credential a daemon-owned CONFIG path names
 * (derived, never hand-maintained, see daemon-secret-keys.ts), and a
 * credential declared above (bare names nothing derives). Either one is
 * sufficient; a key covered by neither keeps the scope its caller asks for.
 */
export function isDaemonNeededSecretKey(key: string): boolean {
  if (listDaemonOwnedSecretKeys().has(key)) return true;
  return findCredentialScopeDeclaration(key)?.scope === 'daemon-needed';
}

/**
 * The plain-language reason a credential is filed where it is. Used by the
 * relocation log line and by surfaces that tell an operator, before asking for
 * a credential, where it is about to go.
 */
export function describeCredentialScope(key: string): string {
  const configPath = listDaemonOwnedSecretKeys().get(key);
  if (configPath !== undefined) {
    return `${key} is daemon-owned because ${configPath} is: the daemon executes that setting, so the credential it names lives in the daemon's own store.`;
  }
  const declaration = findCredentialScopeDeclaration(key);
  if (declaration === null) {
    return `${key} is not a declared platform credential, so it keeps the scope its caller asked for.`;
  }
  return declaration.scope === 'daemon-needed'
    ? `${key} is daemon-needed: ${declaration.why}`
    : `${key} is surface-local: ${declaration.why}`;
}

/** Every declared daemon-needed key that matches exactly. Used by migration. */
export function listExactDaemonNeededKeys(): readonly string[] {
  return [
    ...listDaemonOwnedSecretKeys().keys(),
    ...allDeclarations()
      .filter((declaration) => declaration.scope === 'daemon-needed' && declaration.match === 'exact')
      .map((declaration) => declaration.key),
  ];
}

/** Every declared daemon-needed key PREFIX. Used by migration to sweep families. */
export function listDaemonNeededKeyPrefixes(): readonly string[] {
  return allDeclarations()
    .filter((declaration) => declaration.scope === 'daemon-needed' && declaration.match === 'prefix')
    .map((declaration) => declaration.key);
}
