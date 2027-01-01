import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

export type RpcExposure = 'ui' | 'agent' | 'internal' | 'webhook' | 'admin' | 'ui-planned';

const VALID_EXPOSURES: ReadonlySet<string> = new Set<RpcExposure>([
  'ui',
  'agent',
  'internal',
  'webhook',
  'admin',
  'ui-planned',
]);

function isRpcExposure(value: string): value is RpcExposure {
  return VALID_EXPOSURES.has(value);
}

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const SCAN_ROOTS: readonly string[] = ['packages', 'modules', 'apps'];
const CLIENT_ROOTS: readonly string[] = [
  'apps/web/src',
  'apps/cli/src',
  'packages/client-runtime/src',
];

/**
 * Frozen allowlist of operator RPCs scheduled to be wired into the WebUI / CLI
 * during Phase 1 & Phase 5.
 *
 * Ratchet rules:
 * - No NEW method may ever be classified as 'ui-planned'.
 * - Once wired into apps/web/src, apps/cli/src, or packages/client-runtime/src,
 *   promote its entry in RPC_EXPOSURE_REGISTRY from 'ui-planned' to 'ui' and
 *   remove it from this set.
 */
export const FROZEN_UI_PLANNED_METHODS: ReadonlySet<string> = new Set([]);

/**
 * Exhaustive exposure classification for every RPC registered via `registerRpc`.
 *
 * Categories:
 * - 'ui': surfaced in WebUI, CLI, or client-runtime (requires >= 1 client ref).
 * - 'ui-planned': frozen set of operator RPCs scheduled for Phase 1 / Phase 5 UI wiring.
 * - 'agent': backed by registerTool or programmatic automation APIs.
 * - 'internal': mesh/cluster/relay/pairing/stepup/hooks/outbox/protocol RPCs.
 * - 'webhook': inbound webhook ingestion or signature/challenge verification RPCs.
 * - 'admin': operator/admin RPCs not exposed to regular UI flows.
 */
