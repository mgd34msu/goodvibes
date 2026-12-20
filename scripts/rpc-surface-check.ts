import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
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
export const FROZEN_UI_PLANNED_METHODS: ReadonlySet<string> = new Set([
  'cloudflare.access.apps.create',
  'cloudflare.access.apps.delete',
  'cloudflare.access.apps.list',
  'cloudflare.access.apps.update',
  'cloudflare.access.jwt.verify',
  'cloudflare.access.policies.create',
  'cloudflare.access.policies.delete',
  'cloudflare.access.policies.list',
  'cloudflare.access.policies.update',
  'cloudflare.connector.start',
  'cloudflare.connector.status',
  'cloudflare.connector.stop',
  'cloudflare.credentials.verify',
  'cloudflare.disable',
  'cloudflare.dns.delete',
  'cloudflare.dns.list',
  'cloudflare.dns.upsert',
  'cloudflare.provision',
  'cloudflare.resources.list',
  'cloudflare.status',
  'cloudflare.token.create',
  'cloudflare.token.requirements.get',
  'cloudflare.tunnels.config.get',
  'cloudflare.tunnels.config.update',
  'cloudflare.tunnels.delete',
  'cloudflare.worker.verify',
  'cloudflare.workers.list',
  'daemon.boot.status',
  'daemon.outbox.deadLetters',
  'daemon.outbox.requeue',
  'daemon.update.check',
  'daemon.update.status',
  'decision.calibration',
  'decision.drift',
  'drivers.auth.cancel',
  'drivers.auth.flow',
  'drivers.auth.logout',
  'drivers.auth.start',
  'drivers.auth.status',
  'drivers.auth.submitCode',
  'drivers.models',
  'observe.exportOtlp',
  'observe.judgment.accuracy',
  'observe.judgment.drift',
  'observe.judgment.volume',
  'observe.judgment.volume.configure',
  'observe.otlp.configure',
  'observe.otlp.flush',
  'observe.otlp.status',
  'observe.recordUsage',
  'observe.spans.list',
  'power.keepAwake.list',
  'power.keepAwake.set',
  'power.policy.get',
  'power.policy.set',
  'power.sleepHistory',
  'power.workSignal.set',
  'providers.contextWindows',
  'providers.contextWindows.setOverride',
  'session.compact',
  'session.contextEdit',
  'session.handoff',
  'session.receiveHandoff',
  'session.restoreCheckpoint',
]);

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
  'approval.resolve': 'ui',
  'auth.deviceFlow.poll': 'ui',
  'auth.deviceFlow.start': 'ui',
  'auth.subscription.cancel': 'ui',
  'auth.subscription.complete': 'ui',
  'auth.subscription.logout': 'ui',
  'auth.subscription.start': 'ui',
  'auth.subscription.status': 'ui',
  'autonomy.get': 'ui',
  'autonomy.set': 'ui',
  'bookmarks.delete': 'ui',
  'bookmarks.list': 'ui',
  'bookmarks.save': 'ui',
  'bookmarks.search': 'agent',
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
  'browser.secretFill': 'agent',
  'browser.shutdown': 'agent',
  'browser.snapshot': 'agent',
  'browser.snapshotControls': 'agent',
  'browser.status': 'agent',
  'browser.type': 'agent',
  'cache.metrics': 'admin',
  'calendar.accounts.list': 'admin',
  'calendar.accounts.register': 'admin',
  'calendar.accounts.remove': 'admin',
  'calendar.caldav.discover': 'agent',
  'calendar.delete': 'ui',
  'calendar.exportIcs': 'ui',
  'calendar.importIcs': 'agent',
  'calendar.range': 'ui',
  'calendar.rsvp': 'agent',
  'calendar.subscriptions.add': 'admin',
  'calendar.subscriptions.list': 'admin',
  'calendar.subscriptions.remove': 'admin',
  'calendar.subscriptions.sync': 'agent',
  'calendar.syncCalDav': 'agent',
  'calendar.syncGoogle': 'agent',
  'calendar.syncMicrosoftGraph': 'agent',
  'calendar.upsert': 'ui',
  'calibration.reload': 'admin',
  'channels.delegated.list': 'admin',
  'channels.delegated.resolve': 'admin',
  'channels.discord.startGateway': 'internal',
  'channels.discord.stopGateway': 'internal',
  'channels.dlq.list': 'admin',
  'channels.dlq.replay': 'admin',
  'channels.health.list': 'admin',
  'channels.homeassistant.turn': 'internal',
  'channels.listProfiles': 'ui',
  'channels.ntfy.startSubscriber': 'internal',
  'channels.ntfy.stopSubscriber': 'internal',
  'channels.pollTelegram': 'internal',
  'channels.receiveInbound': 'webhook',
  'channels.removeProfile': 'admin',
  'channels.send': 'ui',
  'channels.slack.startSocket': 'internal',
  'channels.slack.stopSocket': 'internal',
  'channels.slack.verifyWebhook': 'webhook',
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
  'cloudflare.access.apps.create': 'ui-planned',
  'cloudflare.access.apps.delete': 'ui-planned',
  'cloudflare.access.apps.list': 'ui-planned',
  'cloudflare.access.apps.update': 'ui-planned',
  'cloudflare.access.jwt.verify': 'ui-planned',
  'cloudflare.access.policies.create': 'ui-planned',
  'cloudflare.access.policies.delete': 'ui-planned',
  'cloudflare.access.policies.list': 'ui-planned',
  'cloudflare.access.policies.update': 'ui-planned',
  'cloudflare.connector.start': 'ui-planned',
  'cloudflare.connector.status': 'ui-planned',
  'cloudflare.connector.stop': 'ui-planned',
  'cloudflare.credentials.verify': 'ui-planned',
  'cloudflare.disable': 'ui-planned',
  'cloudflare.dns.delete': 'ui-planned',
  'cloudflare.dns.list': 'ui-planned',
  'cloudflare.dns.upsert': 'ui-planned',
  'cloudflare.provision': 'ui-planned',
  'cloudflare.resources.list': 'ui-planned',
  'cloudflare.status': 'ui-planned',
  'cloudflare.token.create': 'ui-planned',
  'cloudflare.token.requirements.get': 'ui-planned',
  'cloudflare.tunnels.config.get': 'ui-planned',
  'cloudflare.tunnels.config.update': 'ui-planned',
  'cloudflare.tunnels.create': 'ui',
  'cloudflare.tunnels.delete': 'ui-planned',
  'cloudflare.tunnels.list': 'ui',
  'cloudflare.worker.verify': 'ui-planned',
  'cloudflare.workers.list': 'ui-planned',
  'cluster.authority.mutate': 'internal',
  'cluster.authority.status': 'internal',
  'cluster.config.get': 'internal',
  'cluster.config.set': 'internal',
  'cluster.config.snapshot': 'internal',
  'cluster.dispatch': 'internal',
  'cluster.election.status': 'internal',
  'cluster.election.wake': 'internal',
  'cluster.group.admit': 'internal',
  'cluster.group.create': 'internal',
  'cluster.group.forget': 'internal',
  'cluster.group.join': 'internal',
  'cluster.group.leave': 'internal',
  'cluster.group.members': 'internal',
  'cluster.group.rename': 'internal',
  'cluster.group.rotateKeys': 'internal',
  'cluster.heartbeat': 'internal',
  'cluster.listNodes': 'ui',
  'cluster.mesh.connectPeer': 'internal',
  'cluster.mesh.disconnectPeer': 'internal',
  'cluster.mesh.listen': 'internal',
  'cluster.mesh.stop': 'internal',
  'cluster.registerNode': 'ui',
  'cluster.removeNode': 'ui',
  'cluster.routeJob': 'ui',
  'cluster.routes': 'ui',
  'cluster.setDraining': 'ui',
  'cluster.status': 'internal',
  'compaction.restore': 'ui',
  'compaction.snapshots': 'ui',
  'contracts.amend': 'agent',
  'contracts.attempts.add': 'agent',
  'contracts.attempts.judgeBestOfN': 'agent',
  'contracts.attempts.pickWinner': 'ui',
  'contracts.checks.list': 'agent',
  'contracts.create': 'ui',
  'contracts.detail': 'ui',
  'contracts.judgeDeliverable': 'ui',
  'contracts.judgeGroup': 'agent',
  'contracts.list': 'ui',
  'contracts.proofs.list': 'agent',
  'contracts.run': 'ui',
  'contracts.tasks.add': 'ui',
  'contracts.tasks.update': 'agent',
  'contracts.updateStatus': 'agent',
  'contracts.verifyAttempt': 'agent',
  'contracts.verifyCitations': 'agent',
  'contracts.verifyExecutionProof': 'agent',
  'daemon.boot.status': 'ui-planned',
  'daemon.health': 'ui',
  'daemon.outbox.deadLetters': 'ui-planned',
  'daemon.outbox.requeue': 'ui-planned',
  'daemon.perf.metrics': 'ui',
  'daemon.status': 'ui',
  'daemon.transport.metrics': 'ui',
  'daemon.update.check': 'ui-planned',
  'daemon.update.status': 'ui-planned',
  'decision.calibration': 'ui-planned',
  'decision.drift': 'ui-planned',
  'delegate.spawn': 'ui',
  'device.commandResult': 'ui',
  'drivers.auth.cancel': 'ui-planned',
  'drivers.auth.flow': 'ui-planned',
  'drivers.auth.logout': 'ui-planned',
  'drivers.auth.start': 'ui-planned',
  'drivers.auth.status': 'ui-planned',
  'drivers.auth.submitCode': 'ui-planned',
  'drivers.models': 'ui-planned',
  'drivers.setDefault': 'ui',
  'drivers.setProvider': 'ui',
  'drivers.status': 'ui',
  'drivers.usage': 'ui',
  'email.accounts.list': 'admin',
  'email.accounts.register': 'admin',
  'email.accounts.remove': 'admin',
  'email.accounts.sync': 'admin',
  'email.attachments.get': 'agent',
  'email.attachments.list': 'agent',
  'email.diagnoseRefusal': 'agent',
  'email.drafts.delete': 'agent',
  'email.drafts.save': 'agent',
  'email.drafts.sync': 'agent',
  'email.expectations.add': 'agent',
  'email.expectations.list': 'agent',
  'email.ingest': 'webhook',
  'email.list': 'ui',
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
  'fleet.pause': 'agent',
  'fleet.register': 'agent',
  'fleet.resume': 'agent',
  'fleet.status': 'agent',
  'fleet.steer': 'agent',
  'fleet.stop': 'ui',
  'forgejo.checks.get': 'agent',
  'forgejo.issues.list': 'agent',
  'forgejo.prs.create': 'agent',
  'forgejo.prs.list': 'ui',
  'git.branches': 'ui',
  'git.checkpoint.create': 'ui',
  'git.checkpoint.restore': 'ui',
  'git.commit': 'ui',
  'git.diff': 'ui',
  'git.revertFile': 'ui',
  'git.revertHunk': 'ui',
  'git.stage': 'ui',
  'git.stageHunk': 'ui',
  'git.status': 'ui',
  'git.unstage': 'ui',
  'git.unstageHunk': 'ui',
  'git.worktree.create': 'ui',
  'git.worktree.list': 'ui',
  'git.worktree.remove': 'ui',
  'github.checks': 'ui',
  'github.commit': 'agent',
  'github.issues.create': 'agent',
  'github.issues.list': 'agent',
  'github.pr.comment': 'agent',
  'github.pr.create': 'ui',
  'github.pr.list': 'ui',
  'github.pr.review': 'agent',
  'github.push': 'agent',
  'gitlab.issues.list': 'agent',
  'gitlab.mrs.create': 'ui',
  'gitlab.mrs.list': 'ui',
  'gitlab.pipelines.list': 'agent',
  'ha.callService': 'ui',
  'ha.configure': 'ui',
  'ha.fireEvent': 'agent',
  'ha.getState': 'agent',
  'ha.listServices': 'agent',
  'ha.states': 'ui',
  'hooks.dispatch': 'internal',
  'hooks.list': 'ui',
  'hooks.register': 'ui',
  'hooks.remove': 'ui',
  'hooks.traces': 'internal',
  'jira.issues.create': 'ui',
  'jira.issues.search': 'ui',
  'jira.issues.transition': 'agent',
  'knowledge.aliases.add': 'agent',
  'knowledge.aliases.list': 'agent',
  'knowledge.aliases.resolve': 'agent',
  'knowledge.browserHistory.discover': 'agent',
  'knowledge.browserHistory.ingest': 'agent',
  'knowledge.consolidate': 'ui',
  'knowledge.deleteNode': 'ui',
  'knowledge.getNode': 'agent',
  'knowledge.graph': 'ui',
  'knowledge.link': 'ui',
  'knowledge.packet': 'ui',
  'knowledge.rank': 'agent',
  'knowledge.search': 'ui',
  'knowledge.turnInjections': 'ui',
  'knowledge.upsertNode': 'ui',
  'knowledge.vectorStats': 'agent',
  'knowledge.workPlan.commit': 'agent',
  'knowledge.workPlan.list': 'agent',
  'linear.issues.create': 'ui',
  'linear.issues.list': 'ui',
  'linear.issues.update': 'agent',
  'mcp.oauthComplete': 'internal',
  'mcp.oauthStart': 'ui',
  'mcp.repin': 'ui',
  'mcp.servers.add': 'ui',
  'mcp.servers.importProjectConfig': 'ui',
  'mcp.servers.list': 'ui',
  'mcp.servers.remove': 'ui',
  'memory.consolidate': 'ui',
  'memory.consolidation.decide': 'ui',
  'memory.consolidation.receipts': 'ui',
  'memory.curate': 'agent',
  'memory.delete': 'ui',
  'memory.get': 'ui',
  'memory.list': 'ui',
  'memory.reindex': 'agent',
  'memory.reviewQueue': 'agent',
  'memory.save': 'ui',
  'memory.search': 'ui',
  'memory.turnInjections': 'internal',
  'memory.usageStats': 'agent',
  'memory.vectorStats': 'agent',
  'models.catalog': 'ui',
  'models.refresh': 'ui',
  'modules.list': 'ui',
  'modules.setEnabled': 'ui',
  'observe.exportOtlp': 'ui-planned',
  'observe.judgment.accuracy': 'ui-planned',
  'observe.judgment.drift': 'ui-planned',
  'observe.judgment.volume': 'ui-planned',
  'observe.judgment.volume.configure': 'ui-planned',
  'observe.otlp.configure': 'ui-planned',
  'observe.otlp.flush': 'ui-planned',
  'observe.otlp.status': 'ui-planned',
  'observe.recordUsage': 'ui-planned',
  'observe.spans.list': 'ui-planned',
  'observe.summary': 'ui',
  'occasions.ack': 'agent',
  'occasions.classify': 'agent',
  'occasions.delete': 'ui',
  'occasions.edit': 'agent',
  'occasions.gifts.add': 'agent',
  'occasions.gifts.list': 'agent',
  'occasions.list': 'ui',
  'occasions.plans.delete': 'agent',
  'occasions.plans.list': 'agent',
  'occasions.plans.save': 'agent',
  'occasions.save': 'ui',
  'occasions.sweepDue': 'agent',
  'occasions.upcoming': 'agent',
  'onepassword.listItems': 'ui',
  'onepassword.verifyRef': 'ui',
  'outbox.listUnknown': 'internal',
  'outbox.resolveUnknown': 'internal',
  'owner.anonymize': 'agent',
  'owner.contextBlock': 'agent',
  'owner.get': 'ui',
  'owner.notes.add': 'agent',
  'owner.notes.classify': 'agent',
  'owner.notes.list': 'agent',
  'owner.undo': 'agent',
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
  'payments.addresses.list': 'ui',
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
  'payments.standing.add': 'ui',
  'payments.standing.list': 'ui',
  'payments.verifyCheckout': 'agent',
  'payments.windows.approve': 'admin',
  'payments.windows.cancel': 'admin',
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
  'phone.dispatch': 'internal',
  'phone.pendingCommands': 'ui',
  'phone.result': 'internal',
  'plugins.bundles.install': 'ui',
  'plugins.bundles.list': 'ui',
  'plugins.bundles.uninstall': 'ui',
  'plugins.catalog.browse': 'ui',
  'plugins.invokeCommand': 'ui',
  'plugins.invokeGatewayMethod': 'internal',
  'plugins.invokePanelAction': 'ui',
  'plugins.list': 'ui',
  'plugins.listPanels': 'ui',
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
  'power.keepAwake.list': 'ui-planned',
  'power.keepAwake.release': 'ui',
  'power.keepAwake.set': 'ui-planned',
  'power.policy.get': 'ui-planned',
  'power.policy.set': 'ui-planned',
  'power.sleepHistory': 'ui-planned',
  'power.status': 'ui',
  'power.workSignal.set': 'ui-planned',
  'preview.list': 'agent',
  'preview.register': 'agent',
  'preview.remove': 'agent',
  'preview.scan': 'ui',
  'project.upsert': 'ui',
  'providers.contextWindows': 'ui-planned',
  'providers.contextWindows.setOverride': 'ui-planned',
  'providers.discoverLocal': 'ui',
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
  'remote.redeemPairingCode': 'internal',
  'remote.registerPush': 'ui',
  'remote.renameDevice': 'internal',
  'remote.revokeDevice': 'ui',
  'remote.unregisterPush': 'ui',
  'remote.vapidKey': 'ui',
  'remote.verifyDeviceToken': 'internal',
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
  'session.compact': 'ui-planned',
  'session.contextEdit': 'ui-planned',
  'session.create': 'ui',
  'session.delete': 'ui',
  'session.detail': 'ui',
  'session.export': 'ui',
  'session.fork': 'ui',
  'session.handoff': 'ui-planned',
  'session.receiveHandoff': 'ui-planned',
  'session.restoreCheckpoint': 'ui-planned',
  'session.rewind': 'ui',
  'session.search': 'ui',
  'session.setOverrides': 'ui',
  'session.tightenCeiling': 'ui',
  'session.update': 'ui',
  'settings.delete': 'ui',
  'settings.get': 'ui',
  'settings.set': 'ui',
  'shell.snapshot': 'ui',
  'skills.availableIndex': 'agent',
  'skills.bundles.list': 'agent',
  'skills.bundles.record': 'agent',
  'skills.delete': 'agent',
  'skills.discover': 'ui',
  'skills.discoverRoots': 'agent',
  'skills.governance': 'agent',
  'skills.ledger': 'agent',
  'skills.list': 'ui',
  'skills.matchTriggers': 'agent',
  'skills.read': 'ui',
  'skills.readiness': 'agent',
  'skills.rollback': 'agent',
  'skills.upsert': 'agent',
  'ssh.exec': 'ui',
  'ssh.hosts.delete': 'ui',
  'ssh.hosts.list': 'ui',
  'ssh.hosts.upsert': 'ui',
  'stepup.challenge.mint': 'ui',
  'stepup.credentials.list': 'ui',
  'stepup.credentials.register': 'internal',
  'stepup.credentials.remove': 'internal',
  'stepup.registration.begin': 'internal',
  'stepup.registration.complete': 'internal',
  'stepup.requirement.admit': 'internal',
  'support.bundle': 'ui',
  'tailscale.peers': 'ui',
  'tailscale.serveDisable': 'ui',
  'tailscale.serveEnable': 'ui',
  'tailscale.status': 'ui',
  'templates.delete': 'ui',
  'templates.list': 'ui',
  'templates.render': 'ui',
  'templates.save': 'ui',
  'tools.list': 'ui',
  'triggers.create': 'ui',
  'triggers.delete': 'ui',
  'triggers.evaluate': 'agent',
  'triggers.firings': 'agent',
  'triggers.grants.list': 'agent',
  'triggers.grants.register': 'agent',
  'triggers.grants.revoke': 'agent',
  'triggers.list': 'ui',
  'triggers.stream.create': 'agent',
  'triggers.stream.flush': 'agent',
  'triggers.stream.push': 'agent',
  'triggers.stream.remove': 'agent',
  'turn.cancel': 'ui',
  'turn.send': 'ui',
  'turn.steer': 'ui',
  'v3.import': 'ui',
  'voice.capture.backends': 'ui',
  'voice.capture.cancel': 'ui',
  'voice.capture.diagnoseFailure': 'ui',
  'voice.capture.noiseSuppressionSupport': 'ui',
  'voice.capture.start': 'ui',
  'voice.capture.stop': 'ui',
  'voice.providers': 'ui',
  'voice.spoken.finish': 'ui',
  'voice.spoken.interrupt': 'ui',
  'voice.spoken.push': 'ui',
  'voice.spoken.start': 'ui',
  'voice.spoken.stripMarkdown': 'internal',
  'voice.synthesize': 'ui',
  'voice.transcribe': 'ui',
  'watchers.list': 'ui',
  'watchers.pause': 'agent',
  'watchers.poll': 'ui',
  'watchers.register': 'ui',
  'watchers.remove': 'ui',
  'watchers.resume': 'agent',
  'workflows.approveStep': 'agent',
  'workflows.cancel': 'agent',
  'workflows.define': 'ui',
  'workflows.list': 'ui',
  'workflows.run': 'ui',
  'workflows.runDetail': 'agent',
  'workflows.runs': 'ui',
  'workflows.start': 'agent',
  'workspace.files': 'ui',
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

function collectStringLiteralRefs(files: readonly string[], targetMethods: ReadonlySet<string>): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();
  for (const file of files) {
    const sourceText = readFileSync(file, 'utf8');
    const sf = parseSourceFile(file, sourceText);
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (targetMethods.has(node.text)) {
          let filesForMethod = refs.get(node.text);
          if (!filesForMethod) {
            filesForMethod = new Set<string>();
            refs.set(node.text, filesForMethod);
          }
          filesForMethod.add(file);
        }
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

const resolvedClientRoots = CLIENT_ROOTS.map((dir) => resolve(repoRoot, dir) + '/');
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
const clientRefs = collectStringLiteralRefs(clientFiles, registeredMethodNames);
const testRefs = collectStringLiteralRefs(testFiles, registeredMethodNames);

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

// 4. Report (and optionally fail under --strict-tests) RPCs with 0 client callers and 0 test references.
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