export const RPC_EXPOSURE_REGISTRY: Readonly<Record<string, RpcExposure>> = {
  'acp.agents.install': 'ui',
  'acp.agents.list': 'ui',
  'acp.agents.public': 'ui',
  'acp.agents.remove': 'ui',
  'agents.changeModels': 'ui',
  'agents.models': 'ui',
  'approval.resolve': 'ui',
  'assistant.briefNow': 'ui',
  'assistant.change': 'ui',
  'assistant.chatOf': 'ui',
  'assistant.items': 'ui',
  'assistant.markRead': 'ui',
  'assistant.picture': 'ui',
  'assistant.saveItem': 'ui',
  'assistant.setItemState': 'ui',
  'assistant.setPicture': 'ui',
  'assistant.start': 'ui',
  'assistant.state': 'ui',
  'auth.oidc.configure': 'ui',
  'auth.oidc.revokeUser': 'ui',
  'auth.oidc.unrevokeUser': 'ui',
  'auth.oidc.status': 'ui',
  'auth.subscription.cancel': 'ui',
  'auth.subscription.complete': 'ui',
  'auth.subscription.logout': 'ui',
  'auth.subscription.start': 'ui',
  'auth.subscription.status': 'ui',
  'autonomy.get': 'ui',
  'autonomy.set': 'ui',
  'azdo.configure': 'ui',
  'azdo.prs.create': 'ui',
  'azdo.prs.list': 'ui',
  'azdo.webhooks.verify': 'webhook',
  'azdo.workItemTypes.list': 'ui',
  'azdo.workItems.create': 'ui',
  'azdo.workItems.list': 'ui',
  'bitbucket.checks.get': 'ui',
  'bitbucket.configure': 'ui',
  'bitbucket.issues.list': 'ui',
  'bitbucket.prs.create': 'ui',
  'bitbucket.prs.list': 'ui',
  'bitbucket.webhooks.verify': 'webhook',
  'bookmarks.delete': 'ui',
  'bookmarks.list': 'ui',
  'bookmarks.save': 'ui',
  'bookmarks.search': 'ui',
  'bookmarks.update': 'ui',
  'browser.actRef': 'agent',
  'browser.assessSafety': 'agent',
  'browser.click': 'agent',
  'browser.close': 'ui',
  'browser.cookies': 'agent',
  'browser.evaluate': 'agent',
  'browser.history.profiles': 'agent',
  'browser.history.read': 'agent',
  'browser.launch': 'agent',
  'browser.list': 'ui',
  'browser.open': 'ui',
  'browser.remediateFailure': 'agent',
  'browser.screenshot': 'agent',
  'browser.shutdown': 'agent',
  'browser.snapshot': 'agent',
  'browser.snapshotControls': 'agent',
  'browser.status': 'agent',
  'browser.type': 'agent',
  'browser.view.act': 'ui',
  'browser.view.addFile': 'ui',
  'browser.view.chats': 'ui',
  'browser.view.download': 'ui',
  'browser.view.dropDownload': 'ui',
  'browser.view.handBack': 'ui',
  'browser.view.leave': 'ui',
  'browser.view.next': 'ui',
  'browser.view.takeOver': 'ui',
  'cache.metrics': 'admin',
  'calendar.accounts.list': 'admin',
  'calendar.accounts.register': 'admin',
  'calendar.accounts.remove': 'admin',
  'calendar.accounts.setCalendar': 'admin',
  'calendar.caldav.discover': 'agent',
  'calendar.change': 'ui',
  'calendar.delete': 'ui',
  'calendar.exportIcs': 'ui',
  'calendar.importIcs': 'ui',
  'calendar.range': 'ui',
  'calendar.rsvp': 'ui',
  'calendar.subscriptions.add': 'admin',
  'calendar.subscriptions.list': 'admin',
  'calendar.subscriptions.remove': 'admin',
  'calendar.subscriptions.sync': 'agent',
  'calendar.syncCalDav': 'agent',
  'calendar.syncGoogle': 'agent',
  'calendar.syncMicrosoftGraph': 'agent',
  'calendar.upsert': 'ui',
  'calibration.reload': 'admin',
  'calls.follow': 'ui',
  'calls.stop': 'ui',
  'channels.createAccountCode': 'ui',
  'channels.delegated.list': 'admin',
  'channels.delegated.resolve': 'admin',
  'channels.discord.startGateway': 'internal',
  'channels.discord.stopGateway': 'internal',
  'channels.dlq.discard': 'admin',
  'channels.dlq.list': 'admin',
  'channels.dlq.replay': 'admin',
  'channels.extended.configure': 'ui',
  'channels.health.list': 'admin',
  'channels.homeassistant.turn': 'internal',
  'channels.listProfiles': 'ui',
  'channels.mattermost.verifyWebhook': 'webhook',
  'channels.ntfy.startSubscriber': 'internal',
  'channels.ntfy.stopSubscriber': 'internal',
  'channels.pollTelegram': 'internal',
  'channels.receiveInbound': 'webhook',
  'channels.removeProfile': 'ui',
  'channels.send': 'ui',
  'channels.slack.startSocket': 'internal',
  'channels.slack.stopSocket': 'internal',
  'channels.slack.verifyWebhook': 'webhook',
  'channels.teams.verifyWebhook': 'webhook',
  'channels.telegram.startPolling': 'internal',
  'channels.telegram.stopPolling': 'internal',
  'channels.upsertProfile': 'ui',
  'channels.whatsapp.ingestWebhook': 'webhook',
  'channels.whatsapp.verifyChallenge': 'webhook',
  'checkins.delete': 'ui',
  'checkins.list': 'ui',
  'checkins.record': 'ui',
  'ci.watch.add': 'ui',
  'ci.watch.autoMint': 'internal',
  'ci.watch.check': 'ui',
  'ci.watch.continuations': 'internal',
  'ci.watch.ingestWebhook': 'webhook',
  'ci.watch.list': 'ui',
  'ci.watch.remove': 'ui',
  'ci.watch.revokeContinuation': 'internal',
  'cloudflare.access.apps.create': 'ui',
  'cloudflare.access.apps.delete': 'ui',
  'cloudflare.access.apps.list': 'ui',
  'cloudflare.access.apps.update': 'ui',
  'cloudflare.access.jwt.verify': 'ui',
  'cloudflare.access.policies.create': 'ui',
  'cloudflare.access.policies.delete': 'ui',
  'cloudflare.access.policies.list': 'ui',
  'cloudflare.access.policies.update': 'ui',
  'cloudflare.connector.start': 'ui',
  'cloudflare.connector.status': 'agent',
  'cloudflare.connector.stop': 'ui',
  'cloudflare.credentials.verify': 'agent',
  'cloudflare.disable': 'ui',
  'cloudflare.dns.delete': 'ui',
  'cloudflare.dns.list': 'ui',
  'cloudflare.dns.upsert': 'ui',
  'cloudflare.provision': 'ui',
  'cloudflare.resources.list': 'ui',
  'cloudflare.status': 'ui',
  'cloudflare.token.create': 'ui',
  'cloudflare.token.requirements.get': 'ui',
  'cloudflare.tunnels.config.get': 'ui',
  'cloudflare.tunnels.config.update': 'ui',
  'cloudflare.tunnels.create': 'ui',
  'cloudflare.tunnels.delete': 'ui',
  'cloudflare.tunnels.list': 'ui',
  'cloudflare.worker.verify': 'ui',
  'cloudflare.workers.list': 'ui',
  'cluster.authority.mutate': 'internal',
  'cluster.authority.status': 'internal',
  'cluster.config.get': 'internal',
  'cluster.config.set': 'internal',
  'cluster.config.snapshot': 'internal',
  'cluster.dispatch': 'internal',
  'cluster.election.status': 'internal',
  'cluster.election.wake': 'internal',
  'cluster.group.admit': 'ui',
  'cluster.group.create': 'ui',
  'cluster.group.forget': 'ui',
  'cluster.group.join': 'ui',
  'cluster.group.leave': 'ui',
  'cluster.group.members': 'internal',
  'cluster.group.rename': 'internal',
  'cluster.group.renameMachine': 'ui',
  'cluster.group.request': 'ui',
  'cluster.group.rotateKeys': 'ui',
  'cluster.heartbeat': 'internal',
  'cluster.listNodes': 'ui',
  'cluster.mesh.connectPeer': 'ui',
  'cluster.mesh.disconnectPeer': 'ui',
  'cluster.mesh.listen': 'ui',
  'cluster.mesh.stop': 'ui',
  'cluster.registerNode': 'internal',
  'cluster.removeNode': 'ui',
  'cluster.routeJob': 'ui',
  'cluster.routes': 'ui',
  'cluster.setDraining': 'ui',
  'cluster.status': 'ui',
  'compaction.restore': 'ui',
  'compaction.snapshots': 'ui',
  'contracts.amend': 'ui',
  'contracts.attempts.add': 'agent',
  'contracts.attempts.judgeBestOfN': 'agent',
  'contracts.attempts.list': 'ui',
  'contracts.attempts.pickWinner': 'ui',
  'contracts.checks.list': 'agent',
  'contracts.create': 'ui',
  'contracts.delete': 'ui',
  'contracts.detail': 'ui',
  'contracts.judgeDeliverable': 'ui',
  'contracts.judgeGroup': 'agent',
  'contracts.list': 'ui',
  'contracts.proofs.list': 'agent',
  'contracts.run': 'ui',
  'contracts.tasks.add': 'ui',
  'contracts.tasks.delete': 'ui',
  'contracts.tasks.update': 'ui',
  'contracts.updateStatus': 'ui',
  'contracts.verifyAttempt': 'agent',
  'contracts.verifyCitations': 'agent',
  'contracts.verifyExecutionProof': 'agent',
  'conversations.delete': 'ui',
  'conversations.import': 'ui',
  'conversations.list': 'ui',
  'conversations.programs': 'ui',
  'daemon.addresses': 'ui',
  'daemon.boot.status': 'ui',
  'daemon.copy.decide': 'ui',
  'daemon.health': 'admin',
  'daemon.outbox.deadLetters': 'ui',
  'daemon.outbox.requeue': 'ui',
  'daemon.perf.metrics': 'ui',
  'daemon.status': 'ui',
  'daemon.transport.metrics': 'ui',
  'daemon.update.check': 'ui',
  'daemon.update.install': 'ui',
  'daemon.update.status': 'ui',
  'decision.calibration': 'ui',
  'decision.drift': 'ui',
  'decision.model.get': 'ui',
  'decision.model.save': 'ui',
  'decision.model.test': 'ui',
  'delegate.spawn': 'ui',
  'delegate.wait': 'ui',
  'device.commandResult': 'ui',
  'drivers.accounts.change': 'ui',
  'drivers.accounts.list': 'ui',
  'drivers.accounts.reset': 'ui',
  'drivers.auth.answer': 'ui',
  'drivers.auth.cancel': 'ui',
  'drivers.auth.flow': 'ui',
  'drivers.auth.logout': 'ui',
  'drivers.auth.start': 'ui',
  'drivers.auth.status': 'ui',
  'drivers.cancelInstall': 'ui',
  'drivers.install': 'ui',
  'drivers.mcp.choose': 'ui',
  'drivers.mcp.signIn': 'ui',
  'drivers.models': 'ui',
  'drivers.removeCopy': 'ui',
  'drivers.setDefault': 'ui',
  'drivers.setProvider': 'ui',
  'drivers.setup': 'ui',
  'drivers.status': 'ui',
  'drivers.update': 'ui',
  'drivers.usage': 'ui',
  'email.accounts.list': 'admin',
  'email.accounts.register': 'admin',
  'email.accounts.remove': 'admin',
  'email.accounts.sync': 'admin',
  'email.attachments.close': 'ui',
  'email.attachments.get': 'ui',
  'email.attachments.list': 'agent',
  'email.attachments.pdf': 'ui',
  'email.attachments.picture': 'ui',
  'email.diagnoseRefusal': 'agent',
  'email.drafts.delete': 'ui',
  'email.drafts.gone': 'ui',
  'email.drafts.keepTyped': 'ui',
  'email.drafts.save': 'ui',
  'email.drafts.sync': 'agent',
  'email.expectations.add': 'ui',
  'email.expectations.list': 'ui',
  'email.expectations.remove': 'ui',
  'email.files.add': 'ui',
  'email.ingest': 'webhook',
  'email.list': 'ui',
  'email.older': 'ui',
  'email.read': 'ui',
  'email.send': 'ui',
  'email.styleProfile': 'agent',
  'email.sync': 'ui',
  'email.thread.get': 'agent',
  'exposure.clear': 'ui',
  'exposure.list': 'ui',
  'fleet.archive': 'agent',
  'fleet.clean': 'ui',
  'fleet.inspect': 'agent',
  'fleet.interrupt': 'agent',
  'fleet.kill': 'agent',
  'fleet.list': 'ui',
  'fleet.pause': 'ui',
  'fleet.register': 'agent',
  'fleet.resume': 'ui',
  'fleet.status': 'agent',
  'fleet.steer': 'agent',
  'fleet.stop': 'ui',
  'fleet.watch': 'ui',
  'forgejo.checks.get': 'ui',
  'forgejo.issues.create': 'ui',
  'forgejo.issues.list': 'ui',
  'forgejo.prs.create': 'ui',
  'forgejo.prs.list': 'ui',
  'git.branches': 'ui',
  'git.checkpoint.create': 'ui',
  'git.checkpoint.restore': 'ui',
  'git.commit': 'ui',
  'git.commit.state': 'ui',
  'git.commit.stop': 'ui',
  'git.diff': 'ui',
  'git.remotes': 'ui',
  'git.revertFile': 'ui',
  'git.revertHunk': 'ui',
  'git.stage': 'ui',
  'git.stageHunk': 'ui',
  'git.status': 'ui',
  'git.unstage': 'ui',
  'git.unstageHunk': 'ui',
  'git.worktree.create': 'ui',
  'git.worktree.inspect': 'ui',
  'git.worktree.list': 'ui',
  'git.worktree.remove': 'ui',
  'github.checks': 'ui',
  'github.commit': 'agent',
  'github.issues.create': 'ui',
  'github.issues.list': 'ui',
  'github.pr.comment': 'agent',
  'github.pr.create': 'ui',
  'github.pr.list': 'ui',
  'github.pr.review': 'ui',
  'github.push': 'agent',
  'gitlab.issues.create': 'ui',
  'gitlab.issues.list': 'ui',
  'gitlab.mrs.create': 'ui',
  'gitlab.mrs.list': 'ui',
  'gitlab.pipelines.list': 'ui',
  'ha.callService': 'ui',
  'ha.configure': 'ui',
  'ha.fireEvent': 'agent',
  'ha.getState': 'agent',
  'ha.listServices': 'agent',
  'ha.rooms': 'ui',
  'ha.states': 'ui',
  'hooks.dispatch': 'internal',
  'hooks.list': 'ui',
  'hooks.register': 'ui',
  'hooks.remove': 'ui',
  'hooks.running': 'ui',
  'hooks.stop': 'ui',
  'hooks.traces': 'ui',
  'hooks.update': 'ui',
  'jira.issueFields.list': 'ui',
  'jira.issueTypes.list': 'ui',
  'jira.issues.create': 'ui',
  'jira.issues.search': 'ui',
  'jira.issues.transition': 'agent',
  'kanban.cards.claim': 'ui',
  'kanban.cards.create': 'ui',
  'kanban.cards.delete': 'ui',
  'kanban.cards.edit': 'ui',
  'kanban.cards.list': 'ui',
  'kanban.cards.move': 'ui',
  'kanban.cards.release': 'ui',
  'kanban.triage.ingest': 'ui',
  'knowledge.aliases.add': 'agent',
  'knowledge.aliases.list': 'agent',
  'knowledge.aliases.resolve': 'agent',
  'knowledge.browserHistory.discover': 'ui',
  'knowledge.browserHistory.ingest': 'ui',
  'knowledge.consolidate': 'ui',
  'knowledge.deleteNode': 'ui',
  'knowledge.getNode': 'agent',
  'knowledge.graph': 'ui',
  'knowledge.link': 'ui',
  'knowledge.list': 'ui',
  'knowledge.packet': 'ui',
  'knowledge.rank': 'agent',
  'knowledge.search': 'ui',
  'knowledge.turnInjections': 'ui',
  'knowledge.upsertNode': 'ui',
  'knowledge.vectorStats': 'agent',
  'linear.issues.create': 'ui',
  'linear.issues.list': 'ui',
  'linear.issues.update': 'agent',
  'linear.teams.list': 'ui',
  'machines.wake': 'ui',
  'machines.ways': 'ui',
  'mcp.apps.callTool': 'ui',
  'mcp.apps.ofCall': 'ui',
  'mcp.apps.readResource': 'ui',
  'mcp.apps.updateModelContext': 'ui',
  'mcp.oauthComplete': 'internal',
  'mcp.oauthStart': 'ui',
  'mcp.repin': 'ui',
  'mcp.servers.add': 'ui',
  'mcp.servers.importProjectConfig': 'ui',
  'mcp.servers.list': 'ui',
  'mcp.servers.reconnect': 'ui',
  'mcp.servers.remove': 'ui',
  'mcp.servers.signIn': 'ui',
  'mcp.servers.signOut': 'ui',
  'memory.consolidate': 'ui',
  'memory.consolidation.decide': 'ui',
  'memory.consolidation.receipts': 'ui',
  'memory.curate': 'agent',
  'memory.delete': 'ui',
  'memory.get': 'ui',
  'memory.keep': 'ui',
  'memory.list': 'ui',
  'memory.reindex': 'agent',
  'memory.reviewQueue': 'agent',
  'memory.save': 'ui',
  'memory.search': 'ui',
  'memory.turnInjections': 'internal',
  'memory.usageStats': 'agent',
  'memory.vectorStats': 'agent',
  'models.canAnswer': 'ui',
  'models.catalog': 'ui',
  'models.pin': 'ui',
  'models.pinned': 'ui',
  'models.refresh': 'ui',
  'modules.list': 'ui',
  'modules.setEnabled': 'ui',
  'observe.exportOtlp': 'ui',
  'observe.judgment.accuracy': 'ui',
  'observe.judgment.drift': 'ui',
  'observe.judgment.volume': 'ui',
  'observe.judgment.volume.configure': 'ui',
  'observe.otlp.configure': 'ui',
  'observe.otlp.flush': 'ui',
  'observe.otlp.status': 'ui',
  'observe.recordUsage': 'ui',
  'observe.spans.list': 'ui',
  'observe.summary': 'agent',
  'occasions.ack': 'ui',
  'occasions.classify': 'agent',
  'occasions.delete': 'ui',
  'occasions.edit': 'ui',
  'occasions.gifts.add': 'ui',
  'occasions.gifts.delete': 'ui',
  'occasions.gifts.edit': 'ui',
  'occasions.gifts.list': 'ui',
  'occasions.list': 'ui',
  'occasions.plans.delete': 'ui',
  'occasions.plans.edit': 'ui',
  'occasions.plans.list': 'ui',
  'occasions.plans.save': 'ui',
  'occasions.save': 'ui',
  'occasions.shown': 'ui',
  'occasions.sweepDue': 'ui',
  'occasions.upcoming': 'agent',
  'onepassword.listItems': 'ui',
  'onepassword.verifyRef': 'ui',
  'outbox.listUnknown': 'internal',
  'outbox.resolveUnknown': 'internal',
  'owner.anonymize': 'agent',
  'owner.contextBlock': 'agent',
  'owner.get': 'ui',
  'owner.notes.add': 'ui',
  'owner.notes.classify': 'agent',
  'owner.notes.list': 'ui',
  'owner.picture': 'ui',
  'owner.setPicture': 'ui',
  'owner.undo': 'ui',
  'owner.update': 'ui',
  'pairing.authority.snapshot': 'internal',
  'pairing.authority.sync': 'internal',
  'pairing.companion.list': 'internal',
  'pairing.companion.mint': 'internal',
  'pairing.companion.revoke': 'internal',
  'pairing.companion.rotate': 'internal',
  'pairing.continuation.mint': 'internal',
  'pairing.continuation.redeem': 'internal',
  'pairing.guidedHttps': 'internal',
  'pairing.handoff.complete': 'internal',
  'pairing.handoff.create': 'internal',
  'pairing.posture.get': 'internal',
  'pairing.stableHost': 'internal',
  'payments.addresses.add': 'ui',
  'payments.addresses.delete': 'ui',
  'payments.addresses.list': 'ui',
  'payments.addresses.update': 'ui',
  'payments.budgetStatus': 'ui',
  'payments.card.delete': 'admin',
  'payments.card.set': 'admin',
  'payments.card.setSecurityCode': 'admin',
  'payments.card.status': 'admin',
  'payments.checkSpendCap': 'ui',
  'payments.checkout.extract': 'agent',
  'payments.checkout.fillCard': 'agent',
  'payments.checkout.reprice': 'agent',
  'payments.checkout.submit': 'agent',
  'payments.deleteProfile': 'ui',
  'payments.listProfiles': 'ui',
  'payments.recordPurchase': 'agent',
  'payments.registerProfile': 'ui',
  'payments.removePurchase': 'ui',
  'payments.confirmPurchase': 'ui',
  'payments.standing.add': 'ui',
  'payments.standing.delete': 'ui',
  'payments.standing.list': 'ui',
  'payments.standing.update': 'ui',
  'payments.windows.approve': 'admin',
  'payments.windows.cancel': 'ui',
  'payments.windows.deny': 'admin',
  'payments.windows.journal': 'agent',
  'payments.windows.list': 'agent',
  'payments.windows.open': 'agent',
  'payments.windows.recover': 'admin',
  'payments.windows.reply': 'agent',
  'peers.createLink': 'ui',
  'peers.listLinks': 'ui',
  'peers.revokeLink': 'ui',
  'peers.rpc': 'internal',
  'peers.setOutboundToken': 'internal',
  'peers.verifyToken': 'internal',
  'permissions.neverRun.add': 'ui',
  'permissions.neverRun.list': 'ui',
  'permissions.neverRun.remove': 'ui',
  'permissions.rules.add': 'ui',
  'permissions.rules.list': 'ui',
  'permissions.rules.revoke': 'ui',
  'permissions.setMode': 'ui',
  'phone.commandResult': 'ui',
  'phone.commands.list': 'internal',
  'phone.decline': 'ui',
  'phone.dispatch': 'internal',
  'phone.lend': 'ui',
  'phone.lent': 'ui',
  'phone.pendingCommands': 'ui',
  'phone.result': 'internal',
  'phone.takeBack': 'ui',
  'plugins.bundles.install': 'ui',
  'plugins.bundles.list': 'ui',
  'plugins.bundles.uninstall': 'ui',
  'plugins.catalog.browse': 'ui',
  'plugins.invokeCommand': 'ui',
  'plugins.invokeGatewayMethod': 'internal',
  'plugins.invokePanelAction': 'ui',
  'plugins.list': 'ui',
  'plugins.listPanels': 'ui',
  'plugins.logs': 'ui',
  'plugins.panelRows': 'ui',
  'plugins.reload': 'ui',
  'plugins.renderPanel': 'ui',
  'plugins.respondPrompt': 'ui',
  'plugins.sendChannelMessage': 'internal',
  'plugins.status': 'ui',
  'plugins.trust.list': 'ui',
  'plugins.trust.revoke': 'ui',
  'plugins.trust.set': 'ui',
  'plugins.unload': 'ui',
  'plugins.verify': 'ui',
  'power.keepAwake.acquire': 'ui',
  'power.keepAwake.list': 'agent',
  'power.keepAwake.release': 'ui',
  'power.keepAwake.set': 'ui',
  'power.policy.get': 'agent',
  'power.policy.set': 'ui',
  'power.sleepHistory': 'ui',
  'power.status': 'ui',
  'power.workSignal.set': 'ui',
  'preview.here': 'ui',
  'preview.list': 'ui',
  'preview.open': 'ui',
  'preview.place': 'ui',
  'preview.register': 'agent',
  'preview.remove': 'agent',
  'preview.scan': 'ui',
  'project.findSame': 'internal',
  'project.upsert': 'ui',
  'projects.everywhere': 'ui',
  'providers.connections.check': 'ui',
  'providers.connections.list': 'ui',
  'providers.connections.remove': 'ui',
  'providers.connections.save': 'ui',
  'providers.connections.test': 'ui',
  'providers.contextWindows': 'ui',
  'providers.contextWindows.setOverride': 'ui',
  'providers.discoverModels': 'ui',
  'providers.health': 'ui',
  'providers.list': 'ui',
  'pty.buffer': 'ui',
  'pty.create': 'ui',
  'pty.kill': 'ui',
  'pty.list': 'ui',
  'pty.resize': 'ui',
  'pty.write': 'ui',
  'queue.delete': 'ui',
  'queue.edit': 'ui',
  'relay.codes.list': 'ui',
  'relay.codes.revoke': 'ui',
  'relay.identity.get': 'internal',
  'relay.identity.rotate': 'internal',
  'relay.pairing.mint': 'ui',
  'relay.reachability.probe': 'internal',
  'relay.reachability.status': 'ui',
  'remote.createPairingCode': 'ui',
  'remote.dispatchPush': 'ui',
  'remote.listDevices': 'ui',
  'remote.pairingQr': 'ui',
  'remote.push.configureApns': 'admin',
  'remote.push.configureFcm': 'admin',
  'remote.redeemPairingCode': 'internal',
  'remote.registerPush': 'ui',
  'remote.renameDevice': 'internal',
  'remote.revokeDevice': 'ui',
  'remote.unregisterPush': 'ui',
  'remote.vapidKey': 'ui',
  'remote.verifyDeviceToken': 'internal',
  'rooms.addAgent': 'ui',
  'rooms.create': 'ui',
  'rooms.get': 'ui',
  'rooms.join': 'ui',
  'rooms.leave': 'ui',
  'rooms.list': 'ui',
  'rooms.postMessage': 'ui',
  'rooms.removeAgent': 'ui',
  'schedules.create': 'ui',
  'schedules.delete': 'ui',
  'schedules.due': 'internal',
  'schedules.list': 'ui',
  'schedules.markRun': 'internal',
  'schedules.runs': 'agent',
  'schedules.toggle': 'ui',
  'secrets.delete': 'ui',
  'secrets.has': 'admin',
  'secrets.list': 'ui',
  'secrets.set': 'ui',
  'secrets.setAll': 'ui',
  'secretPrompt.cancel': 'ui',
  'secretPrompt.submit': 'ui',
  'session.addFile': 'ui',
  'session.agentRuns': 'ui',
  'session.attachedPdf': 'ui',
  'session.attachedPicture': 'ui',
  'session.branch.summarize': 'ui',
  'session.branch.switch': 'ui',
  'session.checkpoints': 'ui',
  'session.commands': 'ui',
  'session.compact': 'ui',
  'session.contextEdit': 'ui',
  'session.contextUse': 'ui',
  'session.create': 'ui',
  'session.delete': 'ui',
  'session.detail': 'ui',
  'session.export': 'ui',
  'session.file': 'ui',
  'session.fork': 'ui',
  'session.gone': 'ui',
  'session.handoff': 'ui',
  'session.handoff.chunk': 'internal',
  'session.handoff.commit': 'ui',
  'session.handoff.files': 'ui',
  'session.handoff.init': 'internal',
  'session.handoff.piece': 'ui',
  'session.handoff.prepare': 'internal',
  'session.handoff.save': 'ui',
  'session.note': 'ui',
  'session.receiveHandoff': 'internal',
  'session.reply': 'ui',
  'session.restoreCheckpoint': 'ui',
  'session.rewind': 'ui',
  'session.search': 'ui',
  'session.setOverrides': 'ui',
  'session.signal': 'ui',
  'session.tightenCeiling': 'ui',
  'session.toolOutputs': 'ui',
  'session.tree': 'ui',
  'session.update': 'ui',
  'session.workspace.attach': 'ui',
  'session.workspace.detach': 'ui',
  'settings.allowedOrigins.add': 'ui',
  'settings.allowedOrigins.list': 'ui',
  'settings.allowedOrigins.remove': 'ui',
  'settings.delete': 'ui',
  'settings.get': 'ui',
  'settings.set': 'ui',
  'share.create': 'ui',
  'share.list': 'ui',
  'share.revoke': 'ui',
  'shell.snapshot': 'ui',
  'skills.availableIndex': 'agent',
  'skills.bundles.list': 'agent',
  'skills.bundles.record': 'agent',
  'skills.delete': 'ui',
  'skills.discover': 'ui',
  'skills.discoverRoots': 'agent',
  'skills.governance': 'ui',
  'skills.ledger': 'ui',
  'skills.list': 'ui',
  'skills.matchTriggers': 'agent',
  'skills.promoteProposal': 'ui',
  'skills.proposals.list': 'ui',
  'skills.read': 'ui',
  'skills.readiness': 'agent',
  'skills.rejectProposal': 'ui',
  'skills.rollback': 'ui',
  'skills.upsert': 'agent',
  'ssh.exec': 'ui',
  'ssh.forget': 'ui',
  'ssh.hosts.check': 'ui',
  'ssh.hosts.delete': 'ui',
  'ssh.hosts.forgetKey': 'ui',
  'ssh.hosts.list': 'ui',
  'ssh.hosts.trust': 'ui',
  'ssh.hosts.upsert': 'ui',
  'ssh.output': 'ui',
  'ssh.runs': 'ui',
  'ssh.stop': 'ui',
  'stepup.challenge.mint': 'ui',
  'stepup.credentials.list': 'ui',
  'stepup.credentials.register': 'internal',
  'stepup.credentials.remove': 'internal',
  'stepup.registration.begin': 'internal',
  'stepup.registration.complete': 'internal',
  'stepup.registration.offer': 'internal',
  'stepup.requirement.admit': 'internal',
  'support.bundle': 'ui',
  'tailscale.peers': 'ui',
  'tailscale.serveDisable': 'ui',
  'tailscale.serveEnable': 'ui',
  'tailscale.serveList': 'ui',
  'tailscale.status': 'ui',
  'templates.delete': 'ui',
  'templates.list': 'ui',
  'templates.render': 'ui',
  'templates.save': 'ui',
  'tools.list': 'ui',
  'triggers.create': 'ui',
  'triggers.delete': 'ui',
  'triggers.evaluate': 'agent',
  'triggers.firings': 'ui',
  'triggers.grants.list': 'agent',
  'triggers.grants.register': 'agent',
  'triggers.grants.revoke': 'agent',
  'triggers.list': 'ui',
  'triggers.setGrant': 'ui',
  'triggers.stop': 'ui',
  'triggers.stream.create': 'agent',
  'triggers.stream.flush': 'agent',
  'triggers.stream.push': 'agent',
  'triggers.stream.remove': 'agent',
  'triggers.takeOutWaiting': 'ui',
  'turn.ahead': 'internal',
  'turn.cancel': 'ui',
  'turn.outcome': 'ui',
  'turn.resend': 'ui',
  'turn.send': 'ui',
  'turn.steer': 'ui',
  'usage.activity': 'ui',
  'usage.conversation': 'ui',
  'usage.countModel': 'ui',
  'usage.history': 'ui',
  'usage.prices': 'ui',
  'usage.setPrice': 'ui',
  'v3.import': 'ui',
  'voice.call.end': 'ui',
  'voice.call.next': 'ui',
  'voice.call.say': 'ui',
  'voice.call.sound': 'ui',
  'voice.call.start': 'ui',
  'voice.capture.backends': 'ui',
  'voice.capture.cancel': 'ui',
  'voice.capture.diagnoseFailure': 'ui',
  'voice.capture.noiseSuppressionSupport': 'ui',
  'voice.capture.start': 'ui',
  'voice.capture.status': 'ui',
  'voice.capture.stop': 'ui',
  'voice.providers': 'ui',
  'voice.recordings.add': 'ui',
  'voice.recordings.discard': 'ui',
  'voice.recordings.list': 'ui',
  'voice.recordings.stop': 'ui',
  'voice.server.remove': 'ui',
  'voice.server.save': 'ui',
  'voice.servers': 'ui',
  'voice.spoken.finish': 'ui',
  'voice.spoken.interrupt': 'ui',
  'voice.spoken.push': 'ui',
  'voice.spoken.start': 'ui',
  'voice.spoken.status': 'ui',
  'voice.spoken.stripMarkdown': 'internal',
  'voice.synthesize': 'ui',
  'voice.transcribe': 'ui',
  'voice.voices': 'ui',
  'watchers.list': 'ui',
  'watchers.notWatched': 'ui',
  'watchers.pause': 'ui',
  'watchers.poll': 'ui',
  'watchers.register': 'ui',
  'watchers.remove': 'ui',
  'watchers.resume': 'ui',
  'workflows.approveStep': 'agent',
  'workflows.cancel': 'agent',
  'workflows.define': 'ui',
  'workflows.delete': 'ui',
  'workflows.list': 'ui',
  'workflows.run': 'agent',
  'workflows.runDetail': 'ui',
  'workflows.runs': 'ui',
  'workflows.start': 'ui',
  'workflows.usedBy': 'ui',
  'workspace.files': 'ui',
  'workspace.trust.list': 'admin',
  'workspace.trust.set': 'ui',
  'workspace.trust.status': 'ui',
};

interface RegisteredRpc {
  readonly method: string;
  readonly file: string;
  readonly line: number;
  readonly inlineExposure?: string | undefined;
}

function collectTsFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && (entry.endsWith('.ts') || entry.endsWith('.tsx')) && !entry.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

function isTestFile(filePath: string): boolean {
  return filePath.endsWith('.test.ts') || filePath.endsWith('.test.tsx');
}

function parseSourceFile(filePath: string, sourceText: string): ts.SourceFile {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);
}

function readStringLiteralValue(node: ts.Expression): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function extractRegisteredRpcs(prodFiles: readonly string[], repoRoot: string): RegisteredRpc[] {
  const registered: RegisteredRpc[] = [];
  for (const file of prodFiles) {
    const sourceText = readFileSync(file, 'utf8');
    if (!sourceText.includes('registerRpc')) continue;
    const sf = parseSourceFile(file, sourceText);
    const rel = relative(repoRoot, file).replace(/\\/g, '/');

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const isRegisterRpcCall =
          (ts.isIdentifier(node.expression) && node.expression.text === 'registerRpc')
          || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'registerRpc');
        if (isRegisterRpcCall) {
          const arg0 = node.arguments[0];
          if (arg0 && ts.isObjectLiteralExpression(arg0)) {
            let methodValue: string | undefined;
            let inlineExposure: string | undefined;
            for (const prop of arg0.properties) {
              if (!ts.isPropertyAssignment(prop)) continue;
              const propName = ts.isIdentifier(prop.name)
                ? prop.name.text
                : ts.isStringLiteral(prop.name)
                  ? prop.name.text
                  : undefined;
              if (propName === 'method') {
                methodValue = readStringLiteralValue(prop.initializer);
              } else if (propName === 'exposure') {
                inlineExposure = readStringLiteralValue(prop.initializer);
              }
            }
            if (methodValue !== undefined) {
              const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              registered.push({
                method: methodValue,
                file: rel,
                line: pos.line + 1,
                inlineExposure,
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return registered;
}

/** The methods that a list such as `export const SOME_CALLS = { state: 'some.state' }` gives a name, as `SOME_CALLS.state`. */
function collectNamedMethods(files: readonly string[]): Map<string, string> {
  const named = new Map<string, string>();
  for (const file of files) {
    const sourceText = readFileSync(file, 'utf8');
    if (!/\bconst \w+_CALLS\b/.test(sourceText)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text.endsWith('_CALLS') && node.initializer) {
        const list = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
        for (const prop of ts.isObjectLiteralExpression(list) ? list.properties : []) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
          const method = readStringLiteralValue(prop.initializer);
          if (method !== undefined) named.set(`${node.name.text}.${prop.name.text}`, method);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parseSourceFile(file, sourceText));
  }
  return named;
}

function collectMethodRefs(files: readonly string[], targetMethods: ReadonlySet<string>, named: ReadonlyMap<string, string>): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();
  for (const file of files) {
    const sourceText = readFileSync(file, 'utf8');
    const sf = parseSourceFile(file, sourceText);
    const visit = (node: ts.Node): void => {
      const method = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
        ? node.text
        : ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
          ? named.get(`${node.expression.text}.${node.name.text}`)
          : undefined;
      if (method !== undefined && targetMethods.has(method)) {
        let filesForMethod = refs.get(method);
        if (!filesForMethod) {
          filesForMethod = new Set<string>();
          refs.set(method, filesForMethod);
        }
        filesForMethod.add(file);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return refs;
}

const strictTests = process.argv.includes('--strict-tests');
const repoRoot = resolve('.');

const allFiles = SCAN_ROOTS.flatMap((root) => collectTsFiles(resolve(repoRoot, root))).sort();
const prodFiles = allFiles.filter((file) => !isTestFile(file));
const testFiles = allFiles.filter((file) => isTestFile(file));

const resolvedClientRoots = CLIENT_ROOTS.map((dir) => resolve(repoRoot, dir) + sep);
const clientFiles = prodFiles.filter((file) => resolvedClientRoots.some((prefix) => file.startsWith(prefix)));

const registeredRpcs = extractRegisteredRpcs(prodFiles, repoRoot);

let violations = 0;

// 1. Zero duplicate registered RPC method names.
const registeredByMethod = new Map<string, RegisteredRpc>();
for (const rpc of registeredRpcs) {
  const existing = registeredByMethod.get(rpc.method);
  if (existing) {
    console.error(
      `RPC DUPLICATE "${rpc.method}": registered at both ${existing.file}:${existing.line} and ${rpc.file}:${rpc.line}`,
    );
    violations += 1;
  } else {
    registeredByMethod.set(rpc.method, rpc);
  }
}

const registeredMethodNames = new Set(registeredByMethod.keys());
const namedMethods = collectNamedMethods(prodFiles);
const clientRefs = collectMethodRefs(clientFiles, registeredMethodNames, namedMethods);
const testRefs = collectMethodRefs(testFiles, registeredMethodNames, namedMethods);

// 2. Validate exposure classification, ui-planned freeze, and UI caller requirement.
const categoryCounts: Record<RpcExposure, number> = {
  ui: 0,
  'ui-planned': 0,
  agent: 0,
  internal: 0,
  webhook: 0,
  admin: 0,
};

interface UncoveredRpc {
  readonly method: string;
  readonly exposure: RpcExposure;
  readonly file: string;
  readonly line: number;
}

const uncoveredRpcs: UncoveredRpc[] = [];
const sortedMethods = [...registeredByMethod.keys()].sort();

for (const method of sortedMethods) {
  const rpc = registeredByMethod.get(method);
  if (!rpc) continue;

  const registryExposure = RPC_EXPOSURE_REGISTRY[method];
  let resolvedExposure: RpcExposure | undefined = registryExposure;

  if (rpc.inlineExposure !== undefined) {
    if (!isRpcExposure(rpc.inlineExposure)) {
      console.error(
        `RPC INVALID INLINE EXPOSURE "${method}" (${rpc.file}:${rpc.line}): "${rpc.inlineExposure}" is not a valid RpcExposure`,
      );
      violations += 1;
      continue;
    }
    if (registryExposure !== undefined && registryExposure !== rpc.inlineExposure) {
      console.error(
        `RPC EXPOSURE MISMATCH "${method}" (${rpc.file}:${rpc.line}): inline exposure "${rpc.inlineExposure}" conflicts with RPC_EXPOSURE_REGISTRY "${registryExposure}"`,
      );
      violations += 1;
      continue;
    }
    resolvedExposure = rpc.inlineExposure;
  }

  if (resolvedExposure === undefined) {
    console.error(
      `RPC UNCLASSIFIED "${method}" (${rpc.file}:${rpc.line}): add to RPC_EXPOSURE_REGISTRY or declare exposure: inline`,
    );
    violations += 1;
    continue;
  }

  categoryCounts[resolvedExposure] += 1;

  const clientRefCount = clientRefs.get(method)?.size ?? 0;
  const testRefCount = testRefs.get(method)?.size ?? 0;

  if (resolvedExposure === 'ui' && clientRefCount === 0) {
    console.error(
      `RPC UI-UNREFERENCED "${method}" (${rpc.file}:${rpc.line}): classified as 'ui' but has 0 references in apps/web/src, apps/cli/src, or packages/client-runtime/src`,
    );
    violations += 1;
  }

  if (resolvedExposure === 'ui-planned') {
    if (!FROZEN_UI_PLANNED_METHODS.has(method)) {
      console.error(
        `RPC UI-PLANNED FREEZE VIOLATION "${method}" (${rpc.file}:${rpc.line}): adding new 'ui-planned' RPCs is forbidden; wire it into the UI or classify accurately`,
      );
      violations += 1;
    }
    if (clientRefCount > 0) {
      console.error(
        `RPC UI-PLANNED RATCHET "${method}" (${rpc.file}:${rpc.line}): now referenced by ${clientRefCount} client file(s); promote from 'ui-planned' to 'ui' and remove from FROZEN_UI_PLANNED_METHODS`,
      );
      violations += 1;
    }
  }

  if (clientRefCount === 0 && testRefCount === 0) {
    uncoveredRpcs.push({
      method,
      exposure: resolvedExposure,
      file: rpc.file,
      line: rpc.line,
    });
  }
}

// 3. Zero stale entries in RPC_EXPOSURE_REGISTRY or FROZEN_UI_PLANNED_METHODS.
for (const method of Object.keys(RPC_EXPOSURE_REGISTRY)) {
  if (!registeredByMethod.has(method)) {
    console.error(
      `RPC STALE REGISTRY ENTRY "${method}": listed in RPC_EXPOSURE_REGISTRY but not registered by any registerRpc() call`,
    );
    violations += 1;
  }
}

for (const method of FROZEN_UI_PLANNED_METHODS) {
  if (!registeredByMethod.has(method)) {
    console.error(
      `RPC STALE UI-PLANNED ENTRY "${method}": listed in FROZEN_UI_PLANNED_METHODS but not registered anywhere`,
    );
    violations += 1;
  } else if (RPC_EXPOSURE_REGISTRY[method] !== 'ui-planned') {
    console.error(
      `RPC STALE UI-PLANNED ENTRY "${method}": no longer 'ui-planned' in RPC_EXPOSURE_REGISTRY; remove from FROZEN_UI_PLANNED_METHODS`,
    );
    violations += 1;
  }
}

interface ClientRpcCallSite {
  readonly method: string;
  readonly file: string;
  readonly line: number;
}

const CLIENT_RPC_HELPER_METHOD_ARG_INDEX: Readonly<Record<string, number>> = {
  callWithStepUp: 0,
  runStepUpAwareRemoteRpc: 0,
  ensureModuleRpc: 2,
  callWithAutoEnable: 2,
  callAutoEnableRpc: 2,
};

function isRpcClientReceiver(expr: ts.Expression): boolean {
  const text = expr.getText();
  if (/(?:^|\.)(?:client|reqClient|rpcClient|activeClient|daemonClient|gvClient)$/.test(text)) {
    return true;
  }
  return text === 'this' || text.endsWith('.client') || text.includes('Client');
}

function collectClientRpcCallSites(files: readonly string[], repoRoot: string): ClientRpcCallSite[] {
  const sites: ClientRpcCallSite[] = [];
  for (const file of files) {
    const sourceText = readFileSync(file, 'utf8');
    const sf = parseSourceFile(file, sourceText);
    const rel = relative(repoRoot, file).replace(/\\/g, '/');
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        let methodArg: ts.Expression | undefined;
        if (ts.isPropertyAccessExpression(node.expression)) {
          const propName = node.expression.name.text;
          if (propName === 'call' && node.arguments.length >= 1 && isRpcClientReceiver(node.expression.expression)) {
            methodArg = node.arguments[0];
          } else if (propName === 'callRpc' && node.arguments.length >= 1) {
            methodArg = node.arguments[0];
          }
        } else if (ts.isIdentifier(node.expression)) {
          const fnName = node.expression.text;
          const idx = CLIENT_RPC_HELPER_METHOD_ARG_INDEX[fnName];
          if (idx !== undefined && node.arguments.length > idx) {
            methodArg = node.arguments[idx];
          } else if (fnName === 'callRpc' && node.arguments.length >= 1) {
            const first = node.arguments[0];
            if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) && /^[a-z][a-zA-Z0-9]*\.[a-zA-Z0-9.]+$/.test(first.text)) {
              methodArg = first;
            }
          }
        }
        if (methodArg && (ts.isStringLiteral(methodArg) || ts.isNoSubstitutionTemplateLiteral(methodArg))) {
          const text = methodArg.text.trim();
          if (text.length > 0) {
            const pos = sf.getLineAndCharacterOfPosition(methodArg.getStart(sf));
            sites.push({ method: text, file: rel, line: pos.line + 1 });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return sites;
}

// 4. Bidirectional check: every literal client RPC call site MUST target a registered RPC method.
const clientRpcCallSites = collectClientRpcCallSites(clientFiles, repoRoot);
for (const site of clientRpcCallSites) {
  if (!registeredByMethod.has(site.method)) {
    console.error(
      `RPC UNKNOWN CLIENT CALL "${site.method}" (${site.file}:${site.line}): client invokes an unregistered RPC method`,
    );
    violations += 1;
  }
}

// 5. Report (and optionally fail under --strict-tests) RPCs with 0 client callers and 0 test references.
if (uncoveredRpcs.length > 0) {
  const header = strictTests
    ? `RPC COVERAGE FAILURE (${uncoveredRpcs.length} RPC(s) with 0 client callers and 0 test references):`
    : `RPC COVERAGE WARNING (${uncoveredRpcs.length} RPC(s) with 0 client callers and 0 test references; run with --strict-tests to fail):`;
  const log = strictTests ? console.error : console.warn;
  log(header);
  for (const item of uncoveredRpcs) {
    log(`  - ${item.method} [${item.exposure}] (${item.file}:${item.line})`);
  }
  if (strictTests) {
    violations += uncoveredRpcs.length;
  }
}

const summary =
  `total=${registeredByMethod.size} `
  + `ui=${categoryCounts.ui} `
  + `ui-planned=${categoryCounts['ui-planned']} `
  + `agent=${categoryCounts.agent} `
  + `internal=${categoryCounts.internal} `
  + `webhook=${categoryCounts.webhook} `
  + `admin=${categoryCounts.admin} `
  + `uncovered=${uncoveredRpcs.length}`;

if (violations > 0) {
  console.error(`rpc-surface:check FAILED (${violations} violation(s); ${summary}).`);
  process.exit(1);
}

console.log(`rpc-surface:check OK (${summary}).`);
